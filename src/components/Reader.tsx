import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../api';
import { Avatar, Icon, Modal, Spinner } from '../ui';
import { copyText, cleanSnippet, escapeHtml, formatSize, fullDateTime, senderName } from '../lib/format';
import type { Address, Attachment, EmailSummary, FolderInfo, Label, Settings, ThreadMessage } from '../types';

interface ReaderProps {
  thread: { threadId: string; accountId: number; messages: ThreadMessage[] };
  settings: Settings;
  labels: Label[];
  folders: FolderInfo[];
  onClose: () => void;
  onAction: (messageIds: number[], action: string, value?: string) => Promise<void>;
  onReply: (msg: ThreadMessage, mode: 'reply' | 'reply_all' | 'forward', presetText?: string) => void;
  onReplaceMessage: (msg: ThreadMessage) => void;
  onCreateTask?: (msg: ThreadMessage) => Promise<void>;
  vipEmails?: string[];
  mutedEmails?: string[];
  onToggleVip?: (email: string, name: string, isVip: boolean) => Promise<void>;
  onToggleMute?: (email: string, isMuted: boolean) => Promise<void>;
  onScheduleFollowUp?: (msg: ThreadMessage, days: number) => Promise<void>;
  onToggleLabel: (messageIds: number[], labelId: number, add: boolean) => Promise<void>;
  onCreateLabel: (name: string) => Promise<Label | null>;
  toast: (msg: string) => void;
}

function addrLine(list: Address[]): string {
  return list.map((a) => (a.name ? `${a.name} <${a.email}>` : a.email)).join(', ');
}

function snoozePresets(): { label: string; iso: string }[] {
  const now = new Date();
  const later = new Date(now.getTime() + 3 * 3600_000);
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1); tomorrow.setHours(8, 0, 0, 0);
  const nextWeek = new Date(now); nextWeek.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7)); nextWeek.setHours(8, 0, 0, 0);
  return [
    { label: 'Later today (+3 hours)', iso: later.toISOString() },
    { label: `Tomorrow, 8:00 AM`, iso: tomorrow.toISOString() },
    { label: 'Next Monday, 8:00 AM', iso: nextWeek.toISOString() },
  ];
}

