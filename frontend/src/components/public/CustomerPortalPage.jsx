import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import {
  isValidPortalToken,
  isValidOtpCode,
  formatRewardSummary,
  computeStreakProgressPercent
} from '../../utils/customerPortal';

export function CustomerPortalPage({ publicToken, previewEntry = null }) {
  const [entryLoading, setEntryLoading] = useState(!previewEntry);
  const [entry, setEntry] = useState(previewEntry);
  const [entryError, setEntryError] = useState('');

  // Auth flow state (in-memory only, never persisted in localStorage)
  const [authStep, setAuthStep] = useState('PHONE'); // PHONE | OTP | REGISTER | AUTHENTICATED
  const [phone, setPhone] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [maskedPhone, setMaskedPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');

  // Verified new registration state (consent checkboxes default false)
  const [regToken, setRegToken] = useState('');
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [privacyAck, setPrivacyAck] = useState(false);
  const [loyaltyConsent, setLoyaltyConsent] = useState(false);
  const [whatsappConsent, setWhatsappConsent] = useState(false);

  // Authenticated portal state
  const [csrfToken, setCsrfToken] = useState('');
  const [dashboard, setDashboard] = useState(null);
  const [activeTab, setActiveTab] = useState('OVERVIEW'); // OVERVIEW | POINTS | REWARDS | ACTIVITY | ID_QR | PROFILE
  const [pointsData, setPointsData] = useState(null);
  const [activityData, setActivityData] = useState(null);
  const [activityMode, setActivityMode] = useState('purchases');
  const [identQr, setIdentQr] = useState(null);
  const [profileName, setProfileName] = useState('');
  const [profileEmail, setProfileEmail] = useState('');
  const [profileLoyalty, setProfileLoyalty] = useState(false);
  const [profileWhatsapp, setProfileWhatsapp] = useState(false);
  const [profileMsg, setProfileMsg] = useState('');

  const loadEntry = useCallback(async () => {
    if (previewEntry) {
      setEntry(previewEntry);
      setEntryLoading(false);
      return;
    }
    if (!isValidPortalToken(publicToken)) {
      setEntryError('This loyalty portal QR code is invalid or no longer active.');
      setEntryLoading(false);
      return;
    }
    setEntryLoading(true);
    setEntryError('');
    try {
      const res = await api.publicCustomerPortal.getEntry(publicToken);
      setEntry(res?.data || null);
    } catch (err) {
      setEntryError(err?.message || 'Loyalty portal is currently unavailable.');
    } finally {
      setEntryLoading(false);
    }
  }, [publicToken, previewEntry]);

  const authGenerationRef = useRef(0);

  const loadDashboard = useCallback(async (expectedGen = authGenerationRef.current) => {
    try {
      const res = await api.customerPortal.getDashboard();
      if (expectedGen !== authGenerationRef.current) return;
      const d = res?.data || null;
      setDashboard(d);
      if (d?.customer) {
        setProfileName(d.customer.display_name || '');
        setProfileEmail(d.customer.email || '');
        setProfileLoyalty(Boolean(d.customer.consents?.LOYALTY));
        setProfileWhatsapp(Boolean(d.customer.consents?.WHATSAPP_PROMOTIONAL));
      }
      setAuthStep('AUTHENTICATED');
    } catch (err) {
      if (expectedGen !== authGenerationRef.current) return;
      setAuthStep('PHONE');
      setDashboard(null);
      setCsrfToken('');
      setAuthError(err?.message || 'Your session expired. Please verify your mobile number again.');
    }
  }, []);

  useEffect(() => {
    loadEntry();
  }, [loadEntry]);

  useEffect(() => {
    if (!entry?.available || previewEntry) return;
    const gen = authGenerationRef.current;
    api.customerPortal.restoreSession()
      .then((res) => {
        if (gen !== authGenerationRef.current) return;
        const csrf = res?.data?.csrfToken || '';
        if (csrf) {
          setCsrfToken(csrf);
          loadDashboard(gen);
        }
      })
      .catch(() => {
        // No active session cookie; remain on OTP login
      });
  }, [entry?.available, previewEntry, loadDashboard]);

  useEffect(() => {
    if (authStep !== 'AUTHENTICATED' || previewEntry) return undefined;
    const gen = authGenerationRef.current;
    return api.customerPortal.subscribeStream({
      onEvent: (eventName) => {
        if (eventName === 'portal_update' || eventName === 'sync_required') {
          loadDashboard(gen);
        }
      }
    });
  }, [authStep, previewEntry, loadDashboard]);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const t = setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const handleRequestOtp = async (e) => {
    e?.preventDefault?.();
    if (authBusy || cooldown > 0) return;
    setAuthBusy(true);
    setAuthError('');
    try {
      const res = await api.publicCustomerPortal.requestOtp(publicToken, { phone: phone.trim(), channel: 'SMS' });
      const d = res?.data || {};
      setChallengeId(d.challenge_id || '');
      setMaskedPhone(d.masked_phone || '');
      setCooldown(Number(d.resend_cooldown_seconds || 60));
      setOtpCode('');
      setAuthStep('OTP');
    } catch (err) {
      setAuthError(err?.message || 'Unable to send verification code.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    if (!isValidOtpCode(otpCode)) {
      setAuthError('Please enter the 6-digit verification code.');
      return;
    }
    setAuthBusy(true);
    setAuthError('');
    try {
      const res = await api.publicCustomerPortal.verifyOtp(publicToken, {
        challengeId,
        code: otpCode.trim(),
        phone: phone.trim()
      });
      const d = res?.data || {};
      if (d.status === 'AUTHENTICATED') {
        setCsrfToken(d.csrfToken || '');
        await loadDashboard();
      } else if (d.status === 'REGISTRATION_REQUIRED') {
        setRegToken(d.registration_token || '');
        setAuthStep('REGISTER');
      } else {
        setAuthError(d.message || 'Unable to verify your account.');
      }
    } catch (err) {
      setAuthError(err?.message || 'Incorrect or expired verification code.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCompleteRegistration = async (e) => {
    e.preventDefault();
    if (!regName.trim() || !privacyAck) {
      setAuthError('Please enter your name and accept the privacy notice.');
      return;
    }
    setAuthBusy(true);
    setAuthError('');
    try {
      const res = await api.publicCustomerPortal.completeRegistration(publicToken, {
        challengeId,
        registrationToken: regToken,
        phone: phone.trim(),
        name: regName.trim(),
        email: regEmail.trim() || null,
        privacyAcknowledged: privacyAck,
        loyaltyConsent,
        whatsappConsent,
        noticeVersion: 'v1.0'
      });
      const d = res?.data || {};
      if (d.status === 'AUTHENTICATED') {
        setCsrfToken(d.csrfToken || '');
        await loadDashboard();
      }
    } catch (err) {
      setAuthError(err?.message || 'Registration failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    authGenerationRef.current += 1;
    try {
      await api.customerPortal.logout(csrfToken);
    } catch {
      // Clear local state regardless
    }
    setCsrfToken('');
    setDashboard(null);
    setPointsData(null);
    setActivityData(null);
    setIdentQr(null);
    setOtpCode('');
    setAuthStep('PHONE');
    setActiveTab('OVERVIEW');
  };

  const handleTabChange = async (tab) => {
    setActiveTab(tab);
    if (tab === 'POINTS' && !pointsData) {
      try {
        const res = await api.customerPortal.getPoints({ page: 1, limit: 20 });
        setPointsData(res?.data || null);
      } catch (err) {
        setAuthError(err?.message || 'Failed to load points history.');
      }
    } else if (tab === 'ACTIVITY') {
      try {
        const res = await api.customerPortal.getActivity({ type: activityMode, page: 1, limit: 20 });
        setActivityData(res?.data || null);
      } catch (err) {
        setAuthError(err?.message || 'Failed to load activity.');
      }
    } else if (tab === 'ID_QR') {
      try {
        const res = await api.customerPortal.issueIdentificationToken(csrfToken);
        setIdentQr(res?.data || null);
      } catch (err) {
        setAuthError(err?.message || 'Failed to generate identification QR.');
      }
    }
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setProfileMsg('');
    try {
      await api.customerPortal.updateProfile(
        {
          name: profileName.trim(),
          email: profileEmail.trim() || null,
          loyaltyConsent: profileLoyalty,
          whatsappConsent: profileWhatsapp,
          noticeVersion: 'v1.0'
        },
        csrfToken
      );
      setProfileMsg('Profile and consent preferences saved.');
      await loadDashboard();
    } catch (err) {
      setProfileMsg(err?.message || 'Failed to update profile.');
    }
  };

  const accent = entry?.accent_color || dashboard?.portal?.accent_color || '#2C4C3F';

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#F7F6F4', fontFamily: 'Inter, system-ui, sans-serif', color: '#111D18', paddingBottom: '36px' }}>
      <div style={{ backgroundColor: accent, color: '#FFFFFF', padding: '18px 16px' }}>
        <div style={{ maxWidth: '640px', margin: '0 auto', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <div>
            <div style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase', opacity: 0.9 }}>
              {entry?.company_name || 'HealthyCafe'}
            </div>
            <h1 style={{ margin: '4px 0 0', fontSize: '21px', fontWeight: 800, color: '#FFFFFF' }}>
              {entry?.portal_title || dashboard?.portal?.title || 'Loyalty & Rewards'}
            </h1>
          </div>
          {authStep === 'AUTHENTICATED' && (
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={handleLogout}
                style={{ padding: '6px 10px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.4)', backgroundColor: 'transparent', color: '#FFFFFF', fontSize: '11px', fontWeight: 700, cursor: 'pointer' }}
              >
                Switch Account
              </button>
              <button
                type="button"
                onClick={handleLogout}
                style={{ padding: '6px 12px', borderRadius: '8px', border: '1px solid rgba(255,255,255,0.4)', backgroundColor: 'rgba(255,255,255,0.14)', color: '#FFFFFF', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}
              >
                Sign Out
              </button>
            </div>
          )}
        </div>
      </div>

      <div style={{ maxWidth: '640px', margin: '0 auto', padding: '16px' }}>
        {entryLoading ? (
          <div style={{ padding: '24px', textAlign: 'center', backgroundColor: '#FFFFFF', borderRadius: '14px' }}>Loading loyalty portal...</div>
        ) : entryError ? (
          <div style={{ padding: '20px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', borderRadius: '14px', color: '#991B1B' }}>
            <strong>Portal Unavailable</strong>
            <p style={{ margin: '6px 0 0', fontSize: '14px' }}>{entryError}</p>
          </div>
        ) : authStep !== 'AUTHENTICATED' ? (
          <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '18px' }}>
            {entry?.welcome_message && (
              <p style={{ margin: '0 0 14px', fontSize: '14px', color: '#475569' }}>{entry.welcome_message}</p>
            )}
            {authError && (
              <div style={{ marginBottom: '12px', padding: '10px', borderRadius: '8px', backgroundColor: '#FEF2F2', color: '#991B1B', fontSize: '13px' }}>
                {authError}
              </div>
            )}

            {authStep === 'PHONE' && (
              <form onSubmit={handleRequestOtp}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: 700, marginBottom: '6px' }}>
                  Enter your mobile number to verify
                </label>
                <input
                  type="tel"
                  required
                  placeholder="+91 98765 43210"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', border: '1px solid #CBD5E1', fontSize: '15px', marginBottom: '12px', boxSizing: 'border-box' }}
                />
                <button
                  type="submit"
                  disabled={authBusy || previewEntry}
                  style={{ width: '100%', padding: '11px', borderRadius: '10px', border: 'none', backgroundColor: accent, color: '#FFFFFF', fontWeight: 800, fontSize: '15px', cursor: 'pointer' }}
                >
                  {authBusy ? 'Sending Code...' : 'Send Verification Code'}
                </button>
              </form>
            )}

            {authStep === 'OTP' && (
              <form onSubmit={handleVerifyOtp}>
                <div style={{ fontSize: '13px', color: '#475569', marginBottom: '10px' }}>
                  Enter the 6-digit verification code sent to <strong>{maskedPhone}</strong>.
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  required
                  placeholder="6-digit code"
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '10px', border: '1px solid #CBD5E1', fontSize: '18px', letterSpacing: '0.2em', textAlign: 'center', marginBottom: '12px', boxSizing: 'border-box' }}
                />
                <button
                  type="submit"
                  disabled={authBusy}
                  style={{ width: '100%', padding: '11px', borderRadius: '10px', border: 'none', backgroundColor: accent, color: '#FFFFFF', fontWeight: 800, fontSize: '15px', cursor: 'pointer', marginBottom: '8px' }}
                >
                  {authBusy ? 'Verifying...' : 'Verify & Open Loyalty Portal'}
                </button>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#64748B' }}>
                  <button type="button" onClick={() => setAuthStep('PHONE')} style={{ border: 'none', background: 'transparent', color: accent, fontWeight: 700, cursor: 'pointer' }}>
                    Change Number
                  </button>
                  <button
                    type="button"
                    disabled={cooldown > 0 || authBusy}
                    onClick={handleRequestOtp}
                    style={{ border: 'none', background: 'transparent', color: cooldown > 0 ? '#94A3B8' : accent, fontWeight: 700, cursor: cooldown > 0 ? 'default' : 'pointer' }}
                  >
                    {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend Code'}
                  </button>
                </div>
              </form>
            )}

            {authStep === 'REGISTER' && (
              <form onSubmit={handleCompleteRegistration}>
                <div style={{ fontSize: '13px', color: '#475569', marginBottom: '10px' }}>
                  Mobile <strong>{maskedPhone}</strong> verified! Complete your profile to join:
                </div>
                <input
                  type="text"
                  required
                  maxLength={120}
                  placeholder="Your Name"
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                  style={{ width: '100%', padding: '9px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', marginBottom: '8px', boxSizing: 'border-box' }}
                />
                <input
                  type="email"
                  maxLength={150}
                  placeholder="Email (optional)"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  style={{ width: '100%', padding: '9px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', marginBottom: '10px', boxSizing: 'border-box' }}
                />
                <label style={{ display: 'flex', gap: '8px', fontSize: '13px', marginBottom: '8px' }}>
                  <input type="checkbox" checked={privacyAck} onChange={(e) => setPrivacyAck(e.target.checked)} />
                  <span>I acknowledge the privacy notice (required).</span>
                </label>
                <label style={{ display: 'flex', gap: '8px', fontSize: '13px', marginBottom: '8px' }}>
                  <input type="checkbox" checked={loyaltyConsent} onChange={(e) => setLoyaltyConsent(e.target.checked)} />
                  <span>Join the Loyalty &amp; Rewards program (optional).</span>
                </label>
                <label style={{ display: 'flex', gap: '8px', fontSize: '13px', marginBottom: '12px' }}>
                  <input type="checkbox" checked={whatsappConsent} onChange={(e) => setWhatsappConsent(e.target.checked)} />
                  <span>Receive promotional WhatsApp updates (optional).</span>
                </label>
                <button
                  type="submit"
                  disabled={authBusy}
                  style={{ width: '100%', padding: '11px', borderRadius: '10px', border: 'none', backgroundColor: accent, color: '#FFFFFF', fontWeight: 800, fontSize: '15px', cursor: 'pointer' }}
                >
                  {authBusy ? 'Creating Account...' : 'Complete Registration'}
                </button>
              </form>
            )}
          </div>
        ) : (
          <div>
            {/* Navigation Tabs */}
            <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', paddingBottom: '8px', marginBottom: '12px' }}>
              {[
                ['OVERVIEW', 'Overview'],
                dashboard?.portal?.sections?.points && ['POINTS', 'Points'],
                dashboard?.portal?.sections?.rewards && ['REWARDS', 'Rewards'],
                (dashboard?.portal?.sections?.purchase_history || dashboard?.portal?.sections?.group_history) && ['ACTIVITY', 'Activity'],
                dashboard?.portal?.sections?.identification_qr && ['ID_QR', 'My Loyalty QR'],
                ['PROFILE', 'Profile']
              ].filter(Boolean).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => handleTabChange(id)}
                  style={{
                    padding: '7px 13px',
                    borderRadius: '999px',
                    border: activeTab === id ? 'none' : '1px solid #CBD5E1',
                    backgroundColor: activeTab === id ? accent : '#FFFFFF',
                    color: activeTab === id ? '#FFFFFF' : '#334155',
                    fontSize: '12px',
                    fontWeight: 700,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer'
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {activeTab === 'OVERVIEW' && dashboard && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px' }}>
                  <div style={{ fontSize: '12px', color: '#64748B' }}>Welcome back</div>
                  <div style={{ fontSize: '18px', fontWeight: 800 }}>{dashboard.customer?.display_name}</div>
                  <div style={{ fontSize: '12px', color: '#64748B' }}>{dashboard.customer?.phone_masked} · Verified</div>
                </div>

                {dashboard.points && (
                  <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div>
                      <div style={{ fontSize: '12px', color: '#64748B', fontWeight: 700 }}>AVAILABLE POINTS</div>
                      <div style={{ fontSize: '26px', fontWeight: 800, color: accent }}>{dashboard.points.balance}</div>
                    </div>
                    <div style={{ textAlign: 'right', fontSize: '12px', color: '#64748B' }}>
                      Lifetime earned: <strong>{dashboard.points.lifetime_earned}</strong>
                    </div>
                  </div>
                )}

                {dashboard.streak && Number(dashboard.streak.required_days || 0) > 0 && (() => {
                  const reqVisits = Number(dashboard.streak.required_days || 0);
                  const completed = Math.min(reqVisits, Number(dashboard.streak.current_streak || 0));
                  const remaining = Math.max(0, reqVisits - completed);
                  const rewardText = dashboard.streak.reward_summary || 'a free reward';
                  const hasUnlocked = Number(dashboard.rewards?.available_count || 0) > 0;
                  return (
                    <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                        <strong style={{ fontSize: '14px' }}>Visit Reward Card</strong>
                        <span style={{ fontSize: '13px', fontWeight: 800, color: accent }}>
                          {completed} / {reqVisits} visits
                        </span>
                      </div>
                      <div style={{ fontSize: '12px', color: '#475569', marginBottom: '10px' }}>
                        Complete {reqVisits} qualifying {reqVisits === 1 ? 'visit' : 'visits'} and enjoy {rewardText} on your next visit.
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                        {Array.from({ length: Math.min(12, reqVisits) }).map((_, idx) => {
                          const filled = idx < completed;
                          return (
                            <div
                              key={idx}
                              style={{
                                width: '34px',
                                height: '34px',
                                borderRadius: '999px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '13px',
                                fontWeight: 800,
                                backgroundColor: filled ? accent : '#F1F5F9',
                                color: filled ? '#FFFFFF' : '#94A3B8',
                                border: filled ? `1px solid ${accent}` : '1px dashed #CBD5E1'
                              }}
                            >
                              {filled ? '✓' : idx + 1}
                            </div>
                          );
                        })}
                        <div
                          style={{
                            padding: '0 10px',
                            height: '34px',
                            borderRadius: '999px',
                            display: 'flex',
                            alignItems: 'center',
                            fontSize: '11px',
                            fontWeight: 800,
                            backgroundColor: hasUnlocked ? '#FEF3C7' : '#ECFDF5',
                            color: hasUnlocked ? '#92400E' : accent,
                            border: '1px solid #A7F3D0'
                          }}
                        >
                          {hasUnlocked ? 'Reward Ready!' : `Free: ${rewardText}`}
                        </div>
                      </div>
                      <div style={{ width: '100%', height: '8px', backgroundColor: '#E2E8F0', borderRadius: '999px', overflow: 'hidden', marginBottom: '6px' }}>
                        <div style={{
                          width: `${computeStreakProgressPercent(completed, reqVisits)}%`,
                          height: '100%',
                          backgroundColor: accent
                        }} />
                      </div>
                      <div style={{ fontSize: '11px', color: '#64748B', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '4px' }}>
                        <span>{remaining === 0 ? 'Cycle complete!' : `${remaining} more ${remaining === 1 ? 'visit' : 'visits'} to unlock`}</span>
                        {dashboard.streak.missed_day_policy === 'NEVER_RESET' && (
                          <span>Non-consecutive visits supported</span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {Array.isArray(dashboard.active_orders) && dashboard.active_orders.length > 0 && (
                  <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px' }}>
                    <div style={{ fontSize: '13px', fontWeight: 800, marginBottom: '8px' }}>Active Table Orders</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {dashboard.active_orders.map((ord) => (
                        <div key={ord.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 10px', borderRadius: '10px', backgroundColor: '#F8FAFC', border: '1px solid #E2E8F0', fontSize: '12px' }}>
                          <div>
                            <strong>Table {ord.table_number}</strong> · #{ord.public_order_ref}
                          </div>
                          <span style={{ padding: '2px 8px', borderRadius: '999px', fontWeight: 700, backgroundColor: '#ECFDF5', color: accent }}>
                            {ord.status === 'PENDING_ACCEPTANCE' || ord.status === 'PENDING' ? 'Submitted' : ord.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {dashboard.portal?.sections?.digital_menu && dashboard.portal?.general_menu_token && (
                  <a
                    href={`/menu/${encodeURIComponent(dashboard.portal.general_menu_token)}`}
                    style={{ display: 'block', textAlign: 'center', padding: '11px', borderRadius: '10px', backgroundColor: '#FFFFFF', border: `1px solid ${accent}`, color: accent, fontWeight: 800, textDecoration: 'none', fontSize: '14px' }}
                  >
                    Browse Café Digital Menu
                  </a>
                )}
              </div>
            )}

            {activeTab === 'POINTS' && (
              <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px' }}>
                <h3 style={{ margin: '0 0 10px', fontSize: '15px' }}>Points Ledger</h3>
                {!pointsData?.transactions?.length ? (
                  <div style={{ fontSize: '13px', color: '#64748B' }}>No points transactions yet.</div>
                ) : (
                  pointsData.transactions.map((tx) => (
                    <div key={tx.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #F1F5F9', fontSize: '13px' }}>
                      <div>
                        <div style={{ fontWeight: 700 }}>{tx.description}</div>
                        <div style={{ fontSize: '11px', color: '#64748B' }}>{new Date(tx.created_at).toLocaleDateString()}</div>
                      </div>
                      <div style={{ fontWeight: 800, color: tx.points_delta >= 0 ? '#059669' : '#DC2626' }}>
                        {tx.points_delta >= 0 ? `+${tx.points_delta}` : tx.points_delta}
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === 'REWARDS' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {!dashboard?.rewards?.items?.length ? (
                  <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '16px', fontSize: '13px', color: '#64748B' }}>
                    No rewards earned yet.
                  </div>
                ) : (
                  dashboard.rewards.items.map((r) => (
                    <div key={r.id} style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '14px' }}>{formatRewardSummary(r)}</div>
                        <div style={{ fontSize: '11px', color: '#64748B' }}>
                          {r.expires_at ? `Valid until ${new Date(r.expires_at).toLocaleDateString()}` : ''}
                        </div>
                      </div>
                      <span style={{ fontSize: '11px', fontWeight: 700, padding: '3px 8px', borderRadius: '999px', backgroundColor: r.effective_status === 'AVAILABLE' ? '#ECFDF5' : '#F1F5F9', color: r.effective_status === 'AVAILABLE' ? '#065F46' : '#475569' }}>
                        {r.effective_status}
                      </span>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === 'ACTIVITY' && (
              <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '14px' }}>
                <div style={{ display: 'flex', gap: '8px', marginBottom: '10px' }}>
                  <button type="button" onClick={async () => { setActivityMode('purchases'); const r = await api.customerPortal.getActivity({ type: 'purchases', page: 1, limit: 20 }); setActivityData(r?.data || null); }} style={{ padding: '5px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', backgroundColor: activityMode === 'purchases' ? accent : '#FFF', color: activityMode === 'purchases' ? '#FFF' : '#0F172A', fontSize: '12px', fontWeight: 700 }}>
                    My Purchases
                  </button>
                  <button type="button" onClick={async () => { setActivityMode('activity'); const r = await api.customerPortal.getActivity({ type: 'activity', page: 1, limit: 20 }); setActivityData(r?.data || null); }} style={{ padding: '5px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', backgroundColor: activityMode === 'activity' ? accent : '#FFF', color: activityMode === 'activity' ? '#FFF' : '#0F172A', fontSize: '12px', fontWeight: 700 }}>
                    Purchases &amp; Group Check-Ins
                  </button>
                </div>
                {JSON.stringify(activityData?.items || activityData?.purchases || activityData?.activities || []).length <= 2 ? (
                  <div style={{ fontSize: '13px', color: '#64748B' }}>No recorded activity yet.</div>
                ) : (
                  (activityData?.items || activityData?.purchases || activityData?.activities || []).map((row, idx) => (
                    <div key={row.id || row.invoice_id || idx} style={{ padding: '8px 0', borderBottom: '1px solid #F1F5F9', fontSize: '13px', display: 'flex', justifyContent: 'space-between' }}>
                      <span>{row.activity_type || row.invoice_number || 'Purchase'}</span>
                      <strong>{row.grand_total !== undefined ? `₹${Number(row.grand_total).toFixed(2)}` : row.business_date || ''}</strong>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === 'ID_QR' && (
              <div style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '18px', textAlign: 'center' }}>
                <h3 style={{ margin: '0 0 6px', fontSize: '16px' }}>My Loyalty Identification QR</h3>
                <p style={{ margin: '0 0 12px', fontSize: '12px', color: '#64748B' }}>
                  Show this short-lived QR to the cashier at checkout. It contains no mobile number or balance.
                </p>
                {identQr?.qr_svg && (
                  <div style={{ maxWidth: '220px', margin: '0 auto 10px' }} dangerouslySetInnerHTML={{ __html: identQr.qr_svg }} />
                )}
                {identQr?.expires_at && (
                  <div style={{ fontSize: '12px', color: '#64748B', marginBottom: '10px' }}>
                    Expires at {new Date(identQr.expires_at).toLocaleTimeString()}
                  </div>
                )}
                <button type="button" onClick={() => handleTabChange('ID_QR')} style={{ padding: '7px 14px', borderRadius: '8px', border: `1px solid ${accent}`, backgroundColor: '#FFFFFF', color: accent, fontWeight: 700, cursor: 'pointer' }}>
                  Refresh QR Token
                </button>
              </div>
            )}

            {activeTab === 'PROFILE' && (
              <form onSubmit={handleSaveProfile} style={{ backgroundColor: '#FFFFFF', borderRadius: '14px', border: '1px solid #E2E8F0', padding: '16px' }}>
                <h3 style={{ margin: '0 0 10px', fontSize: '15px' }}>Profile &amp; Consent Preferences</h3>
                {profileMsg && <div style={{ marginBottom: '10px', fontSize: '13px', color: accent, fontWeight: 700 }}>{profileMsg}</div>}
                <input type="text" value={profileName} onChange={(e) => setProfileName(e.target.value)} placeholder="Display Name" style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', marginBottom: '8px', boxSizing: 'border-box' }} />
                <input type="email" value={profileEmail} onChange={(e) => setProfileEmail(e.target.value)} placeholder="Email (optional)" style={{ width: '100%', padding: '8px 10px', borderRadius: '8px', border: '1px solid #CBD5E1', marginBottom: '10px', boxSizing: 'border-box' }} />
                <label style={{ display: 'flex', gap: '8px', fontSize: '13px', marginBottom: '8px' }}>
                  <input type="checkbox" checked={profileLoyalty} onChange={(e) => setProfileLoyalty(e.target.checked)} />
                  <span>Participate in Loyalty &amp; Rewards</span>
                </label>
                <label style={{ display: 'flex', gap: '8px', fontSize: '13px', marginBottom: '12px' }}>
                  <input type="checkbox" checked={profileWhatsapp} onChange={(e) => setProfileWhatsapp(e.target.checked)} />
                  <span>Receive Promotional WhatsApp Updates</span>
                </label>
                <button type="submit" style={{ width: '100%', padding: '10px', borderRadius: '8px', border: 'none', backgroundColor: accent, color: '#FFFFFF', fontWeight: 800, cursor: 'pointer' }}>
                  Save Preferences
                </button>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
