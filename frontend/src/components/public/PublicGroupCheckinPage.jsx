import React, { useState, useEffect, useRef } from 'react';
import { api } from '../../services/api';
import {
  isValidGroupCheckinToken,
  validatePublicGroupClaimForm
} from '../../utils/groupCheckin';

export function PublicGroupCheckinPage({ publicToken }) {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState(null);
  const [loadError, setLoadError] = useState('');

  // Authenticated returning-customer state (from hc_cust_session or mobile OTP login)
  const [sessionInfo, setSessionInfo] = useState(null);

  // Unauthenticated OTP flow step: PHONE_INPUT | MOBILE_OTP_VERIFY | NEW_CUSTOMER_REGISTER
  const [authStep, setAuthStep] = useState('PHONE_INPUT');
  const [channel, setChannel] = useState('SMS');
  const [phone, setPhone] = useState('');
  const [mobileOtp, setMobileOtp] = useState('');
  const [challenge, setChallenge] = useState(null);

  // Separate Bill OTP & new customer registration fields
  const [billOtp, setBillOtp] = useState('');
  const [fullName, setFullName] = useState('');
  const [loyaltyConsent, setLoyaltyConsent] = useState(true);
  const [whatsappConsent, setWhatsappConsent] = useState(false);
  const [privacyAcknowledged, setPrivacyAcknowledged] = useState(false);

  const [fieldErrors, setFieldErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submittedResult, setSubmittedResult] = useState(null);
  const submitLockRef = useRef(false);

  const refreshConfigAndSession = async () => {
    const [cfgRes, sessRes] = await Promise.all([
      api.publicGroupCheckin.getConfig(publicToken),
      api.publicGroupCheckin.getSessionSummary(publicToken).catch(() => ({ data: { authenticated: false } }))
    ]);
    const nextCfg = cfgRes?.data || cfgRes;
    const nextSess = sessRes?.data || sessRes;
    setConfig(nextCfg);
    if (nextSess?.authenticated) {
      setSessionInfo(nextSess);
    } else {
      setSessionInfo(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!isValidGroupCheckinToken(publicToken)) {
        setConfig({
          available: false,
          reason_code: 'SESSION_INVALID',
          message: 'This bill check-in QR code is invalid or no longer active.'
        });
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadError('');
      try {
        const [cfgRes, sessRes] = await Promise.all([
          api.publicGroupCheckin.getConfig(publicToken),
          api.publicGroupCheckin.getSessionSummary(publicToken).catch(() => ({ data: { authenticated: false } }))
        ]);
        if (!cancelled) {
          setConfig(cfgRes?.data || cfgRes);
          const s = sessRes?.data || sessRes;
          setSessionInfo(s?.authenticated ? s : null);
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(err?.message || 'Unable to load bill check-in details right now.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [publicToken]);

  const handleSessionErrorRefresh = async (err) => {
    if (['OTP_LIMIT_REACHED', 'SESSION_EXPIRED', 'SESSION_CLOSED', 'OTP_LOCKED'].includes(err?.code)) {
      await refreshConfigAndSession().catch(() => {});
    }
  };

  // Step 1: Request Mobile Verification OTP (strictly separate from Bill OTP)
  const handleRequestMobileOtp = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) {
      setFieldErrors({ phone: 'Please enter a valid 10–15 digit mobile number.' });
      return;
    }
    setFieldErrors({});
    setSubmitError('');
    setSubmitting(true);
    submitLockRef.current = true;
    try {
      const res = await api.publicGroupCheckin.requestMobileOtp(publicToken, {
        phone: phone.trim(),
        channel
      });
      setChallenge(res?.data || res);
      setMobileOtp('');
      setAuthStep('MOBILE_OTP_VERIFY');
    } catch (err) {
      setSubmitError(err?.message || 'Could not send verification code. Please try again.');
      await handleSessionErrorRefresh(err);
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

  // Step 2: Verify Mobile OTP -> either establish session (existing customer) or open registration
  const handleVerifyMobileOtp = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;
    const cleanCode = String(mobileOtp || '').trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      setFieldErrors({ mobileOtp: 'Please enter the 6-digit verification code sent to your mobile.' });
      return;
    }
    setFieldErrors({});
    setSubmitError('');
    setSubmitting(true);
    submitLockRef.current = true;
    try {
      const res = await api.publicGroupCheckin.verifyMobileOtp(publicToken, {
        challengeId: challenge?.challenge_id,
        phone: phone.trim(),
        code: cleanCode
      });
      const data = res?.data || res;
      if (data?.status === 'AUTHENTICATED') {
        setSessionInfo({
          authenticated: true,
          csrfToken: data.csrfToken,
          customer: data.customer,
          points: data.points,
          streak: data.streak,
          rewards: data.rewards,
          has_claimed: data.has_claimed,
          claim_status: data.claim_status
        });
      } else if (data?.status === 'REGISTRATION_REQUIRED') {
        setChallenge(data);
        setAuthStep('NEW_CUSTOMER_REGISTER');
      } else if (data?.status === 'INACTIVE_CUSTOMER' || data?.status === 'REGISTRATION_DISABLED') {
        setSubmitError(data.message || 'Unable to proceed with check-in.');
      }
    } catch (err) {
      setSubmitError(err?.message || 'Incorrect verification code. Please try again.');
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

  // Step 3A: One-tap claim for authenticated returning customer
  const handleAuthenticatedClaim = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;
    if (config?.otp_required && !/^\d{6}$/.test(String(billOtp || '').trim())) {
      setFieldErrors({ billOtp: 'Please enter the 6-digit Bill OTP shown on the receipt.' });
      return;
    }
    setFieldErrors({});
    setSubmitError('');
    setSubmitting(true);
    submitLockRef.current = true;
    try {
      const res = await api.publicGroupCheckin.submitAuthenticatedClaim(
        publicToken,
        { ...(config?.otp_required ? { otp: billOtp.trim() } : {}) },
        sessionInfo?.csrfToken || ''
      );
      setSubmittedResult(res?.data || res);
      await refreshConfigAndSession().catch(() => {});
    } catch (err) {
      setSubmitError(err?.message || 'Could not record your visit. Please ask the cashier.');
      await handleSessionErrorRefresh(err);
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

  // Step 3B: Complete verified new customer registration + separate consents + Bill OTP claim
  const handleCompleteRegistrationAndClaim = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;
    const validation = validatePublicGroupClaimForm({
      fullName,
      phone,
      privacyAcknowledged,
      otpRequired: Boolean(config?.otp_required),
      otp: billOtp
    });
    if (!validation.valid) {
      setFieldErrors({
        ...validation.errors,
        ...(validation.errors.otp ? { billOtp: validation.errors.otp } : {})
      });
      return;
    }
    setFieldErrors({});
    setSubmitError('');
    setSubmitting(true);
    submitLockRef.current = true;
    try {
      const res = await api.publicGroupCheckin.completeVerifiedRegistrationAndClaim(publicToken, {
        challengeId: challenge?.challenge_id,
        registrationToken: challenge?.registration_token,
        phone: phone.trim(),
        fullName: fullName.trim(),
        loyaltyConsent: Boolean(loyaltyConsent),
        whatsappConsent: Boolean(whatsappConsent),
        privacyAcknowledged: true,
        consentNoticeVersion: config?.privacy_notice_version,
        ...(config?.otp_required ? { otp: billOtp.trim() } : {})
      });
      setSubmittedResult(res?.data || res);
      await refreshConfigAndSession().catch(() => {});
    } catch (err) {
      setSubmitError(err?.message || 'Could not complete registration and claim.');
      await handleSessionErrorRefresh(err);
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

  const handleSwitchCustomer = async () => {
    setSubmitting(true);
    try {
      if (sessionInfo?.csrfToken) {
        await api.customerPortal.logout(sessionInfo.csrfToken).catch(() => {});
      }
    } finally {
      setSessionInfo(null);
      setSubmittedResult(null);
      setAuthStep('PHONE_INPUT');
      setPhone('');
      setMobileOtp('');
      setChallenge(null);
      setBillOtp('');
      setFieldErrors({});
      setSubmitError('');
      setSubmitting(false);
    }
  };

  const streakPct = sessionInfo?.streak?.required_days > 0
    ? Math.min(100, Math.round((Number(sessionInfo.streak.current_streak || 0) / Number(sessionInfo.streak.required_days)) * 100))
    : 0;

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: '#F8FAFC',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '16px',
      fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      color: '#0F172A'
    }}>
      <div style={{
        width: '100%',
        maxWidth: '440px',
        backgroundColor: '#FFFFFF',
        borderRadius: '16px',
        boxShadow: '0 10px 25px -5px rgba(15, 23, 42, 0.08)',
        border: '1px solid #E2E8F0',
        padding: '24px'
      }}>
        <div style={{ textAlign: 'center', marginBottom: '20px' }}>
          <div style={{ fontSize: '12px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', color: '#065F46' }}>
            {config?.company_name || 'HealthyCafe'} — Bill Loyalty Check-In
          </div>
          {config?.available && (
            <>
              <h1 style={{ margin: '8px 0 6px', fontSize: '21px', fontWeight: 700 }}>
                {sessionInfo?.authenticated ? 'Welcome Back!' : 'Claim Your Bill Visit'}
              </h1>
              <p style={{ margin: 0, fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
                {sessionInfo?.authenticated
                  ? 'Confirm your visit on this bill in one tap.'
                  : config.checkin_instructions}
              </p>
            </>
          )}
        </div>

        {loading && (
          <div style={{ textAlign: 'center', padding: '24px 0', color: '#64748B', fontSize: '14px' }}>
            Checking bill session...
          </div>
        )}

        {!loading && loadError && (
          <div style={{ padding: '14px', borderRadius: '10px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '14px', textAlign: 'center' }}>
            {loadError}
          </div>
        )}

        {!loading && !loadError && config && !config.available && (
          <div style={{ padding: '16px', borderRadius: '10px', backgroundColor: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E', fontSize: '14px', textAlign: 'center', lineHeight: 1.5 }}>
            <strong>Check-in Unavailable</strong>
            <div style={{ marginTop: '6px' }}>{config.message}</div>
          </div>
        )}

        {!loading && !loadError && config?.available && submittedResult && (
          <div style={{ padding: '18px', borderRadius: '12px', backgroundColor: '#ECFDF5', border: '1px solid #A7F3D0', color: '#065F46', textAlign: 'center', lineHeight: 1.55 }}>
            <div style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>
              {submittedResult.status === 'AUTOMATICALLY_APPROVED' ? 'Visit Recorded!' : 'Request Submitted'}
            </div>
            <div style={{ fontSize: '14px' }}>{submittedResult.message}</div>
            {sessionInfo?.streak?.required_days > 0 && (
              <div style={{ marginTop: '10px', fontSize: '13px', fontWeight: 700 }}>
                Visits: {sessionInfo.streak.current_streak} / {sessionInfo.streak.required_days}
                {sessionInfo.rewards?.available_count > 0 ? ` · ${sessionInfo.rewards.available_count} Reward(s) Ready!` : ''}
              </div>
            )}
          </div>
        )}

        {/* Returning Authenticated Customer Flow (hc_cust_session) */}
        {!loading && !loadError && config?.available && !submittedResult && sessionInfo?.authenticated && (
          <form onSubmit={handleAuthenticatedClaim} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ padding: '14px', borderRadius: '12px', backgroundColor: '#F0FDF4', border: '1px solid #BBF7D0' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                <div>
                  <div style={{ fontWeight: 800, fontSize: '16px', color: '#065F46' }}>
                    {sessionInfo.customer?.display_name}
                  </div>
                  <div style={{ fontSize: '12px', color: '#047857', marginBottom: '10px' }}>
                    {sessionInfo.customer?.phone_masked} · Verified Member
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleSwitchCustomer}
                  disabled={submitting}
                  style={{
                    border: '1px solid #A7F3D0',
                    background: '#FFFFFF',
                    color: '#065F46',
                    borderRadius: '8px',
                    padding: '4px 8px',
                    fontSize: '11px',
                    fontWeight: 600,
                    cursor: 'pointer'
                  }}
                >
                  Switch / Log Out
                </button>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', marginBottom: '8px' }}>
                <span>Points Balance</span>
                <strong>{sessionInfo.points?.balance ?? 0} pts</strong>
              </div>

              {sessionInfo.streak?.required_days > 0 && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', marginBottom: '4px' }}>
                    <span>Visit Progress</span>
                    <strong>{sessionInfo.streak.current_streak} / {sessionInfo.streak.required_days} visits</strong>
                  </div>
                  <div style={{ width: '100%', height: '8px', backgroundColor: '#DCFCE7', borderRadius: '999px', overflow: 'hidden' }}>
                    <div style={{ width: `${streakPct}%`, height: '100%', backgroundColor: '#059669' }} />
                  </div>
                </div>
              )}

              {sessionInfo.rewards?.available_count > 0 && (
                <div style={{ marginTop: '8px', fontSize: '12px', fontWeight: 700, color: '#047857' }}>
                  You have {sessionInfo.rewards.available_count} reward(s) unlocked! Show your number at the counter to redeem.
                </div>
              )}
            </div>

            {submitError && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '13px' }}>
                {submitError}
              </div>
            )}

            {sessionInfo.has_claimed ? (
              <div style={{ padding: '12px', borderRadius: '10px', backgroundColor: '#ECFDF5', border: '1px solid #A7F3D0', color: '#065F46', fontSize: '13px', textAlign: 'center', fontWeight: 600 }}>
                {sessionInfo.claim_status === 'APPROVED'
                  ? 'Your visit on this bill has already been recorded.'
                  : 'Your check-in request for this bill is pending cashier confirmation.'}
              </div>
            ) : (
              <>
                {config.otp_required && (
                  <div>
                    <label htmlFor="gc-auth-bill-otp" style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '4px' }}>
                      Bill OTP (6-digit code on receipt) *
                    </label>
                    <input
                      id="gc-auth-bill-otp"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={billOtp}
                      onChange={(e) => setBillOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                      placeholder="Enter 6-digit Bill OTP"
                      style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #065F46', backgroundColor: '#F0FDF4', fontSize: '18px', fontWeight: 700, letterSpacing: '0.2em', textAlign: 'center', boxSizing: 'border-box' }}
                    />
                    {fieldErrors.billOtp && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.billOtp}</div>}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  style={{
                    width: '100%',
                    padding: '12px',
                    borderRadius: '10px',
                    border: 'none',
                    backgroundColor: submitting ? '#94A3B8' : '#065F46',
                    color: '#FFFFFF',
                    fontSize: '15px',
                    fontWeight: 700,
                    cursor: submitting ? 'not-allowed' : 'pointer'
                  }}
                >
                  {submitting ? 'Claiming Visit...' : 'One-Tap Claim Visit'}
                </button>
              </>
            )}
          </form>
        )}

        {/* Unauthenticated Flow Step 1: Enter Mobile Number & Request Mobile OTP */}
        {!loading && !loadError && config?.available && !submittedResult && !sessionInfo?.authenticated && authStep === 'PHONE_INPUT' && (
          <form onSubmit={handleRequestMobileOtp} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {submitError && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '13px' }}>
                {submitError}
              </div>
            )}

            <div>
              <label htmlFor="gc-phone" style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '4px' }}>
                Mobile Number *
              </label>
              <input
                id="gc-phone"
                type="tel"
                inputMode="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="e.g. 9876543210"
                maxLength={20}
                style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '15px', boxSizing: 'border-box' }}
              />
              {fieldErrors.phone && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.phone}</div>}
            </div>

            <div>
              <label htmlFor="gc-otp-channel" style={{ display: 'block', fontSize: '12px', fontWeight: 600, color: '#475569', marginBottom: '4px' }}>
                Verify Mobile via
              </label>
              <select
                id="gc-otp-channel"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
                style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '14px', boxSizing: 'border-box' }}
              >
                <option value="SMS">SMS OTP</option>
                <option value="WHATSAPP">WhatsApp OTP</option>
              </select>
            </div>

            <button
              type="submit"
              disabled={submitting}
              style={{
                width: '100%',
                padding: '12px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: submitting ? '#94A3B8' : '#065F46',
                color: '#FFFFFF',
                fontSize: '15px',
                fontWeight: 600,
                cursor: submitting ? 'not-allowed' : 'pointer'
              }}
            >
              {submitting ? 'Sending OTP...' : 'Send Mobile Verification OTP'}
            </button>
          </form>
        )}

        {/* Unauthenticated Flow Step 2: Verify Mobile OTP (distinct from Bill OTP) */}
        {!loading && !loadError && config?.available && !submittedResult && !sessionInfo?.authenticated && authStep === 'MOBILE_OTP_VERIFY' && (
          <form onSubmit={handleVerifyMobileOtp} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {submitError && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '13px' }}>
                {submitError}
              </div>
            )}

            <div style={{ fontSize: '13px', color: '#334155', textAlign: 'center' }}>
              Enter the 6-digit verification code sent to <strong>{challenge?.masked_phone || phone}</strong>.
            </div>

            <div>
              <label htmlFor="gc-mobile-otp" style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '4px' }}>
                Mobile Verification OTP *
              </label>
              <input
                id="gc-mobile-otp"
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={mobileOtp}
                onChange={(e) => setMobileOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6-digit Mobile OTP"
                style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #065F46', fontSize: '18px', fontWeight: 700, letterSpacing: '0.2em', textAlign: 'center', boxSizing: 'border-box' }}
              />
              {fieldErrors.mobileOtp && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.mobileOtp}</div>}
            </div>

            <button
              type="submit"
              disabled={submitting}
              style={{
                width: '100%',
                padding: '12px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: submitting ? '#94A3B8' : '#065F46',
                color: '#FFFFFF',
                fontSize: '15px',
                fontWeight: 600,
                cursor: submitting ? 'not-allowed' : 'pointer'
              }}
            >
              {submitting ? 'Verifying...' : 'Verify Mobile'}
            </button>

            <button
              type="button"
              onClick={() => { setAuthStep('PHONE_INPUT'); setSubmitError(''); }}
              style={{ background: 'none', border: 'none', color: '#475569', fontSize: '13px', cursor: 'pointer', textDecoration: 'underline' }}
            >
              Change mobile number
            </button>
          </form>
        )}

        {/* Unauthenticated Flow Step 3B: New Customer Verified Registration + Separate Consents + Bill OTP */}
        {!loading && !loadError && config?.available && !submittedResult && !sessionInfo?.authenticated && authStep === 'NEW_CUSTOMER_REGISTER' && (
          <form onSubmit={handleCompleteRegistrationAndClaim} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {submitError && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '13px' }}>
                {submitError}
              </div>
            )}

            <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: '#ECFDF5', color: '#065F46', fontSize: '12px', fontWeight: 600 }}>
              Mobile {challenge?.phone_masked || phone} verified! Complete your profile to claim this visit.
            </div>

            {config.otp_required && (
              <div>
                <label htmlFor="gc-bill-otp" style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '4px' }}>
                  Bill OTP (6-digit code from cashier) *
                </label>
                <input
                  id="gc-bill-otp"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={billOtp}
                  onChange={(e) => setBillOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="Enter 6-digit Bill OTP"
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #065F46', backgroundColor: '#F0FDF4', fontSize: '18px', fontWeight: 700, letterSpacing: '0.2em', textAlign: 'center', boxSizing: 'border-box' }}
                />
                {fieldErrors.billOtp && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.billOtp}</div>}
              </div>
            )}

            <div>
              <label htmlFor="gc-fullname" style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '4px' }}>
                Full Name *
              </label>
              <input
                id="gc-fullname"
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="e.g. Ananya Rao"
                maxLength={150}
                style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '15px', boxSizing: 'border-box' }}
              />
              {fieldErrors.fullName && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.fullName}</div>}
            </div>

            <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0', fontSize: '12px', color: '#475569', lineHeight: 1.5 }}>
              {config.privacy_notice}
            </div>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
              <input type="checkbox" checked={privacyAcknowledged} onChange={(e) => setPrivacyAcknowledged(e.target.checked)} style={{ marginTop: '2px' }} />
              <span>I acknowledge the privacy notice above. *</span>
            </label>
            {fieldErrors.privacyAcknowledged && (
              <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '-8px' }}>{fieldErrors.privacyAcknowledged}</div>
            )}

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
              <input type="checkbox" checked={loyaltyConsent} onChange={(e) => setLoyaltyConsent(e.target.checked)} style={{ marginTop: '2px' }} />
              <span>{config.loyalty_consent_text}</span>
            </label>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', fontSize: '13px', cursor: 'pointer' }}>
              <input type="checkbox" checked={whatsappConsent} onChange={(e) => setWhatsappConsent(e.target.checked)} style={{ marginTop: '2px' }} />
              <span>{config.whatsapp_consent_text}</span>
            </label>

            <button
              type="submit"
              disabled={submitting}
              style={{
                marginTop: '4px',
                width: '100%',
                padding: '12px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: submitting ? '#94A3B8' : '#065F46',
                color: '#FFFFFF',
                fontSize: '15px',
                fontWeight: 600,
                cursor: submitting ? 'not-allowed' : 'pointer'
              }}
            >
              {submitting ? 'Submitting...' : 'Complete & Claim Visit'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
