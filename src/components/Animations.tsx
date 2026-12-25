import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Creative App Opening / Splash Screen for Apna Gmail.
 * Animates the geometric envelope tile, flap unfold, diagonal paper-plane glint,
 * ambient pulse rings, wordmark reveal, and exits smoothly once the app is ready.
 */
let splashShownOnce = false;

export function SplashScreen({ ready }: { ready: boolean }) {
  const [phase, setPhase] = useState<'play' | 'exit' | 'gone'>(() => (splashShownOnce ? 'gone' : 'play'));
  const [minElapsed, setMinElapsed] = useState(false);

  useEffect(() => {
    if (phase === 'gone') return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const t = setTimeout(() => setMinElapsed(true), reduced ? 120 : 1050);
    return () => clearTimeout(t);
  }, [phase]);

  useEffect(() => {
    if (phase !== 'play' || !ready || !minElapsed) return;
    setPhase('exit');
    const t = setTimeout(() => {
      splashShownOnce = true;
      setPhase('gone');
    }, 480);
    return () => clearTimeout(t);
  }, [phase, ready, minElapsed]);

  if (phase === 'gone') return null;

  return (
    <div className={`splash-screen ${phase === 'exit' ? 'splash-exit' : ''}`} role="status" aria-label="Opening Apna Gmail">
      <div className="splash-ambient" aria-hidden="true">
        <span className="splash-ring splash-ring-1" />
        <span className="splash-ring splash-ring-2" />
        <span className="splash-glow" />
      </div>
      <div className="splash-center">
        <div className="splash-logo-stage">
          <svg className="splash-mark" viewBox="0 0 120 120" width="96" height="96" aria-hidden="true">
            <defs>
              <linearGradient id="apnaSplashBg" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#3b82f6" />
                <stop offset="100%" stopColor="#1558c0" />
              </linearGradient>
              <linearGradient id="apnaShine" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
                <stop offset="50%" stopColor="#ffffff" stopOpacity="0.45" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
              </linearGradient>
            </defs>
            <rect className="splash-tile" x="6" y="6" width="108" height="108" rx="28" fill="url(#apnaSplashBg)" />
            <rect className="splash-body" x="24" y="37" width="72" height="48" rx="9" fill="#ffffff" />
            <path className="splash-flap" d="M29 43 L60 66 L91 43" fill="none" stroke="#1a73e8" strokeWidth="7.5" strokeLinecap="round" strokeLinejoin="round" />
            <path className="splash-bar" d="M46 58 H74" stroke="#1a73e8" strokeWidth="6.5" strokeLinecap="round" />
            <path className="splash-plane" d="M84 28 L108 16 L96 42 L91 31 Z" fill="#dbeafe" stroke="#ffffff" strokeWidth="1.2" strokeLinejoin="round" />
            <rect className="splash-shine" x="-40" y="0" width="52" height="120" fill="url(#apnaShine)" transform="skewX(-18)" />
          </svg>
        </div>
        <div className="splash-wordmark">
          <span className="splash-apna">Apna</span>
          <span className="splash-gmail">Gmail</span>
        </div>
        <div className="splash-tagline">Your professional inbox, unified.</div>
        <div className="splash-progress" aria-hidden="true">
          <span className="splash-progress-bar" />
        </div>
      </div>
    </div>
  );
}

/**
 * Creative animated loader matching Apna Gmail's envelope motif.
 */
export function MailLoader({ label = 'Loading…', compact = false }: { label?: string; compact?: boolean }) {
  return (
    <div className={`mail-loader ${compact ? 'compact' : ''}`} role="status" aria-live="polite">
      <div className="ml-icon" aria-hidden="true">
        <svg viewBox="0 0 40 32" width={compact ? 22 : 34} height={compact ? 18 : 27}>
          <rect className="ml-env" x="2" y="4" width="36" height="24" rx="5" fill="none" stroke="currentColor" strokeWidth="2.4" />
          <path className="ml-flap" d="M4 7 L20 19 L36 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="ml-dot ml-dot-1" />
        <span className="ml-dot ml-dot-2" />
        <span className="ml-dot ml-dot-3" />
      </div>
      {label && <span className="ml-label">{label}</span>}
    </div>
  );
}

export interface SentEvent {
  id: number;
  title: string;
  subtitle?: string;
  scheduled?: boolean;
}

/**
 * Creative paper-plane launch → checkmark burst overlay shown when sending or scheduling an email.
 */
export function SentCelebration({ event, onDone }: { event: SentEvent | null; onDone: () => void }) {
  useEffect(() => {
    if (!event) return;
    const t = setTimeout(onDone, 2500);
    return () => clearTimeout(t);
  }, [event, onDone]);

  if (!event) return null;

  return createPortal(
    <div className="sent-pop-wrap" onClick={onDone} role="status" aria-live="polite">
      <div className="sent-pop-card">
        <div className="sent-stage" aria-hidden="true">
          <svg className="sent-arc" viewBox="0 0 64 48" width="54" height="40">
            <path className="sent-trail" d="M6 38 Q 26 26, 52 10" fill="none" stroke="currentColor" strokeWidth="2.2" strokeDasharray="4 4" strokeLinecap="round" />
            <g className="sent-plane">
              <path d="M48 6 L61 12 L46 21 L47 14 Z" fill="currentColor" />
            </g>
          </svg>
          <span className="sent-check-ring">
            <svg viewBox="0 0 28 28" width="26" height="26">
              <circle className="sent-circle" cx="14" cy="14" r="12" fill="none" stroke="currentColor" strokeWidth="2.6" />
              <path className="sent-check" d="M8.5 14.5 L12.3 18.2 L19.8 10.5" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        </div>
        <div className="sent-text">
          <strong>{event.title}</strong>
          {event.subtitle && <span>{event.subtitle}</span>}
        </div>
        <span className="sent-spark s1" aria-hidden="true" />
        <span className="sent-spark s2" aria-hidden="true" />
        <span className="sent-spark s3" aria-hidden="true" />
      </div>
    </div>,
    document.body,
  );
}
