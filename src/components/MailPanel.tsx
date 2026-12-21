import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Avatar, EmptyState, Icon, Spinner } from '../ui';
import { cleanSnippet, formatRecipients, listDate, senderName } from '../lib/format';
import type { Account, FolderInfo, Label, MailItem, SearchState, ViewState } from '../types';

interface Props {
  view: ViewState;
  accountFilter: number | 'all';
  search: SearchState;
  messages: MailItem[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  selected: Set<number>;
  setSelected: (s: Set<number>) => void;
  viewMode: 'list' | 'grid';
  setViewMode: (v: 'list' | 'grid') => void;
  otpPreviews: boolean;
  labels: Label[];
  folders: FolderInfo[];
  accounts: Account[];
  activeThreadId: string | null;
  filtersOpen: boolean;
  onSearchChange: (patch: Partial<SearchState>) => void;
  onAccountFilterChange?: (id: number | 'all') => void;
  onCloseFilters: () => void;
  onOpen: (item: MailItem) => void;
  onAction: (ids: number[], action: string, value?: string) => void;
  onToggleLabel: (ids: number[], labelId: number, add: boolean) => void;
  onCreateLabel: (name: string) => Promise<void>;
  onLoadMore: () => void;
  onFetchOlder?: (accountId: number, folderPath: string) => Promise<void>;
  onRefresh: () => void;
  onCopyOtp: (item: MailItem) => void;
  onAddAccount: () => void;
  onToast: (msg: string) => void;
}

const VIEW_TITLES: Record<string, string> = {
  inbox: 'Inbox', starred: 'Starred', snoozed: 'Snoozed', important: 'Important', sent: 'Sent', all: 'All Mail', spam: 'Spam', trash: 'Trash', search: 'Search results',
};

function snoozePresets() {
  const now = new Date();
  const later = new Date(now.getTime() + 3 * 3600_000);
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1); tomorrow.setHours(8, 0, 0, 0);
  const monday = new Date(now); monday.setDate(now.getDate() + ((8 - now.getDay()) % 7 || 7)); monday.setHours(8, 0, 0, 0);
  return [
    { label: 'Later today (+3 hours)', iso: later.toISOString() },
    { label: 'Tomorrow, 8:00 AM', iso: tomorrow.toISOString() },
    { label: 'Next Monday, 8:00 AM', iso: monday.toISOString() },
  ];
}

