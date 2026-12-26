import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../api';
import { Icon, Spinner, type IconName } from '../ui';
import { fileToBase64, formatSize, isValidEmail } from '../lib/format';
import type { Account, Address } from '../types';

export interface ComposeAttachment {
  filename: string;
  contentType: string;
  content: string; // base64
  contentId?: string;
}

export interface ComposeInitial {
  id?: number;
  accountId?: number;
  mode: 'new' | 'reply' | 'reply_all' | 'forward';
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyHtml: string;
  attachments: ComposeAttachment[];
  inReplyTo?: string;
  references?: string[];
  messageId?: number | null;
}

interface Props {
  initial: ComposeInitial;
  accounts: Account[];
  contacts: { email: string; name: string }[];
  undoSeconds: number;
  onClose: () => void;
  onSent: (result: any, wasScheduled: boolean) => void;
  onToast: (msg: string) => void;
}

function AddrInput({ label, value, onChange, placeholder, autoFocus, inputRef }: {
  label: string;
  value: Address[];
  onChange: (v: Address[]) => void;
  placeholder?: string;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}) {
  const [text, setText] = useState('');
  const [bad, setBad] = useState('');

  const commit = (raw: string) => {
    const parts = raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) { setText(''); return; }
    const next = [...value];
    let invalid = '';
    for (const p of parts) {
      const m = p.match(/^(.*)<([^>]+)>$/);
      const email = (m ? m[2] : p).trim().toLowerCase();
      const name = m ? m[1].trim().replace(/^"|"$/g, '') : '';
      if (isValidEmail(email)) {
        if (!next.some((a) => a.email === email)) next.push({ name, email });
      } else invalid = p;
    }
    if (next.length !== value.length) onChange(next);
    setBad(invalid ? `Not a valid email address: ${invalid}` : '');
    setText(invalid ? invalid : '');
  };

  return (
    <>
      <div className="addr-row">
        <span className="addr-label">{label}</span>
        <div className="addr-box">
          {value.map((a) => (
            <span className="chip" key={a.email} title={a.email}>
              {a.name || a.email}
              <button type="button" onClick={() => onChange(value.filter((x) => x.email !== a.email))} aria-label={`Remove ${a.email}`}><Icon name="close" size={11} /></button>
            </span>
          ))}
          <input
            ref={inputRef}
            value={text}
            autoFocus={autoFocus}
            list="apna-contacts"
            onChange={(e) => {
              const v = e.target.value;
              // A pasted list with commas or semicolons is split into chips right away.
              if (/[,;]/.test(v)) commit(v); else { setText(v); setBad(''); }
            }}
            onKeyDown={(e) => {
              if ((e.key === 'Enter' || e.key === 'Tab') && text.trim()) { e.preventDefault(); commit(text); }
              else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
            }}
            onBlur={() => { if (text.trim()) commit(text); }}
            placeholder={value.length ? '' : placeholder}
            inputMode="email"
          />
        </div>
      </div>
      {bad && <div className="addr-error">{bad}</div>}
    </>
  );
}

const TOOLS: { cmd: string; icon: IconName; title: string }[] = [
  { cmd: 'bold', icon: 'bold', title: 'Bold' },
  { cmd: 'italic', icon: 'italic', title: 'Italic' },
  { cmd: 'underline', icon: 'underline', title: 'Underline' },
  { cmd: 'insertUnorderedList', icon: 'listUl', title: 'Bullet list' },
  { cmd: 'insertOrderedList', icon: 'listOl', title: 'Numbered list' },
];

