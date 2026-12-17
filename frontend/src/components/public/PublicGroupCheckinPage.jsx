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

  const [otp, setOtp] = useState('');
  const [fullName, setFullName] = useState('');
  const [phone, setPhone] = useState('');
  const [loyaltyConsent, setLoyaltyConsent] = useState(false);
  const [whatsappConsent, setWhatsappConsent] = useState(false);
  const [privacyAcknowledged, setPrivacyAcknowledged] = useState(false);

  const [fieldErrors, setFieldErrors] = useState({});
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submittedResult, setSubmittedResult] = useState(null);
  const submitLockRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!isValidGroupCheckinToken(publicToken)) {
        setConfig({
          available: false,
          reason_code: 'SESSION_INVALID',
          message: 'This group check-in QR code is invalid or no longer active.'
        });
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadError('');
      try {
        const res = await api.publicGroupCheckin.getConfig(publicToken);
        if (!cancelled) {
          setConfig(res?.data || res);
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

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;

    const validation = validatePublicGroupClaimForm({
      fullName,
      phone,
      privacyAcknowledged,
      otpRequired: Boolean(config?.otp_required),
      otp
    });
    if (!validation.valid) {
      setFieldErrors(validation.errors);
      return;
    }

    setFieldErrors({});
    setSubmitError('');
    setSubmitting(true);
    submitLockRef.current = true;
    try {
      const res = await api.publicGroupCheckin.submitClaim(publicToken, {
        ...(config?.otp_required ? { otp: otp.trim() } : {}),
        fullName: fullName.trim(),
        phone: phone.trim(),
        loyaltyConsent: Boolean(loyaltyConsent),
        whatsappConsent: Boolean(whatsappConsent),
        privacyAcknowledged: true,
        consentNoticeVersion: config?.privacy_notice_version
      });
      setSubmittedResult(res?.data || res);
    } catch (err) {
      setSubmitError(err?.message || 'Could not submit your check-in request. Please ask the cashier.');
      if (['OTP_LIMIT_REACHED', 'SESSION_EXPIRED', 'SESSION_CLOSED', 'OTP_LOCKED'].includes(err?.code)) {
        const refreshed = await api.publicGroupCheckin.getConfig(publicToken).catch(() => null);
        if (refreshed) setConfig(refreshed?.data || refreshed);
      }
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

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
            {config?.company_name || 'HealthyCafe'} — Group Bill Check-In
          </div>
          {config?.available && (
            <>
              <h1 style={{ margin: '8px 0 6px', fontSize: '21px', fontWeight: 700 }}>
                Check In on This Bill
              </h1>
              <p style={{ margin: 0, fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
                {config.checkin_instructions}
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
            <div style={{ fontSize: '17px', fontWeight: 700, marginBottom: '6px' }}>Request Submitted</div>
            <div style={{ fontSize: '14px' }}>{submittedResult.message}</div>
          </div>
        )}

        {!loading && !loadError && config?.available && !submittedResult && (
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {submitError && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '13px' }}>
                {submitError}
              </div>
            )}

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
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="Enter 6-digit Bill OTP"
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid #065F46', backgroundColor: '#F0FDF4', fontSize: '18px', fontWeight: 700, letterSpacing: '0.2em', textAlign: 'center', boxSizing: 'border-box' }}
                />
                {fieldErrors.otp && <div style={{ color: '#B91C1C', fontSize: '12px', marginTop: '4px' }}>{fieldErrors.otp}</div>}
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
              {submitting ? 'Submitting...' : 'Submit Check-In Request'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
