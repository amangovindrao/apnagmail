import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, connectAccountStream, errorMessage } from '../api';
import { Icon, Modal, Spinner } from '../ui';
import { isValidEmail } from '../lib/format';
import type { Account, DomainItem } from '../types';

interface Step {
  step: string;
  message: string;
  state: 'active' | 'done' | 'error';
}

const ADD_WEBSITE_VALUE = '__add_website__';

function normalizeDomainClient(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/^www\./, '')
    .replace(/^\.+|\.+$/g, '');
}

function cleanPrefix(raw: string): string {
  let p = raw.trim().toLowerCase();
  if (p.includes('@')) p = p.split('@')[0] || '';
  return p.replace(/\s+/g, '');
}

export function ConnectAccount({
  existingEmails,
  initialDomainId,
  onClose,
  onConnected,
}: {
  existingEmails: string[];
  initialDomainId?: number | null;
  onClose: () => void;
  onConnected: (account: Account) => void;
}) {
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [domainsLoaded, setDomainsLoaded] = useState(false);
  const [inputMode, setInputMode] = useState<'domain' | 'manual'>(initialDomainId ? 'domain' : 'manual');
  const [selectedDomainId, setSelectedDomainId] = useState<string>(initialDomainId ? String(initialDomainId) : '');
  const [prefix, setPrefix] = useState('');
  const [addingDomain, setAddingDomain] = useState(false);
  const [newDomainName, setNewDomainName] = useState('');
  const [newDomainDisplay, setNewDomainDisplay] = useState('');
  const [domainBusy, setDomainBusy] = useState(false);
  const [domainError, setDomainError] = useState('');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [imapSecure, setImapSecure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('465');
  const [smtpSecure, setSmtpSecure] = useState(true);
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  const [error, setError] = useState('');
  const [connected, setConnected] = useState<Account | null>(null);
  const doneRef = useRef(false);

  const loadDomains = useCallback(async () => {
    try {
      const r = await api<{ domains: DomainItem[] }>('/api/domains');
      const list = r.domains || [];
      setDomains(list);
      if (list.length > 0) {
        if (initialDomainId && list.some((d) => d.id === initialDomainId)) {
          setSelectedDomainId(String(initialDomainId));
          setInputMode('domain');
        } else {
          setSelectedDomainId((prev) => (prev && list.some((d) => String(d.id) === prev) ? prev : String(list[0].id)));
          setInputMode('domain');
        }
      }
    } catch {
      /* manual entry still works if domains fail to load */
    } finally {
      setDomainsLoaded(true);
    }
  }, [initialDomainId]);

  useEffect(() => {
    void loadDomains();
  }, [loadDomains]);

  const selectedDomain = useMemo(
    () => domains.find((d) => String(d.id) === selectedDomainId) || null,
    [domains, selectedDomainId],
  );

  const effectiveEmail = useMemo(() => {
    if (inputMode === 'domain' && selectedDomain) {
      const p = cleanPrefix(prefix);
      return p ? `${p}@${selectedDomain.domain}` : '';
    }
    return email.trim().toLowerCase();
  }, [inputMode, selectedDomain, prefix, email]);

  const isDuplicate = !!effectiveEmail && existingEmails.includes(effectiveEmail);

  async function handleQuickAddDomain() {
    setDomainError('');
    const clean = normalizeDomainClient(newDomainName);
    if (!clean || !clean.includes('.')) {
      setDomainError('Enter a valid domain name, for example repzos.in.');
      return;
    }
    setDomainBusy(true);
    try {
      const res = await api<{ domain: DomainItem }>('/api/domains', {
        body: { domain: clean, displayName: newDomainDisplay.trim() || clean },
      });
      setDomains((prev) => [...prev.filter((d) => d.id !== res.domain.id), res.domain].sort((a, b) => a.domain.localeCompare(b.domain)));
      setSelectedDomainId(String(res.domain.id));
      setInputMode('domain');
      setAddingDomain(false);
      setNewDomainName('');
      setNewDomainDisplay('');
    } catch (err) {
      setDomainError(errorMessage(err));
    } finally {
      setDomainBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    if (busy) return;
    if (inputMode === 'domain') {
      if (!selectedDomain) { setError('Select a website / domain, or switch to manual email entry.'); return; }
      const p = cleanPrefix(prefix);
      if (!p) { setError(`Enter the email prefix before @${selectedDomain.domain} (for example info, support, or verify).`); return; }
    }
    if (!isValidEmail(effectiveEmail)) { setError('Enter a valid professional email address, for example info@yourdomain.com.'); return; }
    if (existingEmails.includes(effectiveEmail)) { setError('This email account is already connected.'); return; }
    if (!password) { setError('Enter the mailbox password.'); return; }
    if (showAdvanced && (!imapHost.trim() || !smtpHost.trim())) { setError('Enter both the incoming and outgoing server names, or turn off advanced settings.'); return; }
    setBusy(true);
    setSteps([]);
    doneRef.current = false;
    try {
      const body: any = {
        email: effectiveEmail,
        password,
        displayName,
      };
      if (inputMode === 'domain' && selectedDomain) {
        body.domainId = selectedDomain.id;
        body.prefix = cleanPrefix(prefix);
        body.preferHostinger = !!selectedDomain.mxHostinger;
      }
      if (showAdvanced) {
        body.advanced = {
          imapHost: imapHost.trim(), imapPort: Number(imapPort) || 993, imapSecure,
          smtpHost: smtpHost.trim(), smtpPort: Number(smtpPort) || 465, smtpSecure, smtpStarttls: !smtpSecure,
        };
      }
      await connectAccountStream(body, (ev) => {
        if (ev.step === 'error') {
          setError(ev.message || 'Connection failed.');
          setSteps((prev) => prev.map((s) => (s.state === 'active' ? { ...s, state: 'error' } : s)));
          return;
        }
        if (ev.step === 'done' && ev.account) {
          doneRef.current = true;
          setConnected(ev.account);
          setSteps((prev) => [...prev.map((s) => ({ ...s, state: 'done' as const })), { step: 'done', message: ev.message || 'Connected.', state: 'done' }]);
          onConnected(ev.account);
          return;
        }
        if (ev.step === 'start') {
          setSteps([{ step: 'start', message: ev.message || 'Starting…', state: 'active' }]);
          return;
        }
        setSteps((prev) => [...prev.map((s) => ({ ...s, state: 'done' as const })), { step: ev.step || 'step', message: ev.message || '', state: 'active' }]);
      });
      if (!doneRef.current) {
        setError((prev) => prev || 'Connection closed before the server was verified. Try again.');
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add professional email account" onClose={onClose}>
      {connected ? (
        <div className="connect-done">
          <div className="connect-success-icon"><Icon name="check" size={26} /></div>
          <h3>{connected.email} is connected</h3>
          <p className="muted">
            Incoming: <strong>{connected.imapHost}:{connected.imapPort}</strong> · Outgoing: <strong>{connected.smtpHost}:{connected.smtpPort}</strong>
          </p>
          <p className="muted">Apna Gmail is now fetching your folders, emails and attachments in the background. New mail will arrive automatically.</p>
          <button className="btn btn-primary" onClick={onClose}>Go to inbox</button>
        </div>
      ) : (
        <form onSubmit={submit} className="connect-form">
          <div className="info-box">
            <Icon name="shield" size={18} />
            <div>
              <strong>Hostinger Business Email is configured automatically.</strong>
              <p>Apna Gmail checks <code>imap.hostinger.com:993</code> (SSL/TLS) and <code>smtp.hostinger.com:465</code> (with 587 STARTTLS fallback) automatically against the real mail server.</p>
            </div>
          </div>

          <div className="connect-mode-bar" role="tablist" aria-label="Email entry mode">
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'domain'}
              className={`connect-mode-tab ${inputMode === 'domain' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => {
                setInputMode('domain');
                setError('');
                if (domains.length === 0 && domainsLoaded) setAddingDomain(true);
              }}
            >
              <Icon name="globe" size={15} /> Select website
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'manual'}
              className={`connect-mode-tab ${inputMode === 'manual' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => { setInputMode('manual'); setAddingDomain(false); setError(''); }}
            >
              <Icon name="mail" size={15} /> Enter full email
            </button>
          </div>

          {inputMode === 'domain' ? (
            <>
              <label className="field">
                <span>Website / domain</span>
                <select
                  value={addingDomain ? ADD_WEBSITE_VALUE : selectedDomainId}
                  disabled={busy}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === ADD_WEBSITE_VALUE) {
                      setAddingDomain(true);
                      setDomainError('');
                    } else {
                      setAddingDomain(false);
                      setSelectedDomainId(v);
                      setError('');
                    }
                  }}
                >
                  {domains.length === 0 && <option value="">No websites added yet</option>}
                  {domains.map((d) => (
                    <option key={d.id} value={String(d.id)}>
                      {d.domain}{d.displayName !== d.domain ? ` — ${d.displayName}` : ''}{d.mxHostinger ? ' (Hostinger MX)' : ''}
                    </option>
                  ))}
                  <option value={ADD_WEBSITE_VALUE}>+ Add website…</option>
                </select>
              </label>

              {addingDomain && (
                <div className="quick-domain-box">
                  <strong>Add a new website / domain</strong>
                  <div className="edit-row">
                    <input
                      value={newDomainName}
                      onChange={(e) => { setNewDomainName(e.target.value); setDomainError(''); }}
                      placeholder="repzos.in"
                      disabled={domainBusy}
                      autoFocus
                    />
                    <input
                      value={newDomainDisplay}
                      onChange={(e) => setNewDomainDisplay(e.target.value)}
                      placeholder="Display name (optional)"
                      maxLength={120}
                      disabled={domainBusy}
                    />
                  </div>
                  {domainError && <div className="tiny" style={{ color: 'var(--danger)' }}>{domainError}</div>}
                  <div className="edit-actions">
                    {domains.length > 0 && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAddingDomain(false)} disabled={domainBusy}>Cancel</button>
                    )}
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleQuickAddDomain()} disabled={domainBusy || !newDomainName.trim()}>
                      {domainBusy ? <Spinner size={13} /> : <Icon name="plus" size={14} />} Add website
                    </button>
                  </div>
                </div>
              )}

              {selectedDomain && !addingDomain && (
                <div className="field">
                  <span>Email address prefix</span>
                  <div className="prefix-input-group">
                    <input
                      value={prefix}
                      onChange={(e) => {
                        const raw = e.target.value;
                        // If user pastes a full address like verify@repzos.in, extract the prefix cleanly.
                        setPrefix(raw.includes('@') ? cleanPrefix(raw) : raw.replace(/\s+/g, ''));
                        setError('');
                      }}
                      placeholder="info, support, verify…"
                      autoComplete="off"
                      disabled={busy}
                      autoFocus
                    />
                    <span className="prefix-suffix">@{selectedDomain.domain}</span>
                  </div>
                  {effectiveEmail && (
                    <small className={isDuplicate ? 'tiny' : 'muted'} style={isDuplicate ? { color: 'var(--danger)' } : undefined}>
                      {isDuplicate
                        ? `${effectiveEmail} is already connected.`
                        : <>Will connect: <strong>{effectiveEmail}</strong> — mailbox must already exist in Hostinger hPanel.</>}
                    </small>
                  )}
                  {!effectiveEmail && (
                    <small className="muted">Generating this address does not create the mailbox. Verify it already exists in Hostinger hPanel before connecting.</small>
                  )}
                </div>
              )}
            </>
          ) : (
            <label className="field">
              <span>Professional email address</span>
              <input value={email} onChange={(e) => { setEmail(e.target.value); setError(''); }} placeholder="info@yourdomain.com" type="email" autoComplete="off" disabled={busy} autoFocus />
              {isDuplicate && <small style={{ color: 'var(--danger)' }}>{effectiveEmail} is already connected.</small>}
            </label>
          )}

          <label className="field">
            <span>Email password</span>
            <input value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Mailbox password" type="password" autoComplete="off" disabled={busy} />
            <small className="muted">If your provider uses two-step verification, create an app password and use it here. Passwords are encrypted with AES-256-GCM before storage.</small>
          </label>
          <label className="field">
            <span>Display name <em>(optional)</em></span>
            <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="e.g. Repzos Info" maxLength={120} disabled={busy} />
          </label>
          <button type="button" className="link-btn" onClick={() => setShowAdvanced((v) => !v)} disabled={busy}>
            <Icon name="chevronDown" size={15} className={showAdvanced ? 'rot180' : ''} /> Advanced server settings (optional)
          </button>
          {showAdvanced && (
            <div className="advanced-grid">
              <label className="field"><span>IMAP server</span><input value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="imap.hostinger.com" disabled={busy} /></label>
              <label className="field"><span>IMAP port</span><input value={imapPort} onChange={(e) => setImapPort(e.target.value.replace(/\D/g, ''))} placeholder="993" disabled={busy} /></label>
              <label className="checkbox-line"><input type="checkbox" checked={imapSecure} onChange={(e) => setImapSecure(e.target.checked)} disabled={busy} /> SSL/TLS</label>
              <label className="field"><span>SMTP server</span><input value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.hostinger.com" disabled={busy} /></label>
              <label className="field"><span>SMTP port</span><input value={smtpPort} onChange={(e) => setSmtpPort(e.target.value.replace(/\D/g, ''))} placeholder="465" disabled={busy} /></label>
              <label className="checkbox-line"><input type="checkbox" checked={smtpSecure} onChange={(e) => setSmtpSecure(e.target.checked)} disabled={busy} /> SSL/TLS (port 465). Turn off for STARTTLS on port 587.</label>
            </div>
          )}
          {steps.length > 0 && (
            <ol className="connect-steps">
              {steps.map((s, i) => (
                <li key={i} className={`step-${s.state}`}>
                  {s.state === 'active' ? <Spinner size={14} /> : s.state === 'done' ? <Icon name="check" size={15} /> : <Icon name="alert" size={15} />}
                  <span>{s.message}</span>
                </li>
              ))}
            </ol>
          )}
          {error && <div className="form-error" role="alert"><Icon name="alert" size={16} /> <div><strong>Could not connect.</strong><br />{error}</div></div>}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy || isDuplicate || addingDomain}>
              {busy ? <Spinner size={15} /> : <Icon name="link" size={16} />} {busy ? 'Checking mail server…' : 'Connect account'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