export function Compose({ initial, accounts, contacts, undoSeconds, onClose, onSent, onToast }: Props) {
  const [accountId, setAccountId] = useState<number>(initial.accountId || accounts[0]?.id || 0);
  const [to, setTo] = useState<Address[]>(initial.to);
  const [cc, setCc] = useState<Address[]>(initial.cc);
  const [bcc, setBcc] = useState<Address[]>(initial.bcc);
  const [showCc, setShowCc] = useState(initial.cc.length > 0 || initial.bcc.length > 0);
  const [subject, setSubject] = useState(initial.subject);
  const [attachments, setAttachments] = useState<ComposeAttachment[]>(initial.attachments);
  const [draftId, setDraftId] = useState<number | null>(initial.id || null);
  const [minimized, setMinimized] = useState(false);
  const [attachWarning, setAttachWarning] = useState(false);
  const [polishOpen, setPolishOpen] = useState(false);
  const [polishing, setPolishing] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [templates, setTemplates] = useState<{ id: number; title: string; subject: string; bodyHtml: string }[]>([]);
  const [tplTitle, setTplTitle] = useState('');
  const [tplLoading, setTplLoading] = useState(false);

  const loadTemplates = useCallback(async () => {
    setTplLoading(true);
    try {
      const r = await api<{ templates: { id: number; title: string; subject: string; bodyHtml: string }[] }>('/api/templates');
      setTemplates(r.templates || []);
    } catch { /* ignore */ } finally {
      setTplLoading(false);
    }
  }, []);

  const insertTemplate = (tpl: { subject: string; bodyHtml: string }) => {
    if (!subject.trim() && tpl.subject) setSubject(tpl.subject);
    if (editorRef.current) {
      editorRef.current.innerHTML = `${tpl.bodyHtml}${editorRef.current.innerHTML}`;
      markDirty();
      setBodyVersion((v) => v + 1);
    }
    setShowTemplates(false);
    onToast('Template inserted');
  };

  const saveAsTemplate = async () => {
    const title = tplTitle.trim();
    if (!title) return;
    try {
      await api('/api/templates', { body: { title, subject, bodyHtml: editorRef.current?.innerHTML || '' } });
      setTplTitle('');
      await loadTemplates();
      onToast('Template saved');
    } catch (e) { onToast(errorMessage(e)); }
  };

  const deleteTemplate = async (id: number) => {
    try {
      await api(`/api/templates/${id}`, { method: 'DELETE' });
      setTemplates((prev) => prev.filter((t) => t.id !== id));
    } catch (e) { onToast(errorMessage(e)); }
  };
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string>('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [pendingSendAt, setPendingSendAt] = useState<number | null>(null);
  const [countdown, setCountdown] = useState(0);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const [bodyVersion, setBodyVersion] = useState(0);
  const [showContacts, setShowContacts] = useState(false);
  const [readingFiles, setReadingFiles] = useState(0);

  const editorRef = useRef<HTMLDivElement>(null);
  const toInputRef = useRef<HTMLInputElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const sigRef = useRef<string>('');
  const sendingRef = useRef(false);
  const pendingRef = useRef<number | null>(null);
  const closedRef = useRef(false);
  const modeRef = useRef(initial.mode);

  const account = useMemo(() => accounts.find((a) => a.id === accountId) || accounts[0], [accounts, accountId]);
  const currentSig = account?.signatureHtml || '';

  useEffect(() => {
    if (editorRef.current) editorRef.current.innerHTML = initial.bodyHtml || '<p><br></p>';
    sigRef.current = currentSig;
    if (initial.mode === 'new' || attachments.length === 0) setTimeout(() => toInputRef.current?.focus(), 30);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { sendingRef.current = sending; }, [sending]);
  useEffect(() => { pendingRef.current = pendingSendAt; }, [pendingSendAt]);

  const markDirty = useCallback(() => {
    dirtyRef.current = true;
    setSavedAt('');
  }, []);

  const getBody = () => editorRef.current?.innerHTML || '';

  const hasContent = () =>
    to.length > 0 || cc.length > 0 || bcc.length > 0 || !!subject.trim() || attachments.length > 0 || !!(editorRef.current?.innerText || '').trim();

  const saveNow = useCallback(async () => {
    if (savingRef.current || closedRef.current || !accountId) return;
    if (!hasContent()) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const res = await api('/api/drafts', {
        body: {
          id: draftId || undefined, accountId, mode: modeRef.current, messageId: initial.messageId ?? null,
          to, cc, bcc, subject, bodyHtml: getBody(),
          attachments: attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
          inReplyTo: initial.inReplyTo, references: initial.references,
        },
      });
      if (res.draft) {
        setDraftId(res.draft.id);
        dirtyRef.current = false;
        setSavedAt(new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
      }
    } catch {
      /* autosave is best-effort; the error is surfaced on manual send */
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, to, cc, bcc, subject, attachments, draftId, initial.messageId, initial.inReplyTo, initial.references]);

  // Draft autosave (debounced).
  useEffect(() => {
    if (!dirtyRef.current || sending || pendingSendAt) return;
    const t = setTimeout(() => { if (dirtyRef.current && !sendingRef.current && !pendingRef.current) void saveNow(); }, 1500);
    return () => clearTimeout(t);
  }, [to, cc, bcc, subject, bodyVersion, attachments, accountId, sending, pendingSendAt, saveNow]);

  // Undo-send countdown.
  useEffect(() => {
    if (!pendingSendAt) return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((pendingSendAt - Date.now()) / 1000));
      setCountdown(left);
      if (left <= 0) {
        setPendingSendAt(null);
        void doSend(undefined);
      }
    };
    tick();
    const t = setInterval(tick, 250);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingSendAt]);

  function onAccountChange(id: number) {
    const next = accounts.find((a) => a.id === id);
    if (!next) return;
    const cur = getBody();
    const isPristine = !cur.trim() || cur === sigRef.current || cur === '<p><br></p>';
    setAccountId(id);
    if (modeRef.current === 'new' && isPristine && editorRef.current) {
      editorRef.current.innerHTML = next.signatureHtml || '<p><br></p>';
      sigRef.current = next.signatureHtml || '';
    }
  }

  async function doSend(scheduledAtIso?: string) {
    if (sendingRef.current) return;
    setError('');
    if (toInputRef.current?.value.trim()) { /* unblurred text is committed by blur handler before click */ }
    if (!accountId) { setError('Choose a sending account.'); return; }
    if (!to.length && !cc.length && !bcc.length) { setError('Add at least one recipient in To, Cc or Bcc.'); return; }
    const total = attachments.reduce((s, a) => s + Math.floor((a.content.length * 3) / 4), 0);
    if (total > 25 * 1024 * 1024) { setError('Attachments are too large. The total limit is 25 MB.'); return; }
    sendingRef.current = true;
    setSending(true);
    setScheduleOpen(false);
    try {
      const res = await api('/api/compose', {
        body: {
          accountId, to, cc, bcc, subject, html: getBody(),
          attachments: attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content, contentId: a.contentId })),
          inReplyTo: initial.inReplyTo, references: initial.references, draftId: draftId || undefined, scheduledAt: scheduledAtIso,
        },
      });
      closedRef.current = true;
      dirtyRef.current = false;
      onSent(res, !!scheduledAtIso);
    } catch (err) {
      sendingRef.current = false;
      setSending(false);
      setError(errorMessage(err));
    }
  }

  function handleSendClick(bypassAttachWarn = false) {
    setError('');
    if (scheduleOpen && scheduleAt) return; // the schedule popover has its own button
    // Pre-Send Safety Guard: gently catch missing attachment before sending!
    const textBlob = `${subject} ${editorRef.current?.innerText || ''}`.toLowerCase();
    const mentionsFile = /\b(attached|attachment|find attached|see attached|enclosed|attaching)\b/.test(textBlob);
    if (!bypassAttachWarn && mentionsFile && attachments.length === 0) {
      setAttachWarning(true);
      return;
    }
    setAttachWarning(false);
    if (undoSeconds > 0) {
      setPendingSendAt(Date.now() + undoSeconds * 1000);
      setCountdown(undoSeconds);
    } else {
      void doSend(undefined);
    }
  }

  async function polishDraft(tone: 'formal' | 'concise' | 'friendly') {
    const raw = (editorRef.current?.innerText || '').trim();
    if (!raw) { onToast('Write your message first.'); return; }
    setPolishing(true);
    setPolishOpen(false);
    try {
      const r = await api<{ polished: string; source: string }>('/api/compose/polish', { body: { text: raw, tone } });
      if (editorRef.current && r.polished) {
        editorRef.current.innerHTML = r.polished.split(/\n+/).map((l) => `<p>${l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`).join('');
        markDirty();
        setBodyVersion((v) => v + 1);
        onToast(`Polished (${tone} · ${r.source === 'ai' ? 'AI' : 'Smart'})`);
      }
    } catch (e) { onToast(errorMessage(e)); } finally { setPolishing(false); }
  }

  function applyBlock(tag: string) {
    editorRef.current?.focus();
    try { document.execCommand('formatBlock', false, tag); } catch { /* ignore */ }
    markDirty(); setBodyVersion((v) => v + 1);
  }

  function applyFontSize(size: string) {
    editorRef.current?.focus();
    try { document.execCommand('fontSize', false, size); } catch { /* ignore */ }
    markDirty(); setBodyVersion((v) => v + 1);
  }

  function onEditorKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 'b') { e.preventDefault(); exec('bold'); }
    else if (k === 'i') { e.preventDefault(); exec('italic'); }
    else if (k === 'u') { e.preventDefault(); exec('underline'); }
    else if (k === 'k') { e.preventDefault(); e.stopPropagation(); addLink(); }
    else if (k === 'enter') { e.preventDefault(); handleSendClick(); }
    else if (e.shiftKey && (k === '7' || e.key === '&')) { e.preventDefault(); exec('insertOrderedList'); }
    else if (e.shiftKey && (k === '8' || e.key === '*')) { e.preventDefault(); exec('insertUnorderedList'); }
  }

  const externalDomainWarn = useMemo(() => {
    if (initial.mode !== 'reply_all' || !account?.email) return '';
    const ownDom = account.email.split('@')[1]?.toLowerCase();
    const others = [...to, ...cc].filter((a) => ownDom && !a.email.toLowerCase().endsWith(`@${ownDom}`));
    return others.length > 0 ? `${others.length} external recipient${others.length === 1 ? '' : 's'} included` : '';
  }, [initial.mode, account, to, cc]);

  async function handleClose() {
    if (sendingRef.current) return;
    if (pendingRef.current) { setPendingSendAt(null); setCountdown(0); return; }
    closedRef.current = true;
    try {
      if (hasContent()) { await saveNow(); onToast('Draft saved'); }
      else if (draftId) await api(`/api/drafts/${draftId}`, { method: 'DELETE' });
    } catch { /* ignore */ }
    onClose();
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key !== 'Escape') return; if (sendingRef.current || pendingRef.current) return; void handleClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to, cc, bcc, subject, attachments, draftId, accountId]);

  async function onPickFiles(files: FileList | null, inline: boolean) {
    if (!files) return;
    const list = Array.from(files).slice(0, 20);
    setReadingFiles((n) => n + list.length);
    for (const f of list) {
      if (f.size > 20 * 1024 * 1024) {
        setError(`${f.name} is larger than 20 MB and was not added.`);
        setReadingFiles((n) => Math.max(0, n - 1));
        continue;
      }
      try {
        const content = await fileToBase64(f);
        if (inline) {
          if (!/^image\//i.test(f.type)) { setError('Only image files can be inserted inline.'); continue; }
          const contentId = `inline-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@apna`;
          setAttachments((prev) => [...prev, { filename: f.name, contentType: f.type, content, contentId }]);
          editorRef.current?.focus();
          document.execCommand('insertHTML', false, `<img src="cid:${contentId}" alt="${f.name.replace(/"/g, '')}" style="max-width:100%;height:auto">`);
          markDirty();
          setBodyVersion((v) => v + 1);
        } else {
          setAttachments((prev) => [...prev, { filename: f.name, contentType: f.type || 'application/octet-stream', content }]);
          markDirty();
        }
      } catch {
        setError(`Could not read ${f.name}.`);
      } finally {
        setReadingFiles((n) => Math.max(0, n - 1));
      }
    }
    if (attachInputRef.current) attachInputRef.current.value = '';
    if (imageInputRef.current) imageInputRef.current.value = '';
  }

  function exec(cmd: string, value?: string) {
    editorRef.current?.focus();
    try { document.execCommand(cmd, false, value); } catch { /* ignore */ }
    markDirty();
    setBodyVersion((v) => v + 1);
  }

  function addLink() {
    const url = window.prompt('Link URL (https://…)', 'https://');
    if (!url) return;
    if (!/^(https?:\/\/|mailto:)/i.test(url)) { setError('Links must start with http://, https:// or mailto:.'); return; }
    const sel = window.getSelection();
    if (sel && sel.toString().length) exec('createLink', url);
    else exec('insertHTML', `<a href="${url.replace(/"/g, '&quot;')}">${url.replace(/</g, '&lt;')}</a>`);
  }

  const title = modeRef.current === 'reply' || modeRef.current === 'reply_all' ? 'Reply' : modeRef.current === 'forward' ? 'Forward' : initial.id ? 'Edit draft' : 'New message';
  const sendLabel = sending ? 'Sending…' : pendingSendAt ? `Sending in ${countdown}s…` : initial.mode === 'forward' ? 'Forward' : 'Send';

  const contactSuggestions = useMemo(() => {
    const q = '';
    return contacts.filter((c) => c.email).slice(0, 200);
  }, [contacts]);

  if (minimized) {
    return (
      <div className="compose-dock" role="region" aria-label="Minimized draft">
        <button type="button" className="compose-dock-open" onClick={() => setMinimized(false)}>
          <span className="acct-dot" style={{ background: account?.color || '#1a73e8' }} />
          <strong>{subject.trim() || title}</strong>
          <span className="tiny muted">{to.length ? `To ${to[0].name || to[0].email}` : 'Draft'}</span>
        </button>
        <button type="button" className="icon-btn tiny-btn" onClick={() => setMinimized(false)} aria-label="Expand draft"><Icon name="chevronDown" size={16} className="rot180" /></button>
        <button type="button" className="icon-btn tiny-btn" onClick={() => void handleClose()} aria-label="Save and close"><Icon name="close" size={16} /></button>
      </div>
    );
  }

  return (
    <div className="compose-overlay" role="dialog" aria-label={title}>
      <datalist id="apna-contacts">
        {contactSuggestions.map((c) => <option key={c.email} value={c.email}>{c.name || c.email}</option>)}
      </datalist>
      <div className="compose-panel">
        <div className="compose-head">
          <span className="compose-title">{title}</span>
          <div className="compose-head-actions">
            <button type="button" className="icon-btn" onClick={() => setMinimized(true)} title="Minimize draft" aria-label="Minimize draft"><span className="minimize-bar" /></button>
            <button type="button" className="icon-btn" onClick={() => void handleClose()} aria-label="Save and close"><Icon name="close" /></button>
          </div>
        </div>
        <div className="compose-fields">
          <div className="addr-row from-row">
            <span className="addr-label">From</span>
            <span className="acct-dot" style={{ background: account?.color || '#1f5eff' }} />
            {initial.mode !== 'new' && accounts.length === 1 ? (
              <span className="from-static">{account?.displayName || ''} &lt;{account?.email}&gt;</span>
            ) : (
              <select className="from-select" value={accountId} onChange={(e) => onAccountChange(Number(e.target.value))} aria-label="Sending account">
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.displayName ? `${a.displayName} — ` : ''}{a.email}</option>)}
              </select>
            )}
            {!showCc && <button type="button" className="link-btn" onClick={() => setShowCc(true)}>Cc / Bcc</button>}
          </div>
          <AddrInput label="To" value={to} onChange={(v) => { setTo(v); markDirty(); }} placeholder="Recipients" autoFocus={false} inputRef={toInputRef} />
          {showCc && (
            <>
              <AddrInput label="Cc" value={cc} onChange={(v) => { setCc(v); markDirty(); }} placeholder="Carbon copy" />
              <AddrInput label="Bcc" value={bcc} onChange={(v) => { setBcc(v); markDirty(); }} placeholder="Blind carbon copy" />
            </>
          )}
          <div className="addr-row subject-row">
            <span className="addr-label">Subject</span>
            <input className="subject-input" value={subject} onChange={(e) => { setSubject(e.target.value); markDirty(); }} placeholder="Subject" maxLength={500} />
          </div>
        </div>
        <div className="editor-toolbar">
          <select className="fmt-select" aria-label="Text style" defaultValue="P" onChange={(e) => { applyBlock(e.target.value); }}>
            <option value="P">Normal</option>
            <option value="H1">Heading 1</option>
            <option value="H2">Heading 2</option>
            <option value="H3">Heading 3</option>
            <option value="BLOCKQUOTE">Quote</option>
          </select>
          <select className="fmt-select" aria-label="Text size" defaultValue="3" onChange={(e) => { applyFontSize(e.target.value); }}>
            <option value="2">Small</option>
            <option value="3">Normal</option>
            <option value="4">Large</option>
            <option value="6">Huge</option>
          </select>
          <span className="toolbar-sep" />
          {TOOLS.map((t) => (
            <button type="button" key={t.cmd} className="icon-btn" title={`${t.title}`} aria-label={t.title} onMouseDown={(e) => e.preventDefault()} onClick={() => exec(t.cmd)}><Icon name={t.icon} size={17} /></button>
          ))}
          <button type="button" className="icon-btn fmt-strike" title="Strikethrough" aria-label="Strikethrough" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('strikeThrough')}>S</button>
          <label className="color-pick-btn" title="Text color" aria-label="Text color" onMouseDown={(e) => e.stopPropagation()}>
            <span>A</span>
            <input type="color" defaultValue="#1a73e8" onChange={(e) => exec('foreColor', e.target.value)} />
          </label>
          <button type="button" className="icon-btn" title="Clear formatting" aria-label="Clear formatting" onMouseDown={(e) => e.preventDefault()} onClick={() => exec('removeFormat')}><Icon name="close" size={14} /></button>
          <span className="toolbar-sep" />
          <button type="button" className="icon-btn" title="Insert link (Ctrl+K)" aria-label="Insert link" onMouseDown={(e) => e.preventDefault()} onClick={addLink}><Icon name="link" size={17} /></button>
          <button type="button" className="icon-btn" title="Insert image inline" aria-label="Insert image inline" onMouseDown={(e) => e.preventDefault()} onClick={() => imageInputRef.current?.click()}><Icon name="image" size={17} /></button>
          <button type="button" className="icon-btn" title="Attach files" aria-label="Attach files" onMouseDown={(e) => e.preventDefault()} onClick={() => attachInputRef.current?.click()}><Icon name="paperclip" size={17} /></button>
          <span className="toolbar-grow" />
          <div className="pop-anchor">
            <button type="button" className={`icon-btn ${polishOpen ? 'active' : ''}`} title="Polish tone & grammar" aria-label="Polish tone" disabled={polishing} onMouseDown={(e) => e.preventDefault()} onClick={() => setPolishOpen((v) => !v)}>
              {polishing ? <Spinner size={14} /> : <Icon name="sparkles" size={17} />}
            </button>
            {polishOpen && (
              <>
                <div className="pop-backdrop" onClick={() => setPolishOpen(false)} />
                <div className="popover polish-pop">
                  <strong>Polish draft</strong>
                  <button type="button" className="pop-item" onClick={() => void polishDraft('formal')}>Professional &amp; formal</button>
                  <button type="button" className="pop-item" onClick={() => void polishDraft('concise')}>Short &amp; concise</button>
                  <button type="button" className="pop-item" onClick={() => void polishDraft('friendly')}>Warm &amp; friendly</button>
                </div>
              </>
            )}
          </div>
          <button type="button" className={`icon-btn ${showTemplates ? 'active' : ''}`} title="Saved templates & snippets" aria-label="Templates" onMouseDown={(e) => e.preventDefault()} onClick={() => { const next = !showTemplates; setShowTemplates(next); if (next) void loadTemplates(); }}><Icon name="file" size={17} /></button>
          <button type="button" className="icon-btn" title="Contacts" aria-label="Contacts" onMouseDown={(e) => e.preventDefault()} onClick={() => setShowContacts((v) => !v)}><Icon name="users" size={17} /></button>
        </div>
        {showTemplates && (
          <div className="compose-templates">
            <div className="tpl-save-row">
              <input value={tplTitle} onChange={(e) => setTplTitle(e.target.value)} placeholder="Save current draft as template…" maxLength={80} />
              <button type="button" className="btn btn-primary btn-sm" disabled={!tplTitle.trim()} onClick={() => void saveAsTemplate()}>Save</button>
            </div>
            {tplLoading ? <div className="tiny muted"><Spinner size={13} /> Loading templates…</div> : templates.length === 0 ? (
              <div className="tiny muted">No templates saved yet. Save reusable replies, proposals, or bank details here.</div>
            ) : (
              <div className="tpl-list">
                {templates.map((tpl) => (
                  <div key={tpl.id} className="tpl-item">
                    <button type="button" className="tpl-insert" onClick={() => insertTemplate(tpl)}>
                      <strong>{tpl.title}</strong>
                      {tpl.subject && <span className="tiny muted">{tpl.subject}</span>}
                    </button>
                    <button type="button" className="icon-btn tiny-btn" title="Delete template" aria-label={`Delete ${tpl.title}`} onClick={() => void deleteTemplate(tpl.id)}><Icon name="trash" size={14} /></button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {showContacts && (
          <div className="compose-contacts">
            {contacts.length === 0 && <span className="muted">No contacts yet. Contacts are added automatically from your emails.</span>}
            {contacts.slice(0, 40).map((c) => (
              <button type="button" key={c.email} className="chip chip-btn" title={c.email} onClick={() => { if (!to.some((a) => a.email === c.email)) { setTo([...to, c]); markDirty(); } }}>
                {c.name || c.email}
              </button>
            ))}
          </div>
        )}
        <div
          ref={editorRef}
          className="compose-editor"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Message body"
          onKeyDown={onEditorKeyDown}
          onInput={() => { markDirty(); setBodyVersion((v) => v + 1); }}
          onPaste={(e) => {
            // Paste as plain text to keep the message clean and safe.
            const text = e.clipboardData.getData('text/plain');
            if (text) { e.preventDefault(); document.execCommand('insertText', false, text); }
          }}
        />
        {(attachments.length > 0 || readingFiles > 0) && (
          <div className="compose-attachments">
            {attachments.map((a, i) => (
              <span className="attach-chip" key={`${a.filename}-${i}`}>
                <Icon name={a.contentId ? 'image' : 'paperclip'} size={14} />
                <span className="attach-name">{a.filename}</span>
                <span className="muted">{formatSize(Math.floor((a.content.length * 3) / 4))}</span>
                <button type="button" onClick={() => { setAttachments(attachments.filter((_, idx) => idx !== i)); markDirty(); }} aria-label={`Remove ${a.filename}`}><Icon name="close" size={12} /></button>
              </span>
            ))}
            {readingFiles > 0 && (
              <span className="attach-chip muted"><Spinner size={12} /> Attaching {readingFiles} file{readingFiles === 1 ? '' : 's'}…</span>
            )}
          </div>
        )}
        {externalDomainWarn && (
          <div className="compose-safety-bar warn"><Icon name="alert" size={14} /> <span>Reply All · {externalDomainWarn}</span></div>
        )}
        {attachWarning && (
          <div className="compose-safety-bar">
            <Icon name="paperclip" size={15} />
            <span>You mentioned an attachment, but no file is attached.</span>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => { setAttachWarning(false); attachInputRef.current?.click(); }}>Attach file</button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => handleSendClick(true)}>Send anyway</button>
          </div>
        )}
        {error && <div className="compose-error" role="alert"><Icon name="alert" size={16} /> <div>{error}</div></div>}
        <div className="compose-foot">
          <div className="compose-send-group">
            <button type="button" className="btn btn-primary" style={account?.color ? { boxShadow: `0 0 0 2px ${account.color}55` } : undefined} onClick={() => handleSendClick(false)} disabled={sending || !!pendingSendAt} title={`Sending from ${account?.email || ''} (Ctrl+Enter)`}>
              {sending ? <Spinner size={15} /> : <Icon name="send" size={16} />} {sendLabel}
            </button>
            <button type="button" className="btn btn-primary btn-caret" aria-label="Schedule send" title="Schedule send" onClick={() => setScheduleOpen((v) => !v)} disabled={sending || !!pendingSendAt}>
              <Icon name="chevronDown" size={15} />
            </button>
            {scheduleOpen && (
              <div className="schedule-pop">
                <strong>Schedule send</strong>
                <p className="muted tiny">The email is stored on the server and sent at this time, even if the app is closed.</p>
                <input type="datetime-local" value={scheduleAt} min={new Date(Date.now() + 60_000).toISOString().slice(0, 16)} onChange={(e) => setScheduleAt(e.target.value)} />
                <div className="schedule-actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setScheduleOpen(false)}>Cancel</button>
                  <button
                    type="button" className="btn btn-primary btn-sm"
                    disabled={!scheduleAt || sending}
                    onClick={() => {
                      const d = new Date(scheduleAt);
                      if (isNaN(d.getTime()) || d.getTime() < Date.now() + 20_000) { setError('Pick a time at least a minute in the future.'); return; }
                      void doSend(d.toISOString());
                    }}
                  >
                    <Icon name="schedule" size={15} /> Schedule
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="compose-foot-right">
            <span className="save-state tiny muted">{saving ? 'Saving…' : savedAt ? `Draft saved ${savedAt}` : draftId ? 'Draft' : ''}</span>
            <button type="button" className="icon-btn" title="Attach files" aria-label="Attach files" onClick={() => attachInputRef.current?.click()}><Icon name="paperclip" /></button>
            <button type="button" className="icon-btn" title="Save and close" aria-label="Save and close" onClick={() => void handleClose()} disabled={sending}><Icon name="trash" /></button>
          </div>
        </div>
        <input ref={attachInputRef} type="file" multiple hidden onChange={(e) => void onPickFiles(e.target.files, false)} />
        <input ref={imageInputRef} type="file" accept="image/*" hidden onChange={(e) => void onPickFiles(e.target.files, true)} />
      </div>
      {pendingSendAt && (
        <div className="undo-snackbar" role="status">
          <span><Spinner size={14} /> Sending in {countdown}s…</span>
          <button type="button" className="undo-btn" onClick={() => { setPendingSendAt(null); setCountdown(0); setError(''); }}>Undo</button>
        </div>
      )}
    </div>
  );
}