export function MailPanel(props: Props) {
  const { view, search, messages, total, selected, setSelected, viewMode, labels, folders, accounts, loading, loadingMore, hasMore, activeThreadId, filtersOpen, otpPreviews } = props;
  const [popover, setPopover] = useState<'snooze' | 'label' | 'move' | 'more' | null>(null);
  const [customSnooze, setCustomSnooze] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [fetchingOlder, setFetchingOlder] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [swipeState, setSwipeState] = useState<{ id: number; dx: number } | null>(null);
  const [actionSheet, setActionSheet] = useState<MailItem | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ item: MailItem; x: number; y: number } | null>(null);
  const [holdingId, setHoldingId] = useState<number | null>(null);
  const touchStartRef = useRef<{ id: number; x: number; y: number; moved: boolean; longPressed: boolean; timer: ReturnType<typeof setTimeout> | null } | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ctxMenu && !actionSheet && !popover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCtxMenu(null);
        setActionSheet(null);
        setPopover(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ctxMenu, actionSheet, popover]);

  const openContextMenu = (e: React.MouseEvent, item: MailItem) => {
    if (window.matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      setActionSheet(item);
      return;
    }
    e.preventDefault();
    const x = Math.min(window.innerWidth - 230, Math.max(10, e.clientX));
    const y = Math.min(window.innerHeight - 310, Math.max(10, e.clientY));
    setCtxMenu({ item, x, y });
  };

  const onRowTouchStart = (e: React.TouchEvent, item: MailItem) => {
    const t = e.touches[0];
    if (!t) return;
    if (touchStartRef.current?.timer) clearTimeout(touchStartRef.current.timer);
    setHoldingId(item.id);
    const rec = { id: item.id, x: t.clientX, y: t.clientY, moved: false, longPressed: false, timer: null as ReturnType<typeof setTimeout> | null };
    rec.timer = setTimeout(() => {
      if (!rec.moved) {
        rec.longPressed = true;
        setHoldingId(null);
        try { navigator.vibrate?.(18); } catch { /* ignore */ }
        setActionSheet(item);
      }
    }, 450);
    touchStartRef.current = rec;
  };
  const onRowTouchMove = (e: React.TouchEvent) => {
    const rec = touchStartRef.current;
    const t = e.touches[0];
    if (!rec || !t) return;
    const dx = t.clientX - rec.x;
    const dy = t.clientY - rec.y;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      rec.moved = true;
      setHoldingId(null);
      if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    }
    // Only engage horizontal swipe when gesture is clearly horizontal (preserves silky vertical scrolling).
    if (Math.abs(dx) > 18 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      const clamped = Math.max(-130, Math.min(130, dx));
      setSwipeState({ id: rec.id, dx: clamped });
    }
  };
  const onRowTouchEnd = (item: MailItem) => {
    const rec = touchStartRef.current;
    if (rec?.timer) clearTimeout(rec.timer);
    setHoldingId(null);
    const dx = swipeState?.id === item.id ? swipeState.dx : 0;
    setSwipeState(null);
    if (dx > 78) {
      try { navigator.vibrate?.(14); } catch { /* ignore */ }
      props.onAction([item.id], 'archive');
      props.onToast('Archived');
    } else if (dx < -78) {
      try { navigator.vibrate?.(14); } catch { /* ignore */ }
      props.onAction([item.id], 'trash');
      props.onToast('Moved to Trash');
    }
    setTimeout(() => { if (touchStartRef.current === rec) touchStartRef.current = null; }, 50);
  };

  const title = view.title || VIEW_TITLES[view.name] || (view.name === 'category' ? `Category: ${view.param}` : view.name === 'label' ? 'Label' : view.name === 'folder' ? (view.param || 'Folder') : 'Mail');
  const ids = messages.map((m) => m.id);
  const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
  const someSelected = ids.some((id) => selected.has(id));
  const selection = selected.size > 0 ? Array.from(selected) : [];
  const actionIds = selection.length ? selection : ids;
  const selectedItems = messages.filter((m) => selected.has(m.id));
  const moveFolders = useMemo(() => {
    const accts = new Set((selectedItems.length ? selectedItems : messages).map((m) => m.account_id));
    return folders.filter((f) => accts.has(f.accountId) && !['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive'].includes(f.specialUse));
  }, [folders, selectedItems, messages]);
  const olderTarget = useMemo(() => {
    if (!props.onFetchOlder) return null;
    if (view.name === 'sent' || view.name === 'inbox' || view.name === 'spam' || view.name === 'trash' || view.name === 'folder') {
      const targetFolders = folders.filter((f) => {
        if (props.accountFilter !== 'all' && f.accountId !== props.accountFilter) return false;
        if (view.name === 'folder') return f.path === view.param;
        return f.specialUse === view.name;
      });
      const candidate = targetFolders.find((f) => f.total > total && f.total > messages.length);
      if (candidate) return { accountId: candidate.accountId, folderPath: candidate.path, remaining: candidate.total - Math.max(total, messages.length) };
    }
    return null;
  }, [folders, props.accountFilter, props.onFetchOlder, view.name, view.param, total, messages.length]);
  const hasFilters = !!(search.from || search.to || search.subject || search.keyword || search.dateFrom || search.dateTo || search.hasAttachment || search.unread || search.important || search.starred || search.labelId || search.category);

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected && !allSelected;
  }, [someSelected, allSelected]);

  useEffect(() => { setPopover(null); setCursor(0); }, [view.name, view.param, props.accountFilter, search.q, search.from, search.to, search.subject, search.keyword, search.dateFrom, search.dateTo, search.hasAttachment, search.unread, search.important, search.labelId, search.category]);

  // Infinite scroll: load the next page when the bottom sentinel becomes visible.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const io = new IntersectionObserver((entries) => { if (entries[0].isIntersecting && !loading && !loadingMore) props.onLoadMore(); }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, loading, loadingMore, props.onLoadMore]);

  // Keyboard navigation for the list.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('.compose-overlay, .modal-overlay')) return;
      if (popover) { if (e.key === 'Escape') setPopover(null); return; }
      if (!messages.length) return;
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setCursor((c) => Math.min(messages.length - 1, c + 1)); }
      else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
      else if (e.key === 'Enter') { e.preventDefault(); const item = messages[Math.min(cursor, messages.length - 1)]; if (item) props.onOpen(item); }
      else if (e.key === 'x') { e.preventDefault(); const item = messages[cursor]; if (item) { const n = new Set(selected); if (n.has(item.id)) n.delete(item.id); else n.add(item.id); setSelected(n); } }
      else if (e.key === 's') { e.preventDefault(); const item = messages[cursor]; if (item) props.onAction([item.id], item.is_starred ? 'unstar' : 'star'); }
      else if (e.key === 'e') { e.preventDefault(); const list = selected.size ? Array.from(selected) : (messages[cursor] ? [messages[cursor].id] : []); if (list.length) props.onAction(list, 'archive'); }
      else if (e.key === '#') { e.preventDefault(); const list = selected.size ? Array.from(selected) : (messages[cursor] ? [messages[cursor].id] : []); if (list.length) props.onAction(list, 'trash'); }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [messages, cursor, selected, popover, props]);

  function toggleSelect(id: number) {
    const n = new Set(selected);
    if (n.has(id)) n.delete(id); else n.add(id);
    setSelected(n);
  }
  function toggleAll() {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(ids));
  }
  function afterAction() { setPopover(null); setSelected(new Set()); }

  const snooze = (iso: string) => { props.onAction(actionIds, 'snooze', iso); afterAction(); };
  const moveTo = (path: string) => { props.onAction(actionIds, 'move', path); afterAction(); };

  return (
    <section className="mail-panel">
      <div className="list-head">
        <h1>{title}</h1>
        {view.name === 'category' && <span className="badge">Smart category</span>}
        {props.accountFilter !== 'all' && <span className="badge">{accounts.find((a) => a.id === props.accountFilter)?.email}</span>}
        <span className="muted list-count">{total > 0 ? `${messages.length} of ${total}` : ''}</span>
        <select
          className="sort-select"
          aria-label="Sort emails"
          value={search.sort || 'newest'}
          onChange={(e) => props.onSearchChange({ sort: e.target.value as any })}
        >
          <option value="newest">Newest</option>
          <option value="oldest">Oldest</option>
          <option value="unread">Unread first</option>
          <option value="sender">Sender A–Z</option>
          <option value="largest">Largest</option>
        </select>
      </div>

      {filtersOpen && (
        <div className="filters-panel">
          <div className="filters-grid">
            <label>From<input value={search.from} onChange={(e) => props.onSearchChange({ from: e.target.value })} placeholder="name@domain.com" /></label>
            <label>To<input value={search.to} onChange={(e) => props.onSearchChange({ to: e.target.value })} placeholder="recipient" /></label>
            <label>Subject<input value={search.subject} onChange={(e) => props.onSearchChange({ subject: e.target.value })} placeholder="Words in subject" /></label>
            <label>Keywords<input value={search.keyword} onChange={(e) => props.onSearchChange({ keyword: e.target.value })} placeholder="Words in message" /></label>
            <label>Date from<input type="date" value={search.dateFrom} onChange={(e) => props.onSearchChange({ dateFrom: e.target.value })} /></label>
            <label>Date to<input type="date" value={search.dateTo} onChange={(e) => props.onSearchChange({ dateTo: e.target.value })} /></label>
            <label>Status
              <select value={search.unread} onChange={(e) => props.onSearchChange({ unread: e.target.value as any })}>
                <option value="">Any</option><option value="1">Unread</option><option value="0">Read</option>
              </select>
            </label>
            <label>Label
              <select value={search.labelId} onChange={(e) => props.onSearchChange({ labelId: e.target.value })}>
                <option value="">Any label</option>
                {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
            </label>
            <label>Category
              <select value={search.category} onChange={(e) => props.onSearchChange({ category: e.target.value })}>
                <option value="">Any category</option>
                {['primary', 'work', 'finance', 'updates', 'promotions', 'social', 'otp'].map((c) => <option key={c} value={c}>{c[0].toUpperCase() + c.slice(1)}</option>)}
              </select>
            </label>
            <label>Account
              <select
                value={props.accountFilter}
                onChange={(e) => {
                  const v = e.target.value;
                  props.onAccountFilterChange?.(v === 'all' ? 'all' : Number(v));
                }}
              >
                <option value="all">All accounts</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}
              </select>
            </label>
          </div>
          <div className="filters-checks">
            <label className="checkbox-line"><input type="checkbox" checked={search.hasAttachment} onChange={(e) => props.onSearchChange({ hasAttachment: e.target.checked })} /> Has attachment</label>
            <label className="checkbox-line"><input type="checkbox" checked={search.important} onChange={(e) => props.onSearchChange({ important: e.target.checked })} /> Important only</label>
            <label className="checkbox-line"><input type="checkbox" checked={search.starred} onChange={(e) => props.onSearchChange({ starred: e.target.checked })} /> Starred only</label>
            <button type="button" className="link-btn" onClick={() => props.onSearchChange({ from: '', to: '', subject: '', keyword: '', dateFrom: '', dateTo: '', hasAttachment: false, unread: '', important: false, starred: false, labelId: '', category: '' })}>Clear filters</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={props.onCloseFilters}>Close</button>
          </div>
        </div>
      )}

      <div className="mail-toolbar">
        <label className="checkbox-line select-all" title="Select all">
          <input ref={selectAllRef} type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all messages" />
        </label>
        {selection.length > 0 && (
          <>
            <span className="selected-count">{selection.length} selected</span>
            {['spam', 'trash'].includes(view.name) && (
              <button className="icon-btn" title="Move to Inbox" aria-label="Move to Inbox" onClick={() => { props.onAction(selection, 'inbox'); afterAction(); }}><Icon name="inbox" /></button>
            )}
            <button className="icon-btn" title="Archive (e)" aria-label="Archive" onClick={() => { props.onAction(selection, 'archive'); afterAction(); }}><Icon name="archive" /></button>
            <button className="icon-btn" title="Delete (#)" aria-label="Delete" onClick={() => { props.onAction(selection, 'trash'); afterAction(); }}><Icon name="trash" /></button>
            <button className="icon-btn" title="Mark as unread" aria-label="Mark as unread" onClick={() => { props.onAction(selection, 'unread'); afterAction(); }}><Icon name="envelope" /></button>
            <button className="icon-btn" title="Mark as read" aria-label="Mark as read" onClick={() => { props.onAction(selection, 'read'); afterAction(); }}><Icon name="envelopeOpen" /></button>
          </>
        )}
        {selection.length === 0 && (
          <>
            {['spam', 'trash'].includes(view.name) && (
              <button className="icon-btn" title="Move all to Inbox" aria-label="Move all to Inbox" onClick={() => props.onAction(ids, 'inbox')}><Icon name="inbox" /></button>
            )}
            <button className="icon-btn" title="Archive (e)" aria-label="Archive" disabled={!messages.length} onClick={() => props.onAction(actionIds, 'archive')}><Icon name="archive" /></button>
            <button className="icon-btn" title="Delete (#)" aria-label="Delete" disabled={!messages.length} onClick={() => props.onAction(actionIds, 'trash')}><Icon name="trash" /></button>
            <button className="icon-btn" title="Mark as read" aria-label="Mark all as read" disabled={!messages.length} onClick={() => props.onAction(ids, 'read')}><Icon name="envelopeOpen" /></button>
            <button className="icon-btn" title="Mark as unread" aria-label="Mark all as unread" disabled={!messages.length} onClick={() => props.onAction(ids, 'unread')}><Icon name="envelope" /></button>
          </>
        )}
        <span className="toolbar-sep" />
        <div className="pop-anchor">
          <button className="icon-btn" title="Snooze" aria-label="Snooze" disabled={!messages.length} onClick={() => setPopover(popover === 'snooze' ? null : 'snooze')}><Icon name="clock" /></button>
          {popover === 'snooze' && (
            <>
              <div className="pop-backdrop" onClick={() => setPopover(null)} />
              <div className="popover">
                <strong>Snooze until</strong>
                {snoozePresets().map((p) => <button key={p.label} className="pop-item" onClick={() => snooze(p.iso)}>{p.label}</button>)}
                <div className="pop-row">
                  <input type="datetime-local" value={customSnooze} onChange={(e) => setCustomSnooze(e.target.value)} />
                  <button className="btn btn-primary btn-sm" disabled={!customSnooze} onClick={() => { const d = new Date(customSnooze); if (!isNaN(d.getTime())) snooze(d.toISOString()); }}>Snooze</button>
                </div>
              </div>
            </>
          )}
        </div>
        <div className="pop-anchor">
          <button className="icon-btn" title="Labels" aria-label="Labels" disabled={!messages.length} onClick={() => setPopover(popover === 'label' ? null : 'label')}><Icon name="tag" /></button>
          {popover === 'label' && (
            <>
              <div className="pop-backdrop" onClick={() => setPopover(null)} />
              <div className="popover">
                <strong>Labels</strong>
                {labels.length === 0 && <div className="tiny muted pad-s">No labels yet.</div>}
                {labels.map((l) => {
                  const hasAll = actionIds.length > 0 && actionIds.every((id) => messages.find((m) => m.id === id)?.labels.some((x) => x.id === l.id));
                  return (
                    <button key={l.id} className="pop-item" onClick={() => { props.onToggleLabel(actionIds, l.id, !hasAll); setPopover(null); }}>
                      <span className="label-dot" style={{ background: l.color }} /> {l.name} {hasAll ? <Icon name="check" size={14} /> : null}
                    </button>
                  );
                })}
                <div className="pop-row">
                  <input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="New label" maxLength={60} />
                  <button className="btn btn-primary btn-sm" disabled={!newLabel.trim()} onClick={() => { void props.onCreateLabel(newLabel.trim()); setNewLabel(''); }}>Add</button>
                </div>
              </div>
            </>
          )}
        </div>
        <div className="pop-anchor">
          <button className="icon-btn" title="Move to folder" aria-label="Move to folder" disabled={!messages.length} onClick={() => setPopover(popover === 'move' ? null : 'move')}><Icon name="folder" /></button>
          {popover === 'move' && (
            <>
              <div className="pop-backdrop" onClick={() => setPopover(null)} />
              <div className="popover">
                <strong>Move to folder</strong>
                {moveFolders.length === 0 && <div className="tiny muted pad-s">No custom folders. Use Archive or the Inbox/Trash/Spam actions.</div>}
                {moveFolders.map((f) => <button key={`${f.accountId}-${f.path}`} className="pop-item" onClick={() => moveTo(f.path)}><Icon name="folder" size={15} /> {f.path}</button>)}
              </div>
            </>
          )}
        </div>
        <div className="pop-anchor">
          <button className="icon-btn" title="More actions" aria-label="More actions" disabled={!messages.length} onClick={() => setPopover(popover === 'more' ? null : 'more')}><Icon name="more" /></button>
          {popover === 'more' && (
            <>
              <div className="pop-backdrop" onClick={() => setPopover(null)} />
              <div className="popover">
                <strong>More actions</strong>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'read'); afterAction(); }}><Icon name="envelopeOpen" size={15} /> Mark as read</button>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'unread'); afterAction(); }}><Icon name="envelope" size={15} /> Mark as unread</button>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'important'); afterAction(); }}><Icon name="tag" size={15} /> Mark important</button>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'unimportant'); afterAction(); }}><Icon name="tag" size={15} /> Mark not important</button>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'spam'); afterAction(); }}><Icon name="alert" size={15} /> Report spam</button>
                <button className="pop-item" onClick={() => { props.onAction(actionIds, 'trash'); afterAction(); }}><Icon name="trash" size={15} /> Move to trash</button>
                {view.name === 'spam' && <button className="pop-item" onClick={() => { props.onAction(actionIds, 'inbox'); afterAction(); }}><Icon name="inbox" size={15} /> Not spam</button>}
                {view.name === 'trash' && <button className="pop-item danger" onClick={() => { props.onAction(actionIds, 'delete'); afterAction(); }}><Icon name="trash" size={15} /> Delete forever</button>}
                {view.name === 'snoozed' && <button className="pop-item" onClick={() => { props.onAction(actionIds, 'unsnooze'); afterAction(); }}><Icon name="bell" size={15} /> Unsnooze (back to inbox)</button>}
              </div>
            </>
          )}
        </div>
        <span className="toolbar-grow" />
        <button className="icon-btn" title="Refresh" aria-label="Refresh" onClick={props.onRefresh}><Icon name="refresh" /></button>
        <div className="view-toggle" role="group" aria-label="View mode">
          <button className={`icon-btn ${viewMode === 'list' ? 'active' : ''}`} title="List view" aria-label="List view" onClick={() => props.setViewMode('list')}><Icon name="list" size={19} /></button>
          <button className={`icon-btn ${viewMode === 'grid' ? 'active' : ''}`} title="Grid view" aria-label="Grid view" onClick={() => props.setViewMode('grid')}><Icon name="grid" size={19} /></button>
        </div>
      </div>

      {loading && messages.length === 0 ? (
        viewMode === 'grid' ? (
          <div className="mail-grid" aria-label="Loading emails">
            {Array.from({ length: 8 }).map((_, i) => (
              <div className="mail-card skeleton-card" key={i}>
                <div className="skel-row"><span className="skel skel-circle" /><span className="skel skel-line w60" /></div>
                <span className="skel skel-line w85" />
                <span className="skel skel-line w95" />
                <span className="skel skel-line w40" />
              </div>
            ))}
          </div>
        ) : (
          <div className="mail-list" aria-label="Loading emails">
            {Array.from({ length: 10 }).map((_, i) => (
              <div className="mail-row skeleton-row" key={i}>
                <span className="skel skel-box" />
                <span className="skel skel-circle sm" />
                <span className="skel skel-circle sm" />
                <span className="skel skel-line w75" />
                <span className="skel skel-line w90" />
                <span className="skel skel-line w60" />
              </div>
            ))}
          </div>
        )
      ) : accounts.length === 0 ? (
        <EmptyState icon="envelope" title="Connect your professional email" text="Add your Hostinger Business Email or another IMAP/SMTP mailbox with just your email address and password." action={<button className="btn btn-primary" onClick={props.onAddAccount}><Icon name="plus" size={16} /> Add professional email account</button>} />
      ) : messages.length === 0 ? (
        <EmptyState
          icon={search.q || hasFilters ? 'search' : 'inbox'}
          title={search.q || hasFilters ? 'No emails match your search' : view.name === 'inbox' ? "You're all caught up" : 'Nothing here'}
          text={search.q || hasFilters ? 'Try different words, or clear the filters.' : view.name === 'inbox' ? 'New emails appear here automatically. Sync runs in the background.' : undefined}
        />
      ) : viewMode === 'grid' ? (
        <div className="mail-grid">
          {messages.map((m) => {
            const isSel = selected.has(m.id);
            const unread = m.thread_unread > 0 || (!m.is_read && m.thread_count <= 1);
            return (
              <article key={m.id} className={`mail-card ${unread ? 'unread' : ''} ${isSel ? 'selected' : ''} ${activeThreadId === m.thread_id ? 'active' : ''} ${holdingId === m.id ? 'holding' : ''}`} onClick={() => props.onOpen(m)} onContextMenu={(e) => openContextMenu(e, m)} onTouchStart={(e) => onRowTouchStart(e, m)} onTouchMove={onRowTouchMove} onTouchEnd={() => onRowTouchEnd(m)} onTouchCancel={() => { if (touchStartRef.current?.timer) clearTimeout(touchStartRef.current.timer); setHoldingId(null); setSwipeState(null); }} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') props.onOpen(m); }}>
                <div className="mail-card-top">
                  <label className="checkbox-line row-check" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={isSel} onChange={() => toggleSelect(m.id)} aria-label={`Select ${m.subject}`} /></label>
                  <Avatar name={m.from_name} email={m.from_email} size={32} />
                  <div className="mail-card-sender">
                    <strong>{senderName(m.from_name, m.from_email)}</strong>
                    <span className="tiny muted">{listDate(m.date)}</span>
                  </div>
                  <button type="button" className="icon-btn star-btn" aria-label="Toggle star" onClick={(e) => { e.stopPropagation(); props.onAction([m.id], m.thread_starred || m.is_starred ? 'unstar' : 'star'); }}>
                    <Icon name={m.is_starred || m.thread_starred ? 'starFilled' : 'star'} size={17} className={m.is_starred || m.thread_starred ? 'star-on' : ''} />
                  </button>
                </div>
                <h3 className="mail-card-subject">{m.subject || '(no subject)'}{m.thread_count > 1 && <span className="thread-count">{m.thread_count}</span>}</h3>
                <p className="mail-card-snippet">{cleanSnippet(m.snippet) || 'Open message to view'}</p>
                <div className="mail-card-foot">
                  <span className="acct-pill" title={m.account_email}><span className="acct-dot" style={{ background: m.account_color }} />{m.account_name || m.account_email}</span>
                  {m.has_attachments ? <span className="chip-mini" title="Has attachment"><Icon name="paperclip" size={13} /></span> : null}
                  {otpPreviews && m.otp_code && m.folder_special === 'inbox' && !m.is_archived && (
                    <button type="button" className="otp-chip" title="Copy OTP" onClick={(e) => { e.stopPropagation(); props.onCopyOtp(m); }}><Icon name="key" size={12} /> {m.otp_code} <span className="otp-copy">Copy</span></button>
                  )}
                  {m.insights && m.insights.meetings > 0 && <span className="chip-mini chip-meeting" title="Meeting suggestion"><Icon name="calendar" size={13} /> Meeting</span>}
                  {m.insights && m.insights.tasks > 0 && <span className="chip-mini chip-task" title="Task suggestion"><Icon name="task" size={13} /> Task</span>}
                  {m.labels.map((l) => <span key={l.id} className="label-chip tiny-chip" style={{ borderColor: l.color, color: l.color }}><span className="label-dot" style={{ background: l.color }} />{l.name}</span>)}
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="mail-list" role="list">
          {messages.map((m, idx) => {
            const isSel = selected.has(m.id);
            const unread = m.thread_unread > 0;
            const starred = m.thread_starred > 0 || m.is_starred;
            const important = m.thread_important > 0 || m.is_important;
            const sdx = swipeState?.id === m.id ? swipeState.dx : 0;
            return (
              <div className="swipe-slot" key={m.id}>
                {sdx !== 0 && (
                  <div className={`swipe-bg ${sdx > 0 ? 'swipe-archive' : 'swipe-trash'}`}>
                    <Icon name={sdx > 0 ? 'archive' : 'trash'} size={18} />
                    <span>{sdx > 0 ? 'Archive' : 'Trash'}</span>
                  </div>
                )}
                <div
                  role="listitem"
                  style={sdx !== 0 ? { transform: `translateX(${sdx}px)`, transition: 'none' } : undefined}
                  className={`mail-row ${unread ? 'unread' : ''} ${isSel ? 'selected' : ''} ${idx === cursor ? 'cursor' : ''} ${activeThreadId === m.thread_id ? 'active' : ''} ${holdingId === m.id ? 'holding' : ''}`}
                  onTouchStart={(e) => onRowTouchStart(e, m)}
                  onTouchMove={onRowTouchMove}
                  onTouchEnd={() => onRowTouchEnd(m)}
                  onTouchCancel={() => { if (touchStartRef.current?.timer) clearTimeout(touchStartRef.current.timer); setHoldingId(null); setSwipeState(null); }}
                  onContextMenu={(e) => openContextMenu(e, m)}
                  onClick={() => {
                    if (touchStartRef.current?.longPressed) return;
                    setCursor(idx);
                    props.onOpen(m);
                  }}
                  onMouseEnter={() => setCursor(idx)}
                >
                <label className="checkbox-line row-check" onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={isSel} onChange={() => toggleSelect(m.id)} aria-label={`Select ${m.subject}`} /></label>
                <button type="button" className={`icon-btn row-star ${starred ? 'on' : ''}`} aria-label={starred ? 'Remove star' : 'Star'} title="Star (s)" onClick={(e) => { e.stopPropagation(); props.onAction([m.id], starred ? 'unstar' : 'star'); }}>
                  <Icon name={starred ? 'starFilled' : 'star'} size={17} />
                </button>
                <button type="button" className={`icon-btn row-important ${important ? 'on' : ''}`} aria-label={important ? 'Not important' : 'Mark important'} title="Important" onClick={(e) => { e.stopPropagation(); props.onAction([m.id], important ? 'unimportant' : 'important'); }}>
                  <Icon name="tag" size={16} />
                </button>
                {unread && <span className="unread-dot" aria-label="Unread" />}
                <span className="row-sender" title={view.name === 'sent' ? formatRecipients(m.to_json) || m.from_email : m.from_email}>
                  {view.name === 'sent'
                    ? <span className="row-to-prefix">To: <span className="row-to-name">{formatRecipients(m.to_json) || '(no recipient)'}</span></span>
                    : senderName(m.from_name, m.from_email)}
                  {m.thread_count > 1 && <span className="thread-count" title={`${m.thread_count} messages in this conversation`}>{m.thread_count}</span>}
                </span>
                <span className="row-main">
                  <span className="row-line1">
                    <span className="row-subject">{m.subject || '(no subject)'}</span>
                    {otpPreviews && m.otp_code && m.folder_special === 'inbox' && !m.is_archived && (
                      <button type="button" className="otp-chip" title="Copy OTP without opening the email" onClick={(e) => { e.stopPropagation(); props.onCopyOtp(m); }}>
                        <Icon name="key" size={12} /> <code>{m.otp_code}</code> <span className="otp-copy">Copy</span>
                      </button>
                    )}
                    {m.insights && m.insights.meetings > 0 && <span className="chip-mini chip-meeting"><Icon name="calendar" size={12} /> Meeting</span>}
                    {m.insights && m.insights.tasks > 0 && <span className="chip-mini chip-task"><Icon name="task" size={12} /> Task</span>}
                    {m.labels.map((l) => <span key={l.id} className="label-chip tiny-chip" style={{ borderColor: l.color, color: l.color }}><span className="label-dot" style={{ background: l.color }} />{l.name}</span>)}
                  </span>
                  {cleanSnippet(m.snippet) && (
                    <span className="row-line2">
                      <span className="row-snippet">{cleanSnippet(m.snippet)}</span>
                    </span>
                  )}
                </span>
                <span className="row-side">
                  {m.has_attachments ? <Icon name="paperclip" size={15} className="muted" /> : null}
                  {view.name === 'all' && accounts.length > 1 ? (
                    <span className="acct-pill row-acct-pill" title={m.account_email}><span className="acct-dot" style={{ background: m.account_color }} />{m.account_email.split('@')[0]}</span>
                  ) : (
                    <span className="row-acct" title={m.account_email}><span className="acct-dot" style={{ background: m.account_color }} /></span>
                  )}
                  <span className="row-date">{listDate(m.date)}</span>
                </span>
                <span className="row-quick" onClick={(e) => e.stopPropagation()}>
                  <button type="button" className="icon-btn" title="Archive" aria-label="Archive" onClick={() => props.onAction([m.id], 'archive')}><Icon name="archive" size={17} /></button>
                  <button type="button" className="icon-btn" title="Delete" aria-label="Delete" onClick={() => props.onAction([m.id], 'trash')}><Icon name="trash" size={17} /></button>
                  <button type="button" className="icon-btn" title={unread ? 'Mark as read' : 'Mark as unread'} aria-label="Toggle read" onClick={() => props.onAction([m.id], unread ? 'read' : 'unread')}><Icon name={unread ? 'envelopeOpen' : 'envelope'} size={17} /></button>
                </span>
              </div>
              </div>
            );
          })}
        </div>
      )}

      {messages.length > 0 && (
        <div className="load-more" ref={sentinelRef}>
          {loadingMore ? <span className="muted"><Spinner size={15} /> Loading more…</span> : hasMore ? (
            <button type="button" className="btn btn-ghost" onClick={props.onLoadMore}>Load more emails</button>
          ) : olderTarget && props.onFetchOlder ? (
            <button
              type="button"
              className="btn btn-outline"
              disabled={fetchingOlder}
              onClick={async () => {
                setFetchingOlder(true);
                try { await props.onFetchOlder!(olderTarget.accountId, olderTarget.folderPath); }
                finally { setFetchingOlder(false); }
              }}
            >
              {fetchingOlder ? <Spinner size={15} /> : <Icon name="download" size={15} />}
              {fetchingOlder ? 'Fetching older emails from server…' : `Load older emails from server (${olderTarget.remaining} more)`}
            </button>
          ) : (
            <span className="tiny muted">You reached the end.</span>
          )}
        </div>
      )}

      {actionSheet && createPortal(
        <div className="sheet-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setActionSheet(null); }}>
          <div className="action-sheet" role="dialog" aria-label="Email quick actions">
            <div className="sheet-head">
              <div>
                <strong>{actionSheet.subject || '(no subject)'}</strong>
                <span className="tiny muted">{senderName(actionSheet.from_name, actionSheet.from_email)} · {listDate(actionSheet.date)}</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setActionSheet(null)} aria-label="Close"><Icon name="close" size={18} /></button>
            </div>
            <div className="sheet-actions">
              <button className="pop-item" onClick={() => { toggleSelect(actionSheet.id); setActionSheet(null); }}><Icon name="check" size={17} /> {selected.has(actionSheet.id) ? 'Deselect email' : 'Select email'}</button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], actionSheet.is_read ? 'unread' : 'read'); setActionSheet(null); }}><Icon name={actionSheet.is_read ? 'envelope' : 'envelopeOpen'} size={17} /> {actionSheet.is_read ? 'Mark as unread' : 'Mark as read'}</button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], actionSheet.is_starred ? 'unstar' : 'star'); setActionSheet(null); }}><Icon name={actionSheet.is_starred ? 'starFilled' : 'star'} size={17} /> {actionSheet.is_starred ? 'Remove star' : 'Add star'}</button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], actionSheet.is_important ? 'unimportant' : 'important'); setActionSheet(null); }}><Icon name="tag" size={17} /> {actionSheet.is_important ? 'Not important' : 'Mark important'}</button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], 'archive'); props.onToast('Archived'); setActionSheet(null); }}><Icon name="archive" size={17} /> Archive</button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], 'spam'); props.onToast('Reported as spam'); setActionSheet(null); }}><Icon name="alert" size={17} /> Report spam</button>
              <button className="pop-item danger" onClick={() => { props.onAction([actionSheet.id], 'trash'); props.onToast('Moved to Trash'); setActionSheet(null); }}><Icon name="trash" size={17} /> Move to Trash</button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {ctxMenu && createPortal(
        <>
          <div className="ctx-backdrop" onClick={() => setCtxMenu(null)} onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }} />
          <div className="popover ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} role="menu" aria-label="Email options">
            <button className="pop-item" onClick={() => { props.onOpen(ctxMenu.item); setCtxMenu(null); }}><Icon name="envelopeOpen" size={15} /> Open email</button>
            <button className="pop-item" onClick={() => { toggleSelect(ctxMenu.item.id); setCtxMenu(null); }}><Icon name="check" size={15} /> {selected.has(ctxMenu.item.id) ? 'Deselect' : 'Select'}</button>
            <div className="pop-sep" />
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], ctxMenu.item.is_read ? 'unread' : 'read'); setCtxMenu(null); }}><Icon name={ctxMenu.item.is_read ? 'envelope' : 'envelopeOpen'} size={15} /> {ctxMenu.item.is_read ? 'Mark as unread' : 'Mark as read'}</button>
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], ctxMenu.item.is_starred ? 'unstar' : 'star'); setCtxMenu(null); }}><Icon name={ctxMenu.item.is_starred ? 'starFilled' : 'star'} size={15} /> {ctxMenu.item.is_starred ? 'Remove star' : 'Star'}</button>
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], ctxMenu.item.is_important ? 'unimportant' : 'important'); setCtxMenu(null); }}><Icon name="tag" size={15} /> {ctxMenu.item.is_important ? 'Not important' : 'Mark important'}</button>
            <div className="pop-sep" />
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], 'archive'); props.onToast('Archived'); setCtxMenu(null); }}><Icon name="archive" size={15} /> Archive</button>
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], 'spam'); props.onToast('Reported as spam'); setCtxMenu(null); }}><Icon name="alert" size={15} /> Report spam</button>
            <button className="pop-item danger" onClick={() => { props.onAction([ctxMenu.item.id], 'trash'); props.onToast('Moved to Trash'); setCtxMenu(null); }}><Icon name="trash" size={15} /> Delete</button>
          </div>
        </>,
        document.body
      )}
    </section>
  );
}
