import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, errorMessage } from '../api';
import { Icon, Logo, Spinner } from '../ui';

const BIO_KEY = 'apna_bio_cred_id';

export function biometricAvailable(): boolean {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;
}

export function hasLocalBiometric(): boolean {
  try { return !!localStorage.getItem(BIO_KEY); } catch { return false; }
}

export async function enrollBiometric(userEmail: string): Promise<boolean> {
  if (!biometricAvailable()) return false;
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userId = crypto.getRandomValues(new Uint8Array(16));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Apna Gmail', id: window.location.hostname },
      user: { id: userId, name: userEmail, displayName: userEmail },
      pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
      timeout: 60000,
    },
  }) as PublicKeyCredential | null;
  if (!cred) return false;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(cred.rawId)));
  localStorage.setItem(BIO_KEY, b64);
  return true;
}

export function clearLocalBiometric() {
  try { localStorage.removeItem(BIO_KEY); } catch { /* ignore */ }
}

export async function verifyBiometric(): Promise<boolean> {
  if (!biometricAvailable()) return false;
  const b64 = localStorage.getItem(BIO_KEY);
  if (!b64) return false;
  const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ id: raw, type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  return !!assertion;
}

export function AppLockScreen({ userEmail, onUnlock }: { userEmail: string; onUnlock: () => void }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [bioReady, setBioReady] = useState(false);

  useEffect(() => {
    setBioReady(biometricAvailable() && hasLocalBiometric());
  }, []);

  const submitPin = async (code: string) => {
    if (busy || code.length < 4) return;
    setBusy(true);
    setError('');
    try {
      await api('/api/lock/verify', { body: { pin: code } });
      onUnlock();
    } catch (e) {
      setError(errorMessage(e));
      setPin('');
    } finally {
      setBusy(false);
    }
  };

  const tryBio = async () => {
    setError('');
    try {
      const ok = await verifyBiometric();
      if (ok) onUnlock();
    } catch {
      setError('Biometric unlock cancelled. Enter your PIN.');
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key) && pin.length < 6) {
        const next = pin + e.key;
        setPin(next);
        setError('');
      } else if (e.key === 'Backspace') {
        setPin((p) => p.slice(0, -1));
      } else if (e.key === 'Enter' && pin.length >= 4) {
        void submitPin(pin);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pin, busy]);

  return createPortal(
    <div className="lock-overlay" role="dialog" aria-modal="true" aria-label="Apna Gmail locked">
      <div className="lock-card">
        <Logo size={42} withText={false} />
        <h2>Apna Gmail Locked</h2>
        <p className="tiny muted">{userEmail}</p>
        <div className="pin-dots" aria-label={`${pin.length} digits entered`}>
          {Array.from({ length: 6 }).map((_, i) => (
            <span key={i} className={`pin-dot ${i < pin.length ? 'filled' : ''}`} />
          ))}
        </div>
        {error && <div className="lock-err" role="alert">{error}</div>}
        <div className="pin-pad">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
            <button key={d} type="button" className="pin-key" disabled={busy || pin.length >= 6} onClick={() => { setPin((p) => (p.length < 6 ? p + d : p)); setError(''); }}>{d}</button>
          ))}
          <button type="button" className="pin-key muted-key" onClick={() => setPin((p) => p.slice(0, -1))} aria-label="Delete digit">
            <Icon name="chevronLeft" size={20} />
          </button>
          <button type="button" className="pin-key" disabled={busy || pin.length >= 6} onClick={() => { setPin((p) => (p.length < 6 ? p + '0' : p)); setError(''); }}>0</button>
          <button type="button" className="pin-key accent-key" disabled={busy || pin.length < 4} onClick={() => void submitPin(pin)} aria-label="Unlock">
            {busy ? <Spinner size={16} /> : <Icon name="check" size={20} />}
          </button>
        </div>
        {bioReady && (
          <button type="button" className="btn btn-outline btn-sm lock-bio-btn" onClick={() => void tryBio()}>
            <Icon name="fingerprint" size={17} /> Unlock with Face ID / Touch ID
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
