import React, { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { Icon, Spinner } from '../ui';
import { copyText, shortDate, timeAgo } from '../lib/format';
import type { DomainItem } from '../types';

interface Props {
  refreshTick: number;
  onAddMailbox: (domainId: number) => void;
  onDomainsChanged: () => void;
  onToast: (msg: string) => void;
}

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

export function DomainsTab({ refreshTick, onAddMailbox, onDomainsChanged, onToast }: Props) {
  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [domainInput, setDomainInput] = useState('');
  const [displayInput, setDisplayInput] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState('');

  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDomain, setEditDomain] = useState('');
  const [editDisplay, setEditDisplay] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [expandedDns, setExpandedDns] = useState<Set<number>>(new Set());

  const load = useCallback(async () => {
    try {
      const r = await api<{ domains: DomainItem[] }>('/api/domains');
      setDomains(r.domains || []);
    } catch (e) {
      onToast(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  async function addDomain(e: React.FormEvent) {
    e.preventDefault();
    setFormError('');
    const clean = normalizeDomainClient(domainInput);
    if (!clean || !clean.includes('.')) {
      setFormError('Enter a valid domain name, for example repzos.in or thescaleon.com.');
      return;
    }
    setFormBusy(true);
    try {
      const res = await api<{ domain: DomainItem }>('/api/domains', {
        body: { domain: clean, displayName: displayInput.trim() || clean },
      });
      setDomainInput('');
      setDisplayInput('');
      setAdding(false);
      onToast(`${res.domain.domain} added. Ownership verification is separate via DNS TXT.`);
      await load();
      onDomainsChanged();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setFormBusy(false);
    }
  }

  function startEdit(d: DomainItem) {
    setEditingId(d.id);
    setEditDomain(d.domain);
    setEditDisplay(d.displayName);
  }

  async function saveEdit(d: DomainItem) {
    const nextDomain = normalizeDomainClient(editDomain);
    if (!nextDomain || !nextDomain.includes('.')) {
      onToast('Enter a valid domain name.');
      return;
    }
    setBusyId(d.id);
    try {
      await api(`/api/domains/${d.id}`, {
        method: 'PATCH',
        body: { domain: nextDomain, displayName: editDisplay.trim() || nextDomain },
      });
      setEditingId(null);
      onToast(nextDomain !== d.domain ? `Updated to ${nextDomain}. Verification reset.` : `Updated ${d.domain}`);
      await load();
      onDomainsChanged();
    } catch (err) {
      onToast(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function verifyDns(d: DomainItem) {
    setBusyId(d.id);
    try {
      const res = await api<{ verified: boolean; foundHost: string; domain: DomainItem }>(`/api/domains/${d.id}/verify`, { body: {} });
      setDomains((prev) => prev.map((x) => (x.id === d.id ? res.domain : x)));
      if (res.verified) {
        onToast(`${d.domain} ownership verified via DNS (${res.foundHost}).`);
      } else {
        setExpandedDns((prev) => new Set(prev).add(d.id));
        onToast(`DNS TXT record not found yet for ${d.domain}.`);
      }
      onDomainsChanged();
    } catch (err) {
      onToast(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function removeDomain(d: DomainItem) {
    const msg = d.mailboxCount > 0
      ? `Remove ${d.domain} from Websites & Domains? Your ${d.mailboxCount} connected mailbox(es) will stay connected.`
      : `Remove ${d.domain} from Websites & Domains?`;
    if (!window.confirm(msg)) return;
    setBusyId(d.id);
    try {
      await api(`/api/domains/${d.id}`, { method: 'DELETE' });
      onToast(`${d.domain} removed`);
      await load();
      onDomainsChanged();
    } catch (err) {
      onToast(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  }

  async function copy(text: string, label: string) {
    if (await copyText(text)) onToast(`${label} copied`);
    else onToast('Could not copy automatically.');
  }

  function toggleDns(id: number) {
    setExpandedDns((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div>
      <div className="settings-bar">
        <p className="muted">Save your websites and business domains (e.g. <code>repzos.in</code>, <code>thescaleon.com</code>) for quick email address generation and mailbox grouping.</p>
        <button className="btn btn-primary" onClick={() => { setAdding((v) => !v); setFormError(''); }}>
          <Icon name={adding ? 'close' : 'plus'} size={16} /> {adding ? 'Cancel' : 'Add website'}
        </button>
      </div>

      <div className="info-box domain-note">
        <Icon name="shield" size={18} />
        <div>
          <strong>Domain verification is separate from mailbox login.</strong>
          <p>Adding a domain does not verify ownership or create email accounts. Create mailboxes in Hostinger hPanel first, then connect them using IMAP/SMTP verification. Ownership can be verified anytime with a DNS TXT record.</p>
        </div>
      </div>

      {adding && (
        <form className="settings-card domain-add-form" onSubmit={addDomain}>
          <h3>Add a website or domain</h3>
          <div className="edit-row">
            <label className="field">
              <span>Domain name</span>
              <input
                value={domainInput}
                onChange={(e) => { setDomainInput(e.target.value); setFormError(''); }}
                placeholder="repzos.in"
                autoFocus
                disabled={formBusy}
              />
            </label>
            <label className="field">
              <span>Display name <em>(optional)</em></span>
              <input
                value={displayInput}
                onChange={(e) => setDisplayInput(e.target.value)}
                placeholder="e.g. Repzos"
                maxLength={120}
                disabled={formBusy}
              />
            </label>
          </div>
          {domainInput.trim() && normalizeDomainClient(domainInput) !== domainInput.trim().toLowerCase() && (
            <p className="tiny muted">Will be saved as <strong>{normalizeDomainClient(domainInput)}</strong></p>
          )}
          {formError && <div className="form-error" role="alert"><Icon name="alert" size={15} /> {formError}</div>}
          <div className="edit-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setAdding(false); setFormError(''); }} disabled={formBusy}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={formBusy || !domainInput.trim()}>
              {formBusy ? <Spinner size={14} /> : <Icon name="check" size={15} />} Save website
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="center-pad"><Spinner size={24} /></div>
      ) : domains.length === 0 ? (
        <div className="settings-card domain-empty">
          <Icon name="globe" size={26} />
          <div>
            <strong>No websites added yet</strong>
            <p className="muted tiny">Add your business domains like <code>repzos.in</code> or <code>thescaleon.com</code> so you can pick them from a dropdown when connecting Hostinger mailboxes.</p>
          </div>
        </div>
      ) : (
        domains.map((d) => {
          const isEditing = editingId === d.id;
          const isBusy = busyId === d.id;
          const showDns = expandedDns.has(d.id) || d.verificationStatus === 'failed';
          const statusTone = d.verificationStatus === 'verified' ? 'badge-green' : d.verificationStatus === 'failed' ? 'badge-red' : 'badge-amber';
          const statusLabel = d.verificationStatus === 'verified' ? 'Ownership verified' : d.verificationStatus === 'failed' ? 'Verification failed' : 'Unverified';
          return (
            <div className="account-card domain-card" key={d.id}>
              {isEditing ? (
                <div className="domain-edit-form">
                  <div className="edit-row">
                    <label className="field">
                      <span>Domain name</span>
                      <input value={editDomain} onChange={(e) => setEditDomain(e.target.value)} disabled={isBusy} />
                    </label>
                    <label className="field">
                      <span>Display name</span>
                      <input value={editDisplay} onChange={(e) => setEditDisplay(e.target.value)} maxLength={120} disabled={isBusy} />
                    </label>
                  </div>
                  {normalizeDomainClient(editDomain) !== d.domain && (
                    <p className="tiny muted">Changing the domain name resets DNS ownership verification.</p>
                  )}
                  <div className="edit-actions">
                    <button className="btn btn-ghost btn-sm" onClick={() => setEditingId(null)} disabled={isBusy}>Cancel</button>
                    <button className="btn btn-primary btn-sm" onClick={() => void saveEdit(d)} disabled={isBusy}>
                      {isBusy ? <Spinner size={14} /> : <Icon name="check" size={15} />} Save changes
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="account-card-head">
                    <span className="domain-icon"><Icon name="globe" size={18} /></span>
                    <div className="account-card-title">
                      <strong>{d.domain}</strong>
                      <span className="tiny muted">{d.displayName !== d.domain ? `${d.displayName} · ` : ''}Added {shortDate(d.createdAt)} · {d.mailboxCount} mailbox{d.mailboxCount === 1 ? '' : 'es'}</span>
                    </div>
                    <div className="domain-badges">
                      {d.mxHostinger && <span className="badge badge-blue" title="Informational MX check — does not verify ownership">Hostinger MX</span>}
                      <span className={`badge ${statusTone}`}>{statusLabel}</span>
                    </div>
                  </div>

                  {d.mailboxes.length > 0 ? (
                    <div className="domain-mailboxes">
                      <span className="tiny muted domain-subhead">Associated mailboxes</span>
                      {d.mailboxes.map((m) => (
                        <div className="domain-mailbox-row" key={m.id}>
                          <span className="acct-dot" style={{ background: m.color }} />
                          <strong>{m.email}</strong>
                          <span className="tiny muted">{m.provider}</span>
                          <span className={`badge ${m.status === 'connected' ? 'badge-green' : m.status === 'error' ? 'badge-red' : 'badge-amber'}`}>
                            {m.status === 'connected' ? 'Connected' : m.status === 'error' ? 'Needs attention' : m.status}
                          </span>
                          <span className="tiny muted domain-sync">{m.lastSyncAt ? `Synced ${timeAgo(m.lastSyncAt)}` : 'Not synced yet'}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="tiny muted domain-no-mailboxes">No mailboxes connected for <strong>@{d.domain}</strong> yet.</p>
                  )}

                  {showDns && d.verificationStatus !== 'verified' && (
                    <div className="dns-box">
                      <div className="dns-head">
                        <strong>Verify ownership via DNS TXT record</strong>
                        <span className="tiny muted">Add either record in your DNS manager (e.g. Hostinger DNS Zone), then click Verify DNS.</span>
                      </div>
                      <div className="dns-grid tiny">
                        <div><span className="muted">Type</span><code>TXT</code></div>
                        <div>
                          <span className="muted">Host / Name</span>
                          <span className="dns-val"><code>{d.txtRecord.host}</code> <span className="muted">(or <code>{d.txtRecord.altHost}</code>)</span></span>
                        </div>
                        <div className="dns-value-row">
                          <span className="muted">Value</span>
                          <span className="dns-val">
                            <code>{d.txtRecord.value}</code>
                            <button type="button" className="icon-btn tiny-btn" title="Copy TXT value" aria-label="Copy TXT value" onClick={() => void copy(d.txtRecord.value, 'TXT value')}><Icon name="copy" size={14} /></button>
                          </span>
                        </div>
                      </div>
                      {d.verificationError && (
                        <div className="inline-alert error"><Icon name="alert" size={14} /> {d.verificationError}</div>
                      )}
                      {d.lastCheckedAt && (
                        <span className="tiny muted">Last checked {timeAgo(d.lastCheckedAt)}</span>
                      )}
                    </div>
                  )}

                  {d.verificationStatus === 'verified' && d.verifiedAt && (
                    <p className="tiny muted domain-verified-line"><Icon name="check" size={13} /> DNS ownership verified on {shortDate(d.verifiedAt)}.</p>
                  )}

                  <div className="account-actions">
                    <button className="btn btn-primary btn-sm" onClick={() => onAddMailbox(d.id)}>
                      <Icon name="plus" size={15} /> Add mailbox
                    </button>
                    {d.verificationStatus !== 'verified' && (
                      <>
                        <button className="btn btn-ghost btn-sm" disabled={isBusy} onClick={() => void verifyDns(d)}>
                          {isBusy ? <Spinner size={14} /> : <Icon name="shield" size={15} />} Verify DNS
                        </button>
                        <button className="btn btn-ghost btn-sm" onClick={() => toggleDns(d.id)}>
                          <Icon name="chevronDown" size={15} className={showDns ? 'rot180' : ''} /> {showDns ? 'Hide DNS record' : 'DNS record'}
                        </button>
                      </>
                    )}
                    <button className="btn btn-ghost btn-sm" disabled={isBusy} onClick={() => startEdit(d)}>
                      <Icon name="edit" size={15} /> Edit
                    </button>
                    <button className="btn btn-ghost btn-sm danger" disabled={isBusy} onClick={() => void removeDomain(d)}>
                      <Icon name="trash" size={15} /> Delete
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
