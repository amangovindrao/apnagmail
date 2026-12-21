import React, { useState } from 'react';
import { api, errorMessage } from '../api';
import { Logo, Icon, Spinner } from '../ui';

export function AuthScreen({ hasUsers, onAuthed }: { hasUsers: boolean; onAuthed: (data: { user: any; settings: any }) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>(hasUsers ? 'login' : 'register');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const timezone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
  })();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (mode === 'register') {
      if (password.length < 8) { setError('Password must have at least 8 characters.'); return; }
      if (password !== confirm) { setError('The passwords do not match.'); return; }
    }
    setBusy(true);
    try {
      if (mode === 'register') {
        await api('/api/auth/register', { body: { email, password, name, timezone } });
      } else {
        await api('/api/auth/login', { body: { email, password } });
      }
      const me = await api('/api/auth/me');
      if (me.user) onAuthed({ user: me.user, settings: me.settings });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-brand-panel">
          <Logo size={44} />
          <h1>Connect all your professional emails in one place.</h1>
          <ul>
            <li><Icon name="check" size={16} /> Connect Hostinger Business Email &amp; custom domain mailboxes with just email and password</li>
            <li><Icon name="check" size={16} /> Real-time IMAP IDLE &amp; SMTP sync with unified inbox and All Mail</li>
            <li><Icon name="check" size={16} /> Automatic OTP detection, meeting and task extraction</li>
            <li><Icon name="check" size={16} /> Multiple business domains, share sheet &amp; installable mobile PWA</li>
          </ul>
          <div className="auth-secure"><Icon name="shield" size={16} /> Passwords are encrypted on your server and never sent to the browser.</div>
        </div>
        <form className="auth-form" onSubmit={submit}>
          <h2>{mode === 'login' ? 'Sign in to Apna Gmail' : hasUsers ? 'Create another account' : 'Create your Apna Gmail account'}</h2>
          <p className="muted">{mode === 'login' ? 'Use your Apna Gmail login. This is not your mail provider password.' : 'This login protects the app on this server. Add your mail accounts after sign-up.'}</p>
          {mode === 'register' && (
            <label className="field">
              <span>Your name</span>
              <input id="auth-name" name="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" autoComplete="name" maxLength={120} />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input id="auth-email" name="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" autoComplete="username" required />
          </label>
          <label className="field">
            <span>Password</span>
            <div className="pw-wrap">
              <input id="auth-password" name="password" type={showPw ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} placeholder={mode === 'register' ? 'At least 8 characters' : 'Password'} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} required />
              <button type="button" className="pw-toggle" onClick={() => setShowPw((v) => !v)}>{showPw ? 'Hide' : 'Show'}</button>
            </div>
          </label>
          {mode === 'register' && (
            <label className="field">
              <span>Confirm password</span>
              <input id="auth-confirm" name="confirmPassword" type={showPw ? 'text' : 'password'} value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Repeat the password" autoComplete="new-password" required />
            </label>
          )}
          {error && <div className="form-error" role="alert"><Icon name="alert" size={16} /> {error}</div>}
          <button className="btn btn-primary btn-lg" disabled={busy} type="submit">
            {busy ? <Spinner size={16} /> : <Icon name={mode === 'login' ? 'logout' : 'user'} size={17} />}
            {mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
          {hasUsers && (
            <button type="button" className="btn btn-ghost" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(''); }}>
              {mode === 'login' ? 'Need an account? Create one' : 'Already have an account? Sign in'}
            </button>
          )}
          <p className="tiny muted">Time zone detected: {timezone}. You can change it later in Settings.</p>
        </form>
      </div>
    </div>
  );
}
