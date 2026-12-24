import React, { useState } from 'react';
import { useAuth } from '../../context/AuthContext';
import { BRAND_CONFIG } from '../../config/branding';

// Brand Logo Component for HealthyCafe Cloud POS
function CafeBrandLogo() {
  return (
    <div className="cafe-brand-logo">
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <svg width="38" height="44" viewBox="0 0 40 46" fill="none" aria-hidden="true">
          <path d="M9 10h22l1.5 4H7.5L9 10Z" stroke="#125C32" strokeWidth="2.4" strokeLinejoin="round" />
          <path d="M12 6h16l1.2 4H10.8L12 6Z" stroke="#125C32" strokeWidth="2.4" strokeLinejoin="round" />
          <path d="M9.5 14h21l-2.6 24a2.5 2.5 0 0 1-2.5 2.2H14.6a2.5 2.5 0 0 1-2.5-2.2L9.5 14Z" stroke="#125C32" strokeWidth="2.4" strokeLinejoin="round" />
          <ellipse cx="20" cy="26.5" rx="5.2" ry="6.4" transform="rotate(-24 20 26.5)" fill="#125C32" />
          <path d="M17.5 21.8c2 2.4 3 5.2 4.8 9.2" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
          <span
            className="cafe-brand-title-text"
            style={{
              fontFamily: 'var(--font-ui)',
              fontSize: '1.5rem',
              fontWeight: 800,
              color: '#111D18',
              letterSpacing: '-0.025em',
              lineHeight: 1.1
            }}
          >
            {BRAND_CONFIG.appName}
          </span>
          <span
            className="cafe-brand-sub-text"
            style={{
              fontFamily: 'var(--font-body)',
              fontSize: '0.88rem',
              fontWeight: 500,
              color: '#5A6B62',
              marginTop: '2px',
              lineHeight: 1.2
            }}
          >
            Cloud POS
          </span>
        </div>
      </div>
    </div>
  );
}

export function LoginScreen() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [staySignedIn, setStaySignedIn] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const handleSubmit = async (e) => {
    e?.preventDefault?.();
    const cleanUser = username.trim();
    const cleanPass = password.trim();
    if (!cleanUser || !cleanPass) {
      setError('Please enter both username and password.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const userData = await login(cleanUser, cleanPass);
      const roleCode = (userData?.role?.code || userData?.role || '').toUpperCase();
      if (roleCode === 'WAITER') {
        window.history.pushState({}, '', '/waiter/tables');
      } else if (roleCode === 'CASHIER') {
        window.history.pushState({}, '', '/pos');
      } else {
        window.history.pushState({}, '', '/admin/dashboard');
      }
      window.dispatchEvent(new PopStateEvent('popstate'));
    } catch (err) {
      setError(err.message || 'Invalid username or password. Please verify your credentials.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="cafe-login-page">

      {/* Center Login Form Container */}
      <div className="cafe-login-form-container">
        {/* Exact Brand Identity */}
        <CafeBrandLogo />

        {/* Heading */}
        <h2 className="cafe-login-heading">Sign In</h2>
        <p className="cafe-login-subtitle">Access your store management system</p>

        {/* Error Alert */}
        {error && (
          <div className="cafe-login-alert" role="alert">
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{error}</span>
          </div>
        )}

        {/* Form */}
        <form onSubmit={handleSubmit}>
          {/* Username Input */}
          <div className="cafe-input-group">
            <div className="cafe-input-wrapper">
              <span className="cafe-input-icon">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                  <circle cx="12" cy="7" r="4" />
                </svg>
              </span>
              <input
                type="text"
                className="cafe-input-field"
                placeholder="Username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoFocus
                autoCapitalize="none"
                autoComplete="username"
                disabled={loading}
              />
            </div>
          </div>

          {/* Password Input with Show/Hide Toggle */}
          <div className="cafe-input-group">
            <div className="cafe-input-wrapper">
              <span className="cafe-input-icon">
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
              </span>
              <input
                type={showPassword ? 'text' : 'password'}
                className="cafe-input-field"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                disabled={loading}
              />
              <button
                type="button"
                className="cafe-password-toggle"
                onClick={() => setShowPassword(!showPassword)}
                title={showPassword ? 'Hide password' : 'Show password'}
                tabIndex={-1}
              >
                {showPassword ? (
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                    <line x1="1" y1="1" x2="23" y2="23" />
                  </svg>
                ) : (
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </button>
            </div>
          </div>

          {/* Stay Signed In Checkbox and Forgot Password Link */}
          <div className="cafe-login-options">
            <label className="cafe-checkbox-label">
              <input
                type="checkbox"
                className="cafe-checkbox-input"
                checked={staySignedIn}
                onChange={(e) => setStaySignedIn(e.target.checked)}
              />
              <span>Stay signed in</span>
            </label>
            <button
              type="button"
              className="cafe-forgot-link"
              onClick={() => setError('Please contact system administrator to reset your account credentials or PIN.')}
            >
              Forgot password?
            </button>
          </div>

          {/* Primary Sign In Button */}
          <button
            type="submit"
            className="cafe-btn-signin"
            disabled={loading}
          >
            {loading ? (
              <>Signing In...</>
            ) : (
              <>
                <span>Sign In</span>
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="5" y1="12" x2="19" y2="12" />
                  <polyline points="12 5 19 12 12 19" />
                </svg>
              </>
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
