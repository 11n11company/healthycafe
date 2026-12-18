import React, { useState, useEffect, useRef } from 'react';
import { api } from '../../services/api';
import {
  createInitialPublicRegistrationForm,
  validatePublicRegistrationForm
} from '../../utils/publicRegistration';

export function PublicCustomerRegistrationPage({ publicToken }) {
  const [configState, setConfigState] = useState({
    loading: true,
    error: '',
    data: null
  });
  const [form, setForm] = useState(createInitialPublicRegistrationForm);
  const [fieldErrors, setFieldErrors] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [submittedMessage, setSubmittedMessage] = useState('');
  const [whatsappConnect, setWhatsappConnect] = useState(null);
  const [returningCustomer, setReturningCustomer] = useState(null);
  const [showRegisterForm, setShowRegisterForm] = useState(false);
  const submitLockRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setConfigState({ loading: true, error: '', data: null });
    setSubmittedMessage('');
    setWhatsappConnect(null);
    setSubmitError('');
    setReturningCustomer(null);
    setShowRegisterForm(false);

    Promise.all([
      api.publicRegistration.getConfig(publicToken),
      api.customerPortal?.restoreSession ? api.customerPortal.restoreSession().catch(() => null) : Promise.resolve(null)
    ])
      .then(([res, sessionRes]) => {
        if (cancelled) return;
        const payload = res?.data || res;
        setConfigState({ loading: false, error: '', data: payload });
        const sessionData = sessionRes?.data || sessionRes;
        if (sessionData?.authenticated && sessionData?.customer) {
          setReturningCustomer(sessionData.customer);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setConfigState({
          loading: false,
          error: err?.message || 'Unable to load registration details. Please check your connection.',
          data: null
        });
      });

    return () => {
      cancelled = true;
    };
  }, [publicToken]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitLockRef.current || submitting) return;

    const check = validatePublicRegistrationForm(form);
    setFieldErrors(check.errors);
    setSubmitError('');
    if (!check.valid) return;

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const res = await api.publicRegistration.submit(publicToken, {
        ...check.cleanPayload,
        consentNoticeVersion: configState.data?.privacy_notice_version || 'v1.0'
      });
      const payload = res?.data || res;
      setSubmittedMessage(
        payload?.message ||
        'Thank you for submitting your registration. Our team can assist you with your loyalty membership during your next purchase.'
      );
      setWhatsappConnect(payload?.whatsapp_connect || null);
    } catch (err) {
      setSubmitError(err?.message || 'Registration could not be completed. Please try again.');
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  };

  const cfg = configState.data;

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'linear-gradient(160deg, #F0FDF4 0%, #ECFDF5 50%, #F8FAFC 100%)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px'
      }}
    >
      <main
        style={{
          width: '100%',
          maxWidth: '460px',
          backgroundColor: '#FFFFFF',
          borderRadius: '16px',
          boxShadow: '0 10px 30px rgba(10, 61, 41, 0.08)',
          border: '1px solid #D1FAE5',
          padding: '24px'
        }}
      >
        <div style={{ textAlign: 'center', marginBottom: '20px' }}>
          {cfg?.company_logo_url && (
            <img
              src={cfg.company_logo_url}
              alt={cfg.company_name || 'HealthyCafe'}
              style={{ maxHeight: '56px', marginBottom: '10px', objectFit: 'contain' }}
            />
          )}
          <div style={{ fontSize: '0.85rem', fontWeight: 700, color: '#065F46', letterSpacing: '0.04em', textTransform: 'uppercase' }}>
            {cfg?.company_name || 'HealthyCafe'}
          </div>
        </div>

        {configState.loading ? (
          <div style={{ textAlign: 'center', padding: '24px 0', color: '#475569', fontSize: '0.95rem' }}>
            Loading registration form...
          </div>
        ) : configState.error ? (
          <div role="alert" style={{ padding: '14px', borderRadius: '10px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '0.9rem' }}>
            {configState.error}
          </div>
        ) : !cfg?.available ? (
          <div role="status" style={{ textAlign: 'center', padding: '16px', borderRadius: '10px', backgroundColor: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E', fontSize: '0.92rem' }}>
            <div style={{ fontWeight: 700, marginBottom: '6px' }}>Registration Unavailable</div>
            <div>{cfg?.message || 'This QR registration link is currently inactive or expired.'}</div>
          </div>
        ) : submittedMessage ? (
          <div role="status" style={{ textAlign: 'center', padding: '20px 12px', borderRadius: '12px', backgroundColor: '#ECFDF5', border: '1px solid #A7F3D0', color: '#065F46' }}>
            <div style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: '8px' }}>Registration Submitted</div>
            <p style={{ margin: 0, fontSize: '0.92rem', lineHeight: 1.5 }}>{submittedMessage}</p>

            {whatsappConnect?.available && whatsappConnect?.wa_url ? (
              <div style={{ marginTop: '16px', padding: '14px', borderRadius: '10px', backgroundColor: '#FFFFFF', border: '1px solid #A7F3D0', textAlign: 'left' }}>
                <div style={{ fontWeight: 700, fontSize: '0.92rem', color: '#065F46', marginBottom: '6px' }}>
                  Connect WhatsApp (Optional — No OTP Required)
                </div>
                <p style={{ margin: '0 0 10px', fontSize: '0.8rem', color: '#334155', lineHeight: 1.4 }}>
                  {whatsappConnect.consent_notice}
                </p>
                <a
                  href={whatsappConnect.wa_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: 'inline-block',
                    width: '100%',
                    textAlign: 'center',
                    padding: '10px 14px',
                    borderRadius: '8px',
                    backgroundColor: '#16A34A',
                    color: '#FFFFFF',
                    fontWeight: 700,
                    fontSize: '0.9rem',
                    textDecoration: 'none',
                    boxSizing: 'border-box'
                  }}
                >
                  Open WhatsApp &amp; Confirm Loyalty Updates
                </a>
                <p style={{ margin: '8px 0 0', fontSize: '0.74rem', color: '#64748B' }}>
                  Opening this link does not enable messages by itself; authorization completes only when you send the confirmation from your registered mobile number.
                </p>
              </div>
            ) : cfg?.whatsapp_connect && !cfg.whatsapp_connect.available ? (
              <p style={{ marginTop: '12px', marginBottom: 0, fontSize: '0.78rem', color: '#475569' }}>
                WhatsApp loyalty alerts are not currently enabled at this café.
              </p>
            ) : null}
          </div>
        ) : returningCustomer && !showRegisterForm ? (
          <div style={{ padding: '16px', background: '#ECFDF5', borderRadius: '12px', border: '1px solid #A7F3D0' }}>
            <div style={{ fontWeight: 700, color: '#065F46', fontSize: '1.05rem', marginBottom: '6px' }}>
              Welcome back, {returningCustomer.display_name || 'Guest'}!
            </div>
            <p style={{ margin: '0 0 12px', fontSize: '0.88rem', color: '#064E3B', lineHeight: 1.45 }}>
              Your mobile number ({returningCustomer.phone_masked}) is already verified and linked to your HealthyCafe Rewards account.
            </p>
            <button
              type="button"
              onClick={() => setShowRegisterForm(true)}
              style={{ width: '100%', padding: '10px 14px', borderRadius: '10px', border: '1px solid #065F46', background: '#FFFFFF', color: '#065F46', fontWeight: 700, cursor: 'pointer', fontSize: '0.88rem' }}
            >
              Register Another Guest
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div style={{ textAlign: 'center' }}>
              <h1 style={{ margin: '0 0 6px', fontSize: '1.3rem', fontWeight: 800, color: '#0F172A' }}>
                {cfg.heading}
              </h1>
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#475569', lineHeight: 1.45 }}>
                {cfg.welcome_message}
              </p>
            </div>

            {submitError && (
              <div role="alert" style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '0.84rem' }}>
                {submitError}
              </div>
            )}

            <div>
              <label htmlFor="pub-reg-name" style={{ display: 'block', fontSize: '0.84rem', fontWeight: 600, color: '#1E293B', marginBottom: '5px' }}>
                Full Name *
              </label>
              <input
                id="pub-reg-name"
                type="text"
                required
                maxLength={150}
                value={form.fullName}
                onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))}
                placeholder="Enter your full name"
                style={{ width: '100%', padding: '11px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '1rem', boxSizing: 'border-box' }}
              />
              {fieldErrors.fullName && (
                <div style={{ color: '#B91C1C', fontSize: '0.78rem', marginTop: '4px' }}>{fieldErrors.fullName}</div>
              )}
            </div>

            <div>
              <label htmlFor="pub-reg-phone" style={{ display: 'block', fontSize: '0.84rem', fontWeight: 600, color: '#1E293B', marginBottom: '5px' }}>
                Mobile Number *
              </label>
              <input
                id="pub-reg-phone"
                type="tel"
                inputMode="tel"
                required
                value={form.phone}
                onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                placeholder="e.g. 9876543210 or +919876543210"
                style={{ width: '100%', padding: '11px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', fontSize: '1rem', boxSizing: 'border-box' }}
              />
              {fieldErrors.phone && (
                <div style={{ color: '#B91C1C', fontSize: '0.78rem', marginTop: '4px' }}>{fieldErrors.phone}</div>
              )}
            </div>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '0.84rem', color: '#1E293B', cursor: 'pointer', padding: '8px', borderRadius: '8px', backgroundColor: '#F8FAFC' }}>
              <input
                id="pub-reg-loyalty"
                type="checkbox"
                checked={form.loyaltyConsent}
                onChange={(e) => setForm((f) => ({ ...f, loyaltyConsent: e.target.checked }))}
                style={{ marginTop: '2px', width: '18px', height: '18px' }}
              />
              <span>{cfg.loyalty_consent_text}</span>
            </label>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '0.84rem', color: '#1E293B', cursor: 'pointer', padding: '8px', borderRadius: '8px', backgroundColor: '#F8FAFC' }}>
              <input
                id="pub-reg-whatsapp"
                type="checkbox"
                checked={form.whatsappConsent}
                onChange={(e) => setForm((f) => ({ ...f, whatsappConsent: e.target.checked }))}
                style={{ marginTop: '2px', width: '18px', height: '18px' }}
              />
              <span>{cfg.whatsapp_consent_text}</span>
            </label>

            <div style={{ fontSize: '0.76rem', color: '#475569', backgroundColor: '#F8FAFC', padding: '10px', borderRadius: '8px', border: '1px solid #E2E8F0', lineHeight: 1.4 }}>
              {cfg.privacy_notice}
            </div>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '0.82rem', color: '#0F172A', cursor: 'pointer' }}>
              <input
                id="pub-reg-privacy"
                type="checkbox"
                checked={form.privacyAcknowledged}
                onChange={(e) => setForm((f) => ({ ...f, privacyAcknowledged: e.target.checked }))}
                style={{ marginTop: '2px', width: '18px', height: '18px' }}
              />
              <span>I have read and acknowledge the privacy notice. *</span>
            </label>
            {fieldErrors.privacyAcknowledged && (
              <div style={{ color: '#B91C1C', fontSize: '0.78rem' }}>{fieldErrors.privacyAcknowledged}</div>
            )}

            <button
              type="submit"
              disabled={submitting}
              style={{
                width: '100%',
                padding: '13px',
                borderRadius: '10px',
                border: 'none',
                backgroundColor: submitting ? '#6EE7B7' : '#0A3D29',
                color: '#FFFFFF',
                fontSize: '1rem',
                fontWeight: 700,
                cursor: submitting ? 'not-allowed' : 'pointer',
                marginTop: '4px'
              }}
            >
              {submitting ? 'Submitting...' : 'Complete Registration'}
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