export function Reader({ thread, settings, labels, folders, onClose, onAction, onReply, onReplaceMessage, onCreateTask, vipEmails = [], mutedEmails = [], onToggleVip, onToggleMute, onScheduleFollowUp, onToggleLabel, onCreateLabel, toast }: ReaderProps) {
  const messages = thread.messages;
  const last = messages[messages.length - 1];
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set([last.id]));
  const [popover, setPopover] = useState<'snooze' | 'label' | 'move' | null>(null);
  const [customSnooze, setCustomSnooze] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [loadingBody, setLoadingBody] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [previewAtt, setPreviewAtt] = useState<Attachment | null>(null);
  const [previewText, setPreviewText] = useState<string>('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [shownRemoteIds, setShownRemoteIds] = useState<Set<number>>(new Set());
  const [summaries, setSummaries] = useState<Record<number, EmailSummary>>({});
  const [summaryOpen, setSummaryOpen] = useState<Set<number>>(new Set());
  const [summarizingId, setSummarizingId] = useState<number | null>(null);
  const [copiedSummaryId, setCopiedSummaryId] = useState<number | null>(null);
  const [followUpOpen, setFollowUpOpen] = useState(false);
  const [unsubBusy, setUnsubBusy] = useState(false);
  const [threadCatchUp, setThreadCatchUp] = useState<{ tldr: string; bullets: string[]; participants: string[]; messageCount: number } | null>(null);
  const [catchUpLoading, setCatchUpLoading] = useState(false);
  const [noteStatus, setNoteStatus] = useState<'none' | 'needs_reply' | 'waiting' | 'done'>('none');
  const [noteText, setNoteText] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteSaving, setNoteSaving] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [translatedText, setTranslatedText] = useState<Record<number, string>>({});
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setThreadCatchUp(null);
    setNoteOpen(false);
    setRuleOpen(false);
    setTranslatedText({});
    api<{ note: { status: any; note: string } }>(`/api/mail/note/${encodeURIComponent(thread.threadId)}`)
      .then((r) => { setNoteStatus(r.note?.status || 'none'); setNoteText(r.note?.note || ''); })
      .catch(() => {});
  }, [thread.threadId]);

  async function saveNote(statusVal = noteStatus, textVal = noteText) {
    setNoteSaving(true);
    try {
      await api(`/api/mail/note/${encodeURIComponent(thread.threadId)}`, { method: 'PUT', body: { status: statusVal, note: textVal } });
      setNoteStatus(statusVal); setNoteText(textVal);
      toast('Private note saved');
    } catch (e) { toast(errorMessage(e)); } finally { setNoteSaving(false); }
  }

  async function loadThreadCatchUp() {
    setCatchUpLoading(true);
    try {
      const r = await api<any>('/api/mail/thread-summary', { body: { threadId: thread.threadId } });
      setThreadCatchUp({ ...r.summary, participants: r.participants || [], messageCount: r.messageCount });
    } catch (e) { toast(errorMessage(e)); } finally { setCatchUpLoading(false); }
  }

  async function createRule(matchType: 'from' | 'domain', matchValue: string, actionType: 'archive' | 'important' | 'trash' | 'task') {
    setRuleOpen(false);
    try {
      await api('/api/rules', { body: { matchType, matchValue, actionType } });
      toast(`Auto-rule created: future mail from ${matchValue} → ${actionType}`);
    } catch (e) { toast(errorMessage(e)); }
  }

  async function translateMsg(m: ThreadMessage) {
    try {
      const r = await api<{ translated: string | null; fallbackUrl?: string; mode: string }>('/api/mail/translate', { body: { messageId: m.id, targetLang: 'English' } });
      if (r.translated) setTranslatedText((prev) => ({ ...prev, [m.id]: r.translated! }));
      else if (r.fallbackUrl) window.open(r.fallbackUrl, '_blank', 'noopener,noreferrer');
    } catch (e) { toast(errorMessage(e)); }
  }

  const isSenderVip = (email: string) => vipEmails.includes(email.toLowerCase());
  const isSenderMuted = (email: string) => mutedEmails.includes(email.toLowerCase());

  async function handleUnsubscribe(m: ThreadMessage) {
    setUnsubBusy(true);
    try {
      const r = await api<{ url: string | null }>('/api/mail/unsubscribe-info', { body: { messageId: m.id } });
      if (r.url) {
        window.open(r.url, '_blank', 'noopener,noreferrer');
        toast('Opened unsubscribe link in a new tab');
      } else {
        toast('No automatic unsubscribe link found. You can mute this sender instead.');
      }
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setUnsubBusy(false);
    }
  }

  useEffect(() => {
    const preloaded: Record<number, EmailSummary> = {};
    for (const m of thread.messages) {
      if (m.summary?.tldr) preloaded[m.id] = m.summary;
    }
    setSummaries(preloaded);
    setSummaryOpen(new Set());
    setSummarizingId(null);
  }, [thread.threadId]);

  const TONE_LABELS: Record<EmailSummary['tone'], string> = {
    action: 'Action needed',
    meeting: 'Meeting',
    otp: 'Security code',
    finance: 'Finance',
    update: 'Update',
    promo: 'Promotion',
    info: 'Summary',
  };

  async function requestSummary(m: ThreadMessage, force = false) {
    if (!force && summaries[m.id]) {
      setSummaryOpen((prev) => {
        const next = new Set(prev);
        if (next.has(m.id)) next.delete(m.id); else next.add(m.id);
        return next;
      });
      return;
    }
    setSummaryOpen((prev) => new Set(prev).add(m.id));
    setSummarizingId(m.id);
    try {
      const res = await api<{ summary: EmailSummary }>('/api/mail/summarize', {
        body: { messageId: m.id, force },
      });
      setSummaries((prev) => ({ ...prev, [m.id]: res.summary }));
      onReplaceMessage({ ...m, summary: res.summary });
    } catch (e) {
      toast(errorMessage(e));
      setSummaryOpen((prev) => { const n = new Set(prev); n.delete(m.id); return n; });
    } finally {
      setSummarizingId((cur) => (cur === m.id ? null : cur));
    }
  }

  async function copySummary(m: ThreadMessage) {
    const s = summaries[m.id];
    if (!s) return;
    const text = `Summary: ${s.tldr}\n${s.bullets.map((b) => `• ${b}`).join('\n')}`;
    if (await copyText(text)) {
      setCopiedSummaryId(m.id);
      toast('Summary copied');
      setTimeout(() => setCopiedSummaryId((c) => (c === m.id ? null : c)), 1800);
    }
  }

  /** Blocks external http(s) images in untrusted email HTML unless allowed globally or per message. */
  function prepareEmailHtml(rawHtml: string, msgId: number): { html: string; blockedCount: number } {
    if (!rawHtml) return { html: '', blockedCount: 0 };
    if (settings.loadRemoteImages === true || shownRemoteIds.has(msgId)) {
      return { html: rawHtml, blockedCount: 0 };
    }
    let blockedCount = 0;
    const html = rawHtml.replace(/<img\b([^>]*?)\bsrc\s*=\s*(["'])(https?:\/\/[^"']+)\2([^>]*)>/gi, (_m, before, _q, _url, after) => {
      blockedCount += 1;
      return `<img${before}data-blocked-img="1" alt="[External image blocked]"${after}>`;
    });
    return { html, blockedCount };
  }

  const isPreviewable = (a: Attachment) => /^(image\/(png|jpe?g|gif|webp|bmp|avif)|application\/pdf|text\/plain)$/i.test(a.content_type || '');

  async function openPreview(a: Attachment) {
    setPreviewAtt(a);
    setPreviewText('');
    if (/^text\/plain$/i.test(a.content_type || '')) {
      setPreviewLoading(true);
      try {
        const res = await fetch(`/api/attachments/${a.id}?preview=1`, { credentials: 'same-origin' });
        if (!res.ok) throw new Error('Could not load preview');
        const txt = await res.text();
        setPreviewText(txt.slice(0, 200_000));
      } catch {
        setPreviewText('Could not load text preview. Use Download instead.');
      } finally {
        setPreviewLoading(false);
      }
    }
  }

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [thread.threadId]);

  // Allow Escape key to close the open email reader (when no modal/compose is open).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (previewAtt) { setPreviewAtt(null); setPreviewText(''); return; }
      if (popover) { setPopover(null); return; }
      if (document.querySelector('.compose-overlay, .modal-overlay')) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, previewAtt, popover]);

  const ids = messages.map((m) => m.id);
  const accountId = thread.accountId;
  const moveFolders = useMemo(() => folders.filter((f) => f.accountId === accountId && !['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive'].includes(f.specialUse)), [folders, accountId]);
  const currentThreadId = messages[0]?.thread_id || '';
  void currentThreadId;

  async function loadBody(id: number) {
    if (loadingBody) return;
    setLoadingBody(id);
    try {
      const res = await api<{ message: ThreadMessage }>(`/api/mail/message/${id}`);
      onReplaceMessage({ ...res.message });
      setExpanded((prev) => new Set(prev).add(id));
    } catch (e) { toast(errorMessage(e)); } finally { setLoadingBody(null); }
  }

  async function run(fn: () => Promise<void>, closeAfter = false) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      if (closeAfter) onClose();
    } catch (e) { toast(errorMessage(e)); } finally { setBusy(false); }
  }

  function printThread() {
    const w = window.open('', '_blank', 'noopener,noreferrer,width=820,height=900');
    if (!w) { toast('Allow pop-ups in your browser to print emails.'); return; }
    try { w.opener = null; } catch { /* ignore */ }
    const subject = messages[messages.length - 1]?.subject || '(no subject)';
    const parts = messages.map((m) => `
      <article>
        <div style="font-size:13px;color:#444;margin-bottom:10px">
          <strong>${escapeHtml(m.from_name || m.from_email)}</strong> &lt;${escapeHtml(m.from_email)}&gt;<br>
          To: ${escapeHtml(addrLine(m.to))}${m.cc.length ? ` · Cc: ${escapeHtml(addrLine(m.cc))}` : ''}<br>
          ${escapeHtml(fullDateTime(m.date))} · ${escapeHtml(m.account_email)}
        </div>
        ${m.body_html ? prepareEmailHtml(m.body_html, m.id).html : `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(m.body_text || '')}</pre>`}
        ${m.attachments.length ? `<div style="margin-top:10px;font-size:12px;color:#555">Attachments: ${m.attachments.map((a) => `${escapeHtml(a.filename)} (${formatSize(a.size)})`).join(', ')}</div>` : ''}
      </article>`).join('');
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: https:; style-src 'unsafe-inline';"><title>${escapeHtml(subject)}</title><style>body{font-family:Arial,Helvetica,sans-serif;color:#111;margin:24px;line-height:1.5}article{border-bottom:1px solid #ddd;padding-bottom:20px;margin-bottom:24px}img{max-width:100%;height:auto}table{max-width:100%}a{color:#1f5eff}</style></head><body><h1 style="font-size:18px">${escapeHtml(subject)}</h1>${parts}</body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => { try { w.print(); } catch { /* ignore */ } }, 400);
  }

  async function copyOtp(m: ThreadMessage) {
    if (!m.otp_code) return;
    if (await copyText(m.otp_code)) {
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((c) => (c === m.id ? null : c)), 1800);
      if (!m.is_read) onAction([m.id], 'read').catch(() => {});
    } else toast('Could not copy the code.');
  }

  const lastMsg = messages[messages.length - 1];
  const allUnread = messages.every((m) => !m.is_read);

  return (
    <section className="reader" aria-label="Email conversation">
      <div className="reader-toolbar">
        <button className="icon-btn reader-back" onClick={onClose} title="Back to list (Esc)" aria-label="Back to inbox"><Icon name="chevronLeft" /></button>
        <button className="icon-btn" title="Archive" aria-label="Archive" disabled={busy} onClick={() => void run(() => onAction(ids, 'archive'), true)}><Icon name="archive" /></button>
        <button className="icon-btn" title="Delete" aria-label="Delete" disabled={busy} onClick={() => void run(() => onAction(ids, 'trash'), true)}><Icon name="trash" /></button>
        <button className="icon-btn" title="Report spam" aria-label="Report spam" disabled={busy} onClick={() => void run(() => onAction(ids, 'spam'), true)}><Icon name="alert" /></button>
        <button className="icon-btn" title="Mark as unread" aria-label="Mark as unread" disabled={busy} onClick={() => void run(() => onAction(ids, 'unread'), true)}><Icon name="envelope" /></button>
        <span className="toolbar-sep" />
        <div className="pop-anchor">
          <button className="icon-btn" title="Snooze" aria-label="Snooze" onClick={() => setPopover(popover === 'snooze' ? null : 'snooze')}><Icon name="clock" /></button>
          {popover === 'snooze' && (
            <div className="popover">
              <strong> Snooze until</strong>
              {snoozePresets().map((p) => (
                <button key={p.label} className="pop-item" disabled={busy} onClick={() => void run(() => onAction(ids, 'snooze', p.iso), true)}>{p.label}</button>
              ))}
              <div className="pop-row">
                <input type="datetime-local" value={customSnooze} onChange={(e) => setCustomSnooze(e.target.value)} />
                <button
                  className="btn btn-primary btn-sm"
                  disabled={!customSnooze || busy}
                  onClick={() => { const d = new Date(customSnooze); if (isNaN(d.getTime())) return; void run(() => onAction(ids, 'snooze', d.toISOString()), true); }}
                >Snooze</button>
              </div>
            </div>
          )}
        </div>
        <div className="pop-anchor">
          <button className="icon-btn" title="Labels" aria-label="Labels" onClick={() => setPopover(popover === 'label' ? null : 'label')}><Icon name="tag" /></button>
          {popover === 'label' && (
            <div className="popover">
              <strong>Labels</strong>
              {labels.length === 0 && <div className="tiny muted pad-s">No labels yet. Create one below.</div>}
              {labels.map((l) => (
                <button
                  key={l.id} className="pop-item" disabled={busy}
                  onClick={() => void run(async () => {
                    const hasAll = messages.every((m) => m.labels.includes(l.id));
                    await onToggleLabel(ids, l.id, !hasAll);
                  })}
                >
                  <span className="label-dot" style={{ background: l.color }} /> {l.name}
                </button>
              ))}
              <div className="pop-row">
                <input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="New label" maxLength={60} />
                <button
                  className="btn btn-primary btn-sm" disabled={!newLabel.trim() || busy}
                  onClick={() => void run(async () => {
                    const created = await onCreateLabel(newLabel.trim());
                    if (created) { await onToggleLabel(ids, created.id, true); setNewLabel(''); }
                  })}
                >Add</button>
              </div>
            </div>
          )}
        </div>
        <div className="pop-anchor">
          <button className="icon-btn" title="Move to folder" aria-label="Move to folder" onClick={() => setPopover(popover === 'move' ? null : 'move')}><Icon name="folder" /></button>
          {popover === 'move' && (
            <div className="popover">
              <strong>Move to folder</strong>
              {moveFolders.length === 0 && <div className="tiny muted pad-s">No other folders on this account.</div>}
              {moveFolders.map((f) => (
                <button key={f.path} className="pop-item" disabled={busy} onClick={() => void run(() => onAction(ids, 'move', f.path), true)}><Icon name="folder" size={15} /> {f.path}</button>
              ))}
            </div>
          )}
        </div>
        <button className="icon-btn" title="Print" aria-label="Print" onClick={printThread}><Icon name="print" /></button>
        <span className="toolbar-grow" />
        <button className="icon-btn reader-close" onClick={onClose} title="Close email (Esc)" aria-label="Close email"><Icon name="close" size={19} /></button>
      </div>
      <div className="reader-scroll" ref={bodyRef}>
        <div className="reader-head">
          <h1 className="reader-subject">
            {lastMsg?.subject || '(no subject)'}
            {labels.filter((l) => messages.some((m) => m.labels.includes(l.id))).map((l) => (
              <span className="label-chip" key={l.id} style={{ borderColor: l.color, color: l.color }}><span className="label-dot" style={{ background: l.color }} />{l.name}</span>
            ))}
          </h1>
          <div className="reader-submeta tiny muted">{messages.length} message{messages.length === 1 ? '' : 's'} · {lastMsg?.account_email}</div>
          <div className="reader-smart-bar">
            <button
              type="button"
              className={`summary-btn ${lastMsg && summaryOpen.has(lastMsg.id) ? 'active' : ''}`}
              onClick={() => { if (lastMsg) { setExpanded((p) => new Set(p).add(lastMsg.id)); void requestSummary(lastMsg); } }}
            >
              <Icon name="sparkles" size={14} />
              <span>Summarize email</span>
            </button>
            {onCreateTask && lastMsg && (
              <button type="button" className="smart-action-pill" onClick={() => void onCreateTask(lastMsg)}>
                <Icon name="task" size={14} />
                <span>Add to Tasks</span>
              </button>
            )}
            {onScheduleFollowUp && lastMsg && (
              <div className="pop-anchor">
                <button type="button" className="smart-action-pill" onClick={() => setFollowUpOpen((v) => !v)}>
                  <Icon name="clock" size={14} />
                  <span>Follow up</span>
                </button>
                {followUpOpen && (
                  <>
                    <div className="pop-backdrop" onClick={() => setFollowUpOpen(false)} />
                    <div className="popover">
                      <strong>Remind if no reply in</strong>
                      <button className="pop-item" onClick={() => { setFollowUpOpen(false); void onScheduleFollowUp(lastMsg, 2); }}>2 days</button>
                      <button className="pop-item" onClick={() => { setFollowUpOpen(false); void onScheduleFollowUp(lastMsg, 3); }}>3 days</button>
                      <button className="pop-item" onClick={() => { setFollowUpOpen(false); void onScheduleFollowUp(lastMsg, 7); }}>1 week</button>
                    </div>
                  </>
                )}
              </div>
            )}
            {onToggleVip && lastMsg && (
              <button
                type="button"
                className={`smart-action-pill ${isSenderVip(lastMsg.from_email) ? 'vip-on' : ''}`}
                onClick={() => void onToggleVip(lastMsg.from_email, lastMsg.from_name, isSenderVip(lastMsg.from_email))}
              >
                <Icon name="crown" size={14} />
                <span>{isSenderVip(lastMsg.from_email) ? 'VIP' : 'Mark VIP'}</span>
              </button>
            )}
            {onToggleMute && lastMsg && (
              <button
                type="button"
                className={`smart-action-pill ${isSenderMuted(lastMsg.from_email) ? 'muted-on' : ''}`}
                onClick={() => void onToggleMute(lastMsg.from_email, isSenderMuted(lastMsg.from_email))}
              >
                <Icon name="mute" size={14} />
                <span>{isSenderMuted(lastMsg.from_email) ? 'Muted' : 'Mute'}</span>
              </button>
            )}
            {messages.length >= 2 && (
              <button type="button" className="smart-action-pill" disabled={catchUpLoading} onClick={() => void loadThreadCatchUp()}>
                <Icon name="sparkles" size={13} />
                <span>{catchUpLoading ? 'Summarizing thread…' : `Catch up (${messages.length})`}</span>
              </button>
            )}
            <button type="button" className={`smart-action-pill ${noteStatus !== 'none' || noteText ? 'vip-on' : ''}`} onClick={() => setNoteOpen((v) => !v)}>
              <Icon name="edit" size={13} />
              <span>{noteStatus === 'needs_reply' ? 'Needs reply' : noteStatus === 'waiting' ? 'Waiting' : noteStatus === 'done' ? 'Done' : 'Note'}</span>
            </button>
            {lastMsg && (
              <div className="pop-anchor">
                <button type="button" className="smart-action-pill" onClick={() => setRuleOpen((v) => !v)}>
                  <Icon name="filter" size={13} />
                  <span>Rule</span>
                </button>
                {ruleOpen && (
                  <>
                    <div className="pop-backdrop" onClick={() => setRuleOpen(false)} />
                    <div className="popover">
                      <strong>Auto-rule for {lastMsg.from_email.split('@')[0]}</strong>
                      <button className="pop-item" onClick={() => void createRule('from', lastMsg.from_email, 'archive')}>Always archive</button>
                      <button className="pop-item" onClick={() => void createRule('from', lastMsg.from_email, 'important')}>Always mark important</button>
                      <button className="pop-item" onClick={() => void createRule('from', lastMsg.from_email, 'task')}>Always add to Tasks</button>
                      <button className="pop-item danger" onClick={() => void createRule('from', lastMsg.from_email, 'trash')}>Always trash</button>
                    </div>
                  </>
                )}
              </div>
            )}
            {lastMsg && !!lastMsg.list_unsubscribe && (
              <button type="button" className="smart-action-pill" disabled={unsubBusy} onClick={() => void handleUnsubscribe(lastMsg)}>
                <Icon name="external" size={13} />
                <span>{unsubBusy ? 'Checking…' : 'Unsubscribe'}</span>
              </button>
            )}
          </div>
          {noteOpen && (
            <div className="private-note-card">
              <div className="note-status-row">
                <span className="tiny muted">Private status (never sent):</span>
                {([['none', 'None'], ['needs_reply', 'Needs reply'], ['waiting', 'Waiting'], ['done', 'Done']] as const).map(([val, lbl]) => (
                  <button key={val} type="button" className={`peek-chip ${noteStatus === val ? 'active' : ''}`} onClick={() => { setNoteStatus(val); void saveNote(val, noteText); }}>{lbl}</button>
                ))}
              </div>
              <div className="note-edit-row">
                <input value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="Add a private note for this conversation…" maxLength={1000} />
                <button type="button" className="btn btn-primary btn-sm" disabled={noteSaving} onClick={() => void saveNote(noteStatus, noteText)}>Save</button>
              </div>
            </div>
          )}
          {threadCatchUp && (
            <div className="summary-card thread-catchup-card">
              <div className="summary-card-head">
                <strong><Icon name="sparkles" size={14} /> Thread Catch-Up ({threadCatchUp.messageCount} messages)</strong>
                <button type="button" className="icon-btn tiny-btn" onClick={() => setThreadCatchUp(null)} aria-label="Hide catch-up"><Icon name="close" size={14} /></button>
              </div>
              <p className="summary-tldr">{threadCatchUp.tldr}</p>
              <ul className="summary-bullets">{threadCatchUp.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>
            </div>
          )}
        </div>
        {messages.map((m, idx) => {
          const isLast = idx === messages.length - 1;
          const isOpen = expanded.has(m.id);
          const fromMe = m.from_email.toLowerCase() === (m.account_email || '').toLowerCase();
          return (
            <article className={`message-card ${isOpen ? 'open' : 'collapsed'}`} key={m.id}>
              <div className="msg-head" onClick={() => setExpanded((prev) => { const n = new Set(prev); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })}>
                <Avatar name={m.from_name} email={m.from_email} size={36} color={fromMe ? '#0e9f6e' : undefined} />
                <div className="msg-head-text">
                  <div className="msg-from">
                    <strong>{fromMe ? 'You' : senderName(m.from_name, m.from_email)}</strong>
                    {!fromMe && <span className="muted tiny">&lt;{m.from_email}&gt;</span>}
                    {!m.is_read && <span className="badge badge-blue">Unread</span>}
                  </div>
                  <div className="tiny muted msg-to">
                    to {m.to.map((t) => t.name || t.email).join(', ') || '(no recipient)'}
                    {m.cc.length > 0 && <span> · cc {m.cc.map((t) => t.name || t.email).join(', ')}</span>}
                    {!isOpen && cleanSnippet(m.snippet) && <span className="msg-preview"> — {cleanSnippet(m.snippet)}</span>}
                  </div>
                </div>
                <div className="msg-head-right">
                  <span className="tiny muted msg-date">{fullDateTime(m.date)}</span>
                  <button
                    type="button"
                    className={`summary-btn ${summaryOpen.has(m.id) ? 'active' : ''}`}
                    title="Summarize this email into short bullet points"
                    aria-label="Summarize email"
                    onClick={(e) => { e.stopPropagation(); if (!isOpen) setExpanded((prev) => new Set(prev).add(m.id)); void requestSummary(m); }}
                  >
                    <Icon name="sparkles" size={14} />
                    <span>{summaryOpen.has(m.id) ? 'Summary' : 'Summarize'}</span>
                  </button>
                  <button type="button" className="icon-btn" title={m.is_starred ? 'Remove star' : 'Star'} aria-label="Toggle star" onClick={(e) => { e.stopPropagation(); void onAction([m.id], m.is_starred ? 'unstar' : 'star').catch((err) => toast(errorMessage(err))); }}>
                    <Icon name={m.is_starred ? 'starFilled' : 'star'} size={18} className={m.is_starred ? 'star-on' : ''} />
                  </button>
                  <button type="button" className="icon-btn" title={m.is_important ? 'Not important' : 'Mark important'} aria-label="Toggle important" onClick={(e) => { e.stopPropagation(); void onAction([m.id], m.is_important ? 'unimportant' : 'important').catch((err) => toast(errorMessage(err))); }}>
                    <Icon name="tag" size={17} className={m.is_important ? 'important-on' : ''} />
                  </button>
                </div>
              </div>
              {isOpen && (
                <div className="msg-content">
                  {(m.trustWarning || (m.trackersBlocked ?? 0) > 0) && (
                    <div className="msg-shield-row">
                      {(m.trackersBlocked ?? 0) > 0 ? (
                        <span className="shield-pill ok"><Icon name="shield" size={12} /> {m.trackersBlocked} tracker{m.trackersBlocked === 1 ? '' : 's'} blocked</span>
                      ) : null}
                      {m.trustWarning && (
                        <span className="shield-pill warn"><Icon name="alert" size={12} /> {m.trustWarning}</span>
                      )}
                      <button type="button" className="shield-pill link" onClick={() => void translateMsg(m)}>Translate</button>
                    </div>
                  )}
                  {translatedText[m.id] && (
                    <div className="summary-card">
                      <div className="summary-card-head"><strong>Translated</strong><button type="button" className="icon-btn tiny-btn" onClick={() => setTranslatedText((p) => { const n = { ...p }; delete n[m.id]; return n; })}><Icon name="close" size={14} /></button></div>
                      <p className="summary-tldr" style={{ whiteSpace: 'pre-wrap' }}>{translatedText[m.id]}</p>
                    </div>
                  )}
                  {summaryOpen.has(m.id) && (
                    <div className="summary-card" role="region" aria-label="Email summary">
                      <div className="summary-card-head">
                        <div className="summary-title-row">
                          <span className="summary-spark"><Icon name="sparkles" size={14} /></span>
                          <strong>{summaries[m.id] ? TONE_LABELS[summaries[m.id].tone] : 'Summarizing email…'}</strong>
                          {summaries[m.id] && (
                            <>
                              <span className="summary-meta-pill">{summaries[m.id].source === 'ai' ? 'AI' : 'Smart'}</span>
                              <span className="tiny muted">{summaries[m.id].readingTime}</span>
                            </>
                          )}
                        </div>
                        <div className="summary-actions">
                          {summaries[m.id] && (
                            <>
                              <button type="button" className="icon-btn tiny-btn" title="Copy summary" aria-label="Copy summary" onClick={() => void copySummary(m)}>
                                <Icon name={copiedSummaryId === m.id ? 'check' : 'copy'} size={14} />
                              </button>
                              <button type="button" className="icon-btn tiny-btn" title="Regenerate summary" aria-label="Regenerate summary" disabled={summarizingId === m.id} onClick={() => void requestSummary(m, true)}>
                                <Icon name="refresh" size={14} />
                              </button>
                            </>
                          )}
                          <button type="button" className="icon-btn tiny-btn" title="Hide summary" aria-label="Hide summary" onClick={() => setSummaryOpen((prev) => { const n = new Set(prev); n.delete(m.id); return n; })}>
                            <Icon name="close" size={14} />
                          </button>
                        </div>
                      </div>
                      {summarizingId === m.id ? (
                        <div className="summary-skel">
                          <span className="skel skel-line w85" />
                          <span className="skel skel-line w60" />
                          <span className="skel skel-line w75" />
                        </div>
                      ) : summaries[m.id] ? (
                        <>
                          <p className="summary-tldr">{summaries[m.id].tldr}</p>
                          <ul className="summary-bullets">
                            {summaries[m.id].bullets.map((b, bi) => <li key={bi}>{b}</li>)}
                          </ul>
                        </>
                      ) : null}
                    </div>
                  )}
                  {m.otp_code && settings.otpPreviews && (
                    <div className="otp-banner">
                      <Icon name="key" size={16} />
                      <span>Verification code: <code>{m.otp_code}</code></span>
                      <button type="button" className={`btn btn-primary btn-sm ${copiedId === m.id ? 'copied' : ''}`} onClick={() => void copyOtp(m)}>
                        <Icon name={copiedId === m.id ? 'check' : 'copy'} size={14} /> {copiedId === m.id ? 'Copied' : 'Copy OTP'}
                      </button>
                    </div>
                  )}
                  {m.body_loaded ? (
                    m.body_html ? (() => {
                      const prepared = prepareEmailHtml(m.body_html, m.id);
                      return (
                        <>
                          {prepared.blockedCount > 0 && (
                            <div className="inline-alert remote-img-banner">
                              <Icon name="shield" size={15} />
                              <span>{prepared.blockedCount} external image{prepared.blockedCount === 1 ? '' : 's'} blocked to protect your privacy.</span>
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShownRemoteIds((prev) => new Set(prev).add(m.id))}>
                                Show images
                              </button>
                            </div>
                          )}
                          <div className="mail-body-wrap">
                            <div className="mail-body" dangerouslySetInnerHTML={{ __html: prepared.html }} />
                          </div>
                        </>
                      );
                    })() : <pre className="mail-body-text">{m.body_text || '(empty message)'}</pre>
                  ) : (
                    <div className="body-loading">
                      {loadingBody === m.id ? <Spinner /> : <button type="button" className="btn btn-ghost btn-sm" onClick={(e) => { e.stopPropagation(); void loadBody(m.id); }}>Load this message</button>}
                    </div>
                  )}
                  {m.attachments.filter((a) => !a.is_inline).length > 0 && (
                    <div className="msg-attachments">
                      {m.attachments.filter((a) => !a.is_inline).map((a) => (
                        <div key={a.id} className="attach-card attach-card-wrap">
                          <Icon name="paperclip" size={16} />
                          <span className="attach-name">{a.filename}</span>
                          <span className="tiny muted">{formatSize(a.size)}</span>
                          {isPreviewable(a) && (
                            <button type="button" className="icon-btn tiny-btn" title="Preview attachment" aria-label={`Preview ${a.filename}`} onClick={() => void openPreview(a)}>
                              <Icon name="external" size={14} />
                            </button>
                          )}
                          <a className="icon-btn tiny-btn" href={`/api/attachments/${a.id}?download=1`} download={a.filename} title="Download attachment" aria-label={`Download ${a.filename}`}>
                            <Icon name="download" size={14} />
                          </a>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
        <div className="quick-reply-row" role="group" aria-label="Quick replies">
          {['Received, thanks!', "I'll check and get back to you.", 'Looks good, approved!'].map((phrase) => (
            <button key={phrase} type="button" className="quick-reply-chip" onClick={() => lastMsg && onReply(lastMsg, 'reply', phrase)}>
              <Icon name="reply" size={12} /> {phrase}
            </button>
          ))}
        </div>
        <div className="reply-bar">
          <button type="button" className="btn btn-outline" onClick={() => lastMsg && onReply(lastMsg, 'reply')}><Icon name="reply" size={17} /> Reply</button>
          <button type="button" className="btn btn-outline" onClick={() => lastMsg && onReply(lastMsg, 'reply_all')}><Icon name="replyAll" size={17} /> Reply all</button>
          <button type="button" className="btn btn-outline" onClick={() => lastMsg && onReply(lastMsg, 'forward')}><Icon name="forward" size={17} /> Forward</button>
        </div>
      </div>

      {previewAtt && (
        <Modal
          title={previewAtt.filename}
          wide
          onClose={() => { setPreviewAtt(null); setPreviewText(''); }}
          footer={
            <a className="btn btn-primary btn-sm" href={`/api/attachments/${previewAtt.id}?download=1`} download={previewAtt.filename}>
              <Icon name="download" size={15} /> Download ({formatSize(previewAtt.size)})
            </a>
          }
        >
          <div className="attachment-preview-body">
            {/^image\//i.test(previewAtt.content_type || '') ? (
              <img src={`/api/attachments/${previewAtt.id}?preview=1`} alt={previewAtt.filename} className="preview-img" />
            ) : /^application\/pdf$/i.test(previewAtt.content_type || '') ? (
              <iframe src={`/api/attachments/${previewAtt.id}?preview=1`} title={previewAtt.filename} className="preview-pdf" />
            ) : previewLoading ? (
              <div className="center-pad"><Spinner size={22} /></div>
            ) : (
              <pre className="preview-text">{previewText}</pre>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
