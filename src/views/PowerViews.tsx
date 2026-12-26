import React, { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { Avatar, EmptyState, Icon, Spinner } from '../ui';
import { formatSize, senderName, shortDate } from '../lib/format';

interface CommonProps {
  refreshTick: number;
  onOpenEmail: (messageId: number) => void;
  onChanged: () => void;
  toast: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

// ---------------------------------------------------------------------------
// Attachments Hub
// ---------------------------------------------------------------------------

export function AttachmentsView({ refreshTick, onOpenEmail, toast }: CommonProps) {
  const [items, setItems] = useState<any[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [type, setType] = useState<'all' | 'pdf' | 'image' | 'doc' | 'sheet'>('all');
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api<{ attachments: any[]; counts: Record<string, number> }>(
        `/api/attachments-hub?type=${type}&q=${encodeURIComponent(q)}`,
      );
      setItems(r.attachments || []);
      setCounts(r.counts || {});
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setLoading(false); }
  }, [type, q, toast]);

  useEffect(() => {
    const t = setTimeout(() => { void load(); }, q ? 240 : 0);
    return () => clearTimeout(t);
  }, [load, refreshTick, q]);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Attachments</h1>
          <p className="muted">Every file across all your connected mailboxes, searchable in one place.</p>
        </div>
      </div>
      <div className="hub-controls">
        <div className="hub-chips">
          {([
            ['all', `All (${counts.all || 0})`],
            ['pdf', `PDF (${counts.pdf || 0})`],
            ['image', `Images (${counts.image || 0})`],
            ['doc', `Docs (${counts.doc || 0})`],
            ['sheet', `Sheets (${counts.sheet || 0})`],
          ] as [typeof type, string][]).map(([id, label]) => (
            <button key={id} className={`hub-chip ${type === id ? 'active' : ''}`} onClick={() => setType(id)}>{label}</button>
          ))}
        </div>
        <input className="power-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search filename, sender, subject…" aria-label="Search attachments" />
      </div>
      {loading ? <div className="center-pad"><Spinner /></div> : items.length === 0 ? (
        <EmptyState icon="paperclip" title="No attachments found" text="Files from synced emails appear here automatically." />
      ) : (
        <div className="att-hub-grid">
          {items.map((a) => (
            <div className="att-hub-card" key={a.id}>
              <div className="att-hub-top">
                <span className={`att-kind-badge kind-${a.kind}`}>{a.kind.toUpperCase()}</span>
                <span className="tiny muted">{formatSize(a.size)}</span>
              </div>
              <strong className="att-hub-name" title={a.filename}>{a.filename}</strong>
              <span className="tiny muted att-hub-meta">{senderName(a.fromName, a.fromEmail)} · {shortDate(a.date)}</span>
              <span className="tiny muted att-hub-subj">{a.subject || '(no subject)'}</span>
              <div className="att-hub-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenEmail(a.messageId)}>Open mail</button>
                <a className="btn btn-outline btn-sm" href={`/api/attachments/${a.id}?download=1`} download={a.filename}>
                  <Icon name="download" size={14} /> Save
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Smart Sweep / Sender Cleanup (+ Auto-Clean Old OTPs)
// ---------------------------------------------------------------------------

export function SweepView({ refreshTick, onChanged, toast }: CommonProps) {
  const [senders, setSenders] = useState<any[]>([]);
  const [oldOtpCount, setOldOtpCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState('');

  const load = useCallback(async () => {
    try {
      const r = await api<{ senders: any[]; oldOtpCount: number }>('/api/sweep');
      setSenders(r.senders || []);
      setOldOtpCount(r.oldOtpCount || 0);
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);

  async function actSender(email: string, action: 'archive' | 'trash' | 'keep_latest') {
    const label = action === 'archive' ? 'archive all emails from' : action === 'trash' ? 'move all emails to Trash from' : 'archive all except the latest email from';
    if (!window.confirm(`Are you sure you want to ${label} ${email}?`)) return;
    setBusyKey(`${email}:${action}`);
    try {
      const r = await api<{ affected: number }>('/api/sweep/action', { body: { email, action } });
      toast(`Cleaned ${r.affected} email${r.affected === 1 ? '' : 's'} from ${email}`, 'success');
      await load(); onChanged();
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setBusyKey(''); }
  }

  async function cleanOtps() {
    setBusyKey('otp');
    try {
      const r = await api<{ cleaned: number }>('/api/sweep/auto-clean-otp', { body: { days: 7 } });
      toast(`Moved ${r.cleaned} old OTP email${r.cleaned === 1 ? '' : 's'} to Trash`, 'success');
      await load(); onChanged();
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setBusyKey(''); }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Cleanup &amp; Sweep</h1>
          <p className="muted">Declutter noisy senders in one click and keep your inbox light.</p>
        </div>
      </div>

      <div className="digest-card sweep-otp-card">
        <div className="sweep-otp-row">
          <div>
            <strong>Old Verification Codes (7+ days)</strong>
            <p className="tiny muted">{oldOtpCount > 0 ? `${oldOtpCount} expired OTP email${oldOtpCount === 1 ? '' : 's'} can be safely moved to Trash.` : 'Your inbox has no expired OTP emails.'}</p>
          </div>
          <button type="button" className="btn btn-primary btn-sm" disabled={oldOtpCount === 0 || busyKey === 'otp'} onClick={() => void cleanOtps()}>
            {busyKey === 'otp' ? <Spinner size={14} /> : <Icon name="trash" size={14} />} Clean {oldOtpCount > 0 ? `(${oldOtpCount})` : ''}
          </button>
        </div>
      </div>

      {loading ? <div className="center-pad"><Spinner /></div> : senders.length === 0 ? (
        <EmptyState icon="check" title="Your inbox is spotless" text="No bulk senders found to clean up." />
      ) : (
        <div className="sweep-list">
          {senders.map((s) => (
            <div className="item-card sweep-card" key={s.email}>
              <div className="item-main">
                <Avatar name={s.name} email={s.email} size={38} />
                <div className="item-body">
                  <div className="item-title-row">
                    <span className="item-title">{s.name || s.email}</span>
                    <span className="badge badge-blue">{s.count} email{s.count === 1 ? '' : 's'}</span>
                    {s.totalSize > 0 && <span className="tiny muted">{formatSize(s.totalSize)}</span>}
                  </div>
                  <div className="tiny muted">{s.email} · {s.unreadCount || 0} unread · latest {shortDate(s.lastDate)}</div>
                </div>
              </div>
              <div className="item-actions sweep-actions">
                <button type="button" className="btn btn-ghost btn-sm" disabled={!!busyKey || s.count < 2} onClick={() => void actSender(s.email, 'keep_latest')}>Keep latest 1</button>
                <button type="button" className="btn btn-outline btn-sm" disabled={!!busyKey} onClick={() => void actSender(s.email, 'archive')}>Archive all</button>
                <button type="button" className="btn btn-ghost btn-sm danger-text" disabled={!!busyKey} onClick={() => void actSender(s.email, 'trash')}>Trash all</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Invoices & Receipts Vault (+ CSV Export)
// ---------------------------------------------------------------------------

export function InvoicesView({ refreshTick, onOpenEmail, toast }: CommonProps) {
  const [invoices, setInvoices] = useState<any[]>([]);
  const [totals, setTotals] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const r = await api<{ invoices: any[]; totals: Record<string, number> }>('/api/invoices');
      setInvoices(r.invoices || []);
      setTotals(r.totals || {});
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Invoices &amp; Receipts</h1>
          <p className="muted">Billing emails, receipts, and extracted totals across all mailboxes.</p>
        </div>
        <a className="btn btn-outline btn-sm" href="/api/invoices/csv" download="apnagmail-invoices.csv">
          <Icon name="download" size={14} /> Export CSV
        </a>
      </div>

      {Object.keys(totals).length > 0 && (
        <div className="digest-card">
          <div className="digest-grid">
            <div className="digest-stat"><strong>{invoices.length}</strong><span>Billing emails</span></div>
            {Object.entries(totals).map(([cur, val]) => (
              <div className="digest-stat accent" key={cur}>
                <strong>{cur === 'INR' ? '₹' : cur === 'USD' ? '$' : cur === 'EUR' ? '€' : '£'}{val.toLocaleString()}</strong>
                <span>Detected total ({cur})</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {loading ? <div className="center-pad"><Spinner /></div> : invoices.length === 0 ? (
        <EmptyState icon="file" title="No invoices or receipts yet" text="Finance and billing emails will appear here automatically." />
      ) : (
        <div className="sweep-list">
          {invoices.map((inv) => (
            <button type="button" className="item-card inv-row" key={inv.id} onClick={() => onOpenEmail(inv.id)}>
              <div className="item-main">
                <Avatar name={inv.fromName} email={inv.fromEmail} size={36} />
                <div className="item-body">
                  <div className="item-title-row">
                    <span className="item-title">{inv.subject || '(no subject)'}</span>
                    {inv.invoiceNo && <span className="badge">#{inv.invoiceNo}</span>}
                  </div>
                  <div className="tiny muted">{senderName(inv.fromName, inv.fromEmail)} · {shortDate(inv.date)} · {inv.accountEmail}</div>
                </div>
              </div>
              {inv.amount ? (
                <strong className="inv-amount">
                  {inv.currency === 'INR' ? '₹' : inv.currency === 'USD' ? '$' : inv.currency === 'EUR' ? '€' : '£'}{inv.amount.toLocaleString()}
                </strong>
              ) : (
                <span className="tiny muted">View →</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
