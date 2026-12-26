import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, errorMessage } from '../api';
import { Avatar, EmptyState, Icon, Spinner } from '../ui';
import { MailLoader } from './Animations';
import { cleanSnippet, formatRecipients, listDate, senderName } from '../lib/format';
import type { Account, EmailSummary, FolderInfo, Label, MailItem, SearchState, ViewState } from '../types';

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
  onFetchOlder?: (accountId: number, folderPath: string) => Promise<number | void>;
  onRefresh: () => void;
  onCopyOtp: (item: MailItem) => void;
  onAddAccount: () => void;
  onCreateTask?: (item: MailItem) => Promise<void>;
  onFilterBySender?: (email: string) => void;
  vipEmails?: string[];
  mutedEmails?: string[];
  onToggleVip?: (email: string, name: string, isVip: boolean) => Promise<void>;
  onToggleMute?: (email: string, isMuted: boolean) => Promise<void>;
  onScheduleFollowUp?: (item: MailItem, days: number) => Promise<void>;
  swipeRightAction?: 'archive' | 'trash' | 'read' | 'star';
  swipeLeftAction?: 'archive' | 'trash' | 'read' | 'star';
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
  const { view, search, messages, total, selected, setSelected, viewMode, labels, folders, accounts, loading, loadingMore, hasMore, activeThreadId, filtersOpen, otpPreviews, vipEmails = [], mutedEmails = [], swipeRightAction = 'archive', swipeLeftAction = 'trash' } = props;
  const vipSet = useMemo(() => new Set(vipEmails.map((e) => e.toLowerCase())), [vipEmails]);
  const mutedSet = useMemo(() => new Set(mutedEmails.map((e) => e.toLowerCase())), [mutedEmails]);
  const [popover, setPopover] = useState<'snooze' | 'label' | 'move' | 'more' | null>(null);
  const [customSnooze, setCustomSnooze] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [fetchingOlder, setFetchingOlder] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [actionSheet, setActionSheet] = useState<MailItem | null>(null);
  const [peekSummary, setPeekSummary] = useState<EmailSummary | null>(null);
  const [peekSumLoading, setPeekSumLoading] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ item: MailItem; x: number; y: number } | null>(null);
  const [holdingId, setHoldingId] = useState<number | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const openPeekPopup = (item: MailItem) => {
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
    setPeekSummary(null);
    setPeekSumLoading(false);
    setActionSheet(item);
  };

  const runPeekSummary = async (item: MailItem) => {
    setPeekSumLoading(true);
    try {
      const r = await api<{ summary: EmailSummary }>('/api/mail/summarize', { body: { messageId: item.id } });
      setPeekSummary(r.summary);
    } catch (e) {
      props.onToast(errorMessage(e));
    } finally {
      setPeekSumLoading(false);
    }
  };
  const sentinelRef = useRef<HTMLDivElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const triedOlderKeysRef = useRef<Set<string>>(new Set());
  const fetchingOlderRef = useRef(false);
  const rowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const bgArchiveRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const bgTrashRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const gestureRef = useRef<{
    id: number;
    item: MailItem;
    x: number;
    y: number;
    dx: number;
    mode: 'pending' | 'swipe' | 'scroll';
    longPressed: boolean;
    swiped: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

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
    e.preventDefault();
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
    if (window.matchMedia('(pointer: coarse)').matches) {
      suppressClickUntilRef.current = Date.now() + 800;
      openPeekPopup(item);
      return;
    }
    const x = Math.min(window.innerWidth - 270, Math.max(10, e.clientX));
    const y = Math.min(window.innerHeight - 360, Math.max(10, e.clientY));
    setCtxMenu({ item, x, y });
  };

  // Native non-passive touchmove so iOS Safari / WebKit PWA renders silky 60-120fps slide right/left animations.
  useEffect(() => {
    const el = listScrollRef.current;
    if (!el) return;
    const onMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      const t = e.touches[0];
      if (!g || !t) return;
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      if (g.mode === 'pending') {
        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
          if (g.timer) { clearTimeout(g.timer); g.timer = null; }
          setHoldingId(null);
          if (Math.abs(dx) > Math.abs(dy) * 1.15 && Math.abs(dx) > 8) {
            g.mode = 'swipe';
          } else if (Math.abs(dy) > 8) {
            g.mode = 'scroll';
            return;
          }
        } else {
          return;
        }
      }
      if (g.mode !== 'swipe') return;
      e.preventDefault(); // Lock horizontal swipe so iOS PWA doesn't cancel or bounce-scroll!
      // Rubber-band resistance past ±110px
      const raw = dx;
      const clamped = Math.abs(raw) <= 115 ? raw : Math.sign(raw) * (115 + (Math.abs(raw) - 115) * 0.28);
      g.dx = clamped;
      g.swiped = true;
      const row = rowRefs.current.get(g.id);
      const arch = bgArchiveRefs.current.get(g.id);
      const trash = bgTrashRefs.current.get(g.id);
      if (row) {
        row.style.transition = 'none';
        row.style.transform = `translate3d(${clamped}px, 0, 0)`;
      }
      const progress = Math.min(1, Math.abs(clamped) / 76);
      const past = Math.abs(clamped) >= 76;
      if (arch) {
        arch.style.opacity = clamped > 4 ? String(Math.max(0.18, progress)) : '0';
        arch.classList.toggle('ready', clamped >= 76);
      }
      if (trash) {
        trash.style.opacity = clamped < -4 ? String(Math.max(0.18, progress)) : '0';
        trash.classList.toggle('ready', clamped <= -76);
      }
      if (past && !(row as any)?.dataset?.buzzed) {
        if (row) (row as any).dataset.buzzed = '1';
        try { navigator.vibrate?.(10); } catch { /* ignore */ }
      } else if (!past && row && (row as any)?.dataset?.buzzed) {
        delete (row as any).dataset.buzzed;
      }
    };
    el.addEventListener('touchmove', onMove, { passive: false });
    return () => el.removeEventListener('touchmove', onMove);
  }, [messages.length, viewMode]);

  const resetRowVisual = (id: number, animate = true) => {
    const row = rowRefs.current.get(id);
    const arch = bgArchiveRefs.current.get(id);
    const trash = bgTrashRefs.current.get(id);
    if (row) {
      delete (row as any).dataset?.buzzed;
      row.style.transition = animate ? 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease' : 'none';
      row.style.transform = 'translate3d(0, 0, 0)';
      row.style.opacity = '1';
    }
    if (arch) { arch.style.opacity = '0'; arch.classList.remove('ready'); }
    if (trash) { trash.style.opacity = '0'; trash.classList.remove('ready'); }
  };

  const onRowTouchStart = (e: React.TouchEvent, item: MailItem) => {
    const t = e.touches[0];
    if (!t) return;
    if (gestureRef.current?.timer) clearTimeout(gestureRef.current.timer);
    setHoldingId(item.id);
    const rec = {
      id: item.id,
      item,
      x: t.clientX,
      y: t.clientY,
      dx: 0,
      mode: 'pending' as const,
      longPressed: false,
      swiped: false,
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    rec.timer = setTimeout(() => {
      if (rec.mode === 'pending') {
        rec.longPressed = true;
        suppressClickUntilRef.current = Date.now() + 850;
        setHoldingId(null);
        try { navigator.vibrate?.(18); } catch { /* ignore */ }
        openPeekPopup(item);
      }
    }, 420);
    gestureRef.current = rec;
  };
  const onRowTouchEnd = (item: MailItem) => {
    const rec = gestureRef.current;
    if (!rec || rec.id !== item.id) return;
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    setHoldingId(null);
    const dx = rec.dx;
    if (rec.mode === 'swipe' && Math.abs(dx) >= 76) {
      suppressClickUntilRef.current = Date.now() + 650;
      const chosen = dx > 0 ? swipeRightAction : swipeLeftAction;
      const action = chosen === 'read' ? (item.is_read ? 'unread' : 'read') : chosen === 'star' ? (item.is_starred ? 'unstar' : 'star') : chosen;
      const label = chosen === 'archive' ? 'Archived' : chosen === 'trash' ? 'Moved to Trash' : chosen === 'read' ? (item.is_read ? 'Marked unread' : 'Marked read') : (item.is_starred ? 'Star removed' : 'Starred');
      const row = rowRefs.current.get(item.id);
      if (row && (chosen === 'archive' || chosen === 'trash')) {
        row.style.transition = 'transform 220ms cubic-bezier(0.22, 0.85, 0.3, 1), opacity 200ms ease';
        row.style.transform = `translate3d(${dx > 0 ? '115%' : '-115%'}, 0, 0)`;
        row.style.opacity = '0.25';
      } else {
        resetRowVisual(item.id, true);
      }
      try { navigator.vibrate?.(14); } catch { /* ignore */ }
      setTimeout(() => {
        props.onAction([item.id], action);
        props.onToast(label);
      }, chosen === 'archive' || chosen === 'trash' ? 170 : 60);
    } else if (rec.mode === 'swipe') {
      suppressClickUntilRef.current = Date.now() + 450;
      resetRowVisual(item.id, true);
    } else {
      resetRowVisual(item.id, true);
    }
    setTimeout(() => { if (gestureRef.current === rec) gestureRef.current = null; }, 60);
  };
  const onRowTouchCancel = (item: MailItem) => {
    const rec = gestureRef.current;
    if (rec?.timer) clearTimeout(rec.timer);
    setHoldingId(null);
    resetRowVisual(item.id, true);
    gestureRef.current = null;
  };
  // Simple touch hold handler for Grid cards
  const onCardTouchStart = (e: React.TouchEvent, item: MailItem) => {
    const t = e.touches[0];
    if (!t) return;
    if (gestureRef.current?.timer) clearTimeout(gestureRef.current.timer);
    setHoldingId(item.id);
    const rec = { id: item.id, item, x: t.clientX, y: t.clientY, dx: 0, mode: 'pending' as const, longPressed: false, swiped: false, timer: null as ReturnType<typeof setTimeout> | null };
    rec.timer = setTimeout(() => {
      if (rec.mode === 'pending') {
        rec.longPressed = true;
        suppressClickUntilRef.current = Date.now() + 850;
        setHoldingId(null);
        try { navigator.vibrate?.(18); } catch { /* ignore */ }
        openPeekPopup(item);
      }
    }, 420);
    gestureRef.current = rec;
  };
  const onCardTouchEnd = (item: MailItem) => {
    if (gestureRef.current?.timer) clearTimeout(gestureRef.current.timer);
    setHoldingId(null);
    const rec = gestureRef.current;
    setTimeout(() => { if (gestureRef.current === rec && rec?.id === item.id) gestureRef.current = null; }, 60);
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

  useEffect(() => {
    setPopover(null);
    setCursor(0);
    triedOlderKeysRef.current.clear();
  }, [view.name, view.param, props.accountFilter, search.q, search.from, search.to, search.subject, search.keyword, search.dateFrom, search.dateTo, search.hasAttachment, search.unread, search.important, search.labelId, search.category]);

  const triggerAutoOlder = () => {
    if (!olderTarget || !props.onFetchOlder || fetchingOlderRef.current) return;
    const key = `${olderTarget.accountId}:${olderTarget.folderPath}:${olderTarget.remaining}`;
    if (triedOlderKeysRef.current.has(key)) return;
    triedOlderKeysRef.current.add(key);
    fetchingOlderRef.current = true;
    setFetchingOlder(true);
    Promise.resolve(props.onFetchOlder(olderTarget.accountId, olderTarget.folderPath))
      .then((loaded) => {
        if (typeof loaded === 'number' && loaded > 0) {
          // Server still had older mail — allow next scroll batch to fetch again
          triedOlderKeysRef.current.delete(key);
        }
      })
      .finally(() => {
        fetchingOlderRef.current = false;
        setFetchingOlder(false);
      });
  };

  // Automatic infinite scroll: loads cached pages AND fetches older emails from server automatically (no buttons).
  useEffect(() => {
    const el = sentinelRef.current;
    const rootEl = viewMode === 'grid' ? gridScrollRef.current : listScrollRef.current;
    if (!el || (!hasMore && !olderTarget)) return;
    const maybeLoad = () => {
      if (loading || loadingMore || fetchingOlderRef.current) return;
      if (hasMore) props.onLoadMore();
      else if (olderTarget) triggerAutoOlder();
    };
    const io = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) maybeLoad();
    }, { root: rootEl || null, rootMargin: '420px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, olderTarget, loading, loadingMore, viewMode, messages.length, props.onLoadMore]);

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
        <div className="mail-grid" ref={gridScrollRef}>
          {messages.map((m) => {
            const isSel = selected.has(m.id);
            const unread = m.thread_unread > 0 || (!m.is_read && m.thread_count <= 1);
            return (
              <article key={m.id} className={`mail-card ${unread ? 'unread' : ''} ${isSel ? 'selected' : ''} ${activeThreadId === m.thread_id ? 'active' : ''} ${holdingId === m.id ? 'holding' : ''}`} onClick={() => { if (Date.now() < suppressClickUntilRef.current || gestureRef.current?.longPressed) return; props.onOpen(m); }} onContextMenu={(e) => openContextMenu(e, m)} onTouchStart={(e) => onCardTouchStart(e, m)} onTouchMove={() => { if (gestureRef.current?.timer) clearTimeout(gestureRef.current.timer); setHoldingId(null); }} onTouchEnd={() => onCardTouchEnd(m)} onTouchCancel={() => onCardTouchEnd(m)} tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') props.onOpen(m); }}>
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
          <div className="load-more" ref={sentinelRef}>
            {loadingMore || fetchingOlder ? (
              <MailLoader compact label={fetchingOlder ? 'Loading older emails from server…' : 'Loading more emails…'} />
            ) : !hasMore && !olderTarget ? (
              <span className="tiny muted">You reached the end.</span>
            ) : (
              <span className="scroll-spacer" aria-hidden="true" />
            )}
          </div>
        </div>
      ) : (
        <div className="mail-list" role="list" ref={listScrollRef}>
          {messages.map((m, idx) => {
            const isSel = selected.has(m.id);
            const unread = m.thread_unread > 0;
            const starred = m.thread_starred > 0 || m.is_starred;
            const important = m.thread_important > 0 || m.is_important;
            return (
              <div className="swipe-slot" key={m.id}>
                <div
                  className="swipe-bg swipe-archive"
                  ref={(el) => { if (el) bgArchiveRefs.current.set(m.id, el); else bgArchiveRefs.current.delete(m.id); }}
                  aria-hidden="true"
                >
                  <span className="swipe-pill"><Icon name={swipeRightAction === 'trash' ? 'trash' : swipeRightAction === 'read' ? 'envelopeOpen' : swipeRightAction === 'star' ? 'starFilled' : 'archive'} size={18} /></span>
                  <span>{swipeRightAction === 'trash' ? 'Trash' : swipeRightAction === 'read' ? 'Read' : swipeRightAction === 'star' ? 'Star' : 'Archive'}</span>
                </div>
                <div
                  className="swipe-bg swipe-trash"
                  ref={(el) => { if (el) bgTrashRefs.current.set(m.id, el); else bgTrashRefs.current.delete(m.id); }}
                  aria-hidden="true"
                >
                  <span>{swipeLeftAction === 'archive' ? 'Archive' : swipeLeftAction === 'read' ? 'Read' : swipeLeftAction === 'star' ? 'Star' : 'Trash'}</span>
                  <span className="swipe-pill"><Icon name={swipeLeftAction === 'archive' ? 'archive' : swipeLeftAction === 'read' ? 'envelopeOpen' : swipeLeftAction === 'star' ? 'starFilled' : 'trash'} size={18} /></span>
                </div>
                <div
                  role="listitem"
                  ref={(el) => { if (el) rowRefs.current.set(m.id, el); else rowRefs.current.delete(m.id); }}
                  className={`mail-row ${unread ? 'unread' : ''} ${isSel ? 'selected' : ''} ${idx === cursor ? 'cursor' : ''} ${activeThreadId === m.thread_id ? 'active' : ''} ${holdingId === m.id ? 'holding' : ''}`}
                  onTouchStart={(e) => onRowTouchStart(e, m)}
                  onTouchEnd={() => onRowTouchEnd(m)}
                  onTouchCancel={() => onRowTouchCancel(m)}
                  onContextMenu={(e) => openContextMenu(e, m)}
                  onClick={() => {
                    if (Date.now() < suppressClickUntilRef.current || gestureRef.current?.longPressed || gestureRef.current?.swiped) return;
                    setCursor(idx);
                    props.onOpen(m);
                  }}
                  onMouseEnter={() => setCursor(idx)}
                >
                  <button
                    type="button"
                    className={`row-avatar-btn ${isSel ? 'selected' : ''}`}
                    title={isSel ? 'Deselect' : 'Select'}
                    aria-label={isSel ? `Deselect ${m.subject}` : `Select ${m.subject}`}
                    onClick={(e) => { e.stopPropagation(); toggleSelect(m.id); }}
                  >
                    {isSel ? (
                      <span className="row-avatar-check"><Icon name="check" size={16} /></span>
                    ) : (
                      <>
                        <Avatar
                          name={view.name === 'sent' ? (formatRecipients(m.to_json) || m.from_name) : m.from_name}
                          email={view.name === 'sent' ? (formatRecipients(m.to_json) || m.from_email) : m.from_email}
                          size={36}
                        />
                        <span className="row-avatar-hover-check"><Icon name="check" size={15} /></span>
                      </>
                    )}
                  </button>
                  <div className="row-body">
                    <div className="row-top">
                      <span className="row-sender" title={view.name === 'sent' ? formatRecipients(m.to_json) || m.from_email : m.from_email}>
                        {unread && <span className="row-unread-pill" aria-label="Unread" />}
                        {vipSet.has((m.from_email || '').toLowerCase()) && <span className="vip-badge" title="VIP Sender"><Icon name="crown" size={11} /></span>}
                        {view.name === 'sent'
                          ? <span className="row-to-prefix">To: <span className="row-to-name">{formatRecipients(m.to_json) || '(no recipient)'}</span></span>
                          : senderName(m.from_name, m.from_email)}
                        {m.thread_count > 1 && <span className="thread-count" title={`${m.thread_count} messages in this conversation`}>{m.thread_count}</span>}
                      </span>
                      <span className="row-top-right">
                        {m.has_attachments ? <Icon name="paperclip" size={13} className="muted" /> : null}
                        {(view.name === 'all' || accounts.length > 1) && (
                          <span className="acct-pill row-acct-pill" title={m.account_email}>
                            <span className="acct-dot" style={{ background: m.account_color }} />
                            <span>{m.account_email.split('@')[0]}</span>
                          </span>
                        )}
                        <span className="row-date">{listDate(m.date)}</span>
                      </span>
                    </div>
                    <div className="row-mid">
                      <span className="row-subject">{m.subject || '(no subject)'}</span>
                      {otpPreviews && m.otp_code && m.folder_special === 'inbox' && !m.is_archived && (
                        <button type="button" className="otp-chip" title="Copy OTP without opening the email" onClick={(e) => { e.stopPropagation(); props.onCopyOtp(m); }}>
                          <Icon name="key" size={12} /> <code>{m.otp_code}</code> <span className="otp-copy">Copy</span>
                        </button>
                      )}
                      {m.insights && m.insights.meetings > 0 && <span className="chip-mini chip-meeting"><Icon name="calendar" size={11} /> Meeting</span>}
                      {m.insights && m.insights.tasks > 0 && <span className="chip-mini chip-task"><Icon name="task" size={11} /> Task</span>}
                      {m.labels.map((l) => <span key={l.id} className="label-chip tiny-chip" style={{ borderColor: l.color, color: l.color }}><span className="label-dot" style={{ background: l.color }} />{l.name}</span>)}
                    </div>
                    {cleanSnippet(m.snippet) && (
                      <div className="row-bot">
                        <span className="row-snippet">{cleanSnippet(m.snippet)}</span>
                      </div>
                    )}
                  </div>
                  <div className="row-trailing" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className={`icon-btn row-star ${starred ? 'on' : ''}`} aria-label={starred ? 'Remove star' : 'Star'} title="Star (s)" onClick={() => props.onAction([m.id], starred ? 'unstar' : 'star')}>
                      <Icon name={starred ? 'starFilled' : 'star'} size={17} />
                    </button>
                    <button type="button" className={`icon-btn row-important ${important ? 'on' : ''}`} aria-label={important ? 'Not important' : 'Mark important'} title="Important" onClick={() => props.onAction([m.id], important ? 'unimportant' : 'important')}>
                      <Icon name="tag" size={15} />
                    </button>
                  </div>
                  <span className="row-quick" onClick={(e) => e.stopPropagation()}>
                    <button type="button" className="icon-btn" title="Quick peek & Summary" aria-label="Quick peek" onClick={() => openPeekPopup(m)}><Icon name="sparkles" size={16} /></button>
                    <button type="button" className="icon-btn" title="Archive" aria-label="Archive" onClick={() => props.onAction([m.id], 'archive')}><Icon name="archive" size={16} /></button>
                    <button type="button" className="icon-btn" title="Delete" aria-label="Delete" onClick={() => props.onAction([m.id], 'trash')}><Icon name="trash" size={16} /></button>
                    <button type="button" className="icon-btn" title={unread ? 'Mark as read' : 'Mark as unread'} aria-label="Toggle read" onClick={() => props.onAction([m.id], unread ? 'read' : 'unread')}><Icon name={unread ? 'envelopeOpen' : 'envelope'} size={16} /></button>
                  </span>
                </div>
              </div>
            );
          })}
          <div className="load-more" ref={sentinelRef}>
            {loadingMore || fetchingOlder ? (
              <MailLoader compact label={fetchingOlder ? 'Loading older emails from server…' : 'Loading more emails…'} />
            ) : !hasMore && !olderTarget ? (
              <span className="tiny muted">You reached the end.</span>
            ) : (
              <span className="scroll-spacer" aria-hidden="true" />
            )}
          </div>
        </div>
      )}

      {actionSheet && createPortal(
        <div className="sheet-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) setActionSheet(null); }}>
          <div className="peek-popup" role="dialog" aria-label="Apna Gmail Quick Peek">
            <div className="peek-handle" aria-hidden="true" />
            <div className="peek-head">
              <Avatar name={actionSheet.from_name} email={actionSheet.from_email} size={38} />
              <div className="peek-meta">
                <strong>{senderName(actionSheet.from_name, actionSheet.from_email)}</strong>
                <span className="tiny muted">{actionSheet.from_email} · {listDate(actionSheet.date)}</span>
              </div>
              <button type="button" className="icon-btn" onClick={() => setActionSheet(null)} aria-label="Close"><Icon name="close" size={18} /></button>
            </div>
            <div className="peek-preview">
              <div className="peek-subject">{actionSheet.subject || '(no subject)'}</div>
              {cleanSnippet(actionSheet.snippet) && <p className="peek-snippet">{cleanSnippet(actionSheet.snippet)}</p>}
              <div className="peek-badges">
                <span className="acct-pill"><span className="acct-dot" style={{ background: actionSheet.account_color }} />{actionSheet.account_email}</span>
                {actionSheet.otp_code && otpPreviews && (
                  <button type="button" className="otp-chip" onClick={() => { props.onCopyOtp(actionSheet); setActionSheet(null); }}>
                    <Icon name="key" size={12} /> <code>{actionSheet.otp_code}</code> <span className="otp-copy">Copy OTP</span>
                  </button>
                )}
              </div>
            </div>

            {/* Apna Gmail Exclusive: Instant Summary inside Peek Popup (without opening or marking read!) */}
            {peekSummary ? (
              <div className="peek-summary-box">
                <div className="peek-sum-title"><Icon name="sparkles" size={13} /> Smart Summary</div>
                <p>{peekSummary.tldr}</p>
                <ul>{peekSummary.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>
              </div>
            ) : (
              <button type="button" className="peek-sum-btn" disabled={peekSumLoading} onClick={() => void runPeekSummary(actionSheet)}>
                {peekSumLoading ? <Spinner size={14} /> : <Icon name="sparkles" size={15} />}
                <span>{peekSumLoading ? 'Summarizing email…' : 'Summarize without opening'}</span>
              </button>
            )}

            {/* Primary 4-Action Tile Grid */}
            <div className="peek-tile-grid">
              <button type="button" className="peek-tile" onClick={() => { const it = actionSheet; setActionSheet(null); props.onOpen(it); }}>
                <Icon name="envelopeOpen" size={18} /><span>Open</span>
              </button>
              <button type="button" className="peek-tile accent" onClick={async () => { const it = actionSheet; setActionSheet(null); if (props.onCreateTask) await props.onCreateTask(it); }}>
                <Icon name="task" size={18} /><span>Add task</span>
              </button>
              <button type="button" className="peek-tile" onClick={() => { props.onAction([actionSheet.id], 'archive'); props.onToast('Archived'); setActionSheet(null); }}>
                <Icon name="archive" size={18} /><span>Archive</span>
              </button>
              <button type="button" className="peek-tile danger" onClick={() => { props.onAction([actionSheet.id], 'trash'); props.onToast('Moved to Trash'); setActionSheet(null); }}>
                <Icon name="trash" size={18} /><span>Trash</span>
              </button>
            </div>

            {/* Quick Snooze Chips */}
            <div className="peek-snooze-row">
              <span className="tiny muted"><Icon name="clock" size={12} /> Snooze:</span>
              {snoozePresets().map((p, idx) => (
                <button key={p.label} type="button" className="peek-chip" onClick={() => { props.onAction([actionSheet.id], 'snooze', p.iso); props.onToast(`Snoozed: ${p.label}`); setActionSheet(null); }}>
                  {idx === 0 ? '+3 hours' : idx === 1 ? 'Tomorrow' : 'Next Mon'}
                </button>
              ))}
            </div>

            {/* Extra Smart Actions */}
            <div className="sheet-actions peek-list">
              {props.onToggleVip && actionSheet.from_email && (
                <button className="pop-item" onClick={() => { const it = actionSheet; setActionSheet(null); void props.onToggleVip!(it.from_email, it.from_name, vipSet.has(it.from_email.toLowerCase())); }}>
                  <Icon name="crown" size={16} /> {vipSet.has(actionSheet.from_email.toLowerCase()) ? 'Remove VIP' : 'Mark sender as VIP'}
                </button>
              )}
              {props.onToggleMute && actionSheet.from_email && (
                <button className="pop-item" onClick={() => { const it = actionSheet; setActionSheet(null); void props.onToggleMute!(it.from_email, mutedSet.has(it.from_email.toLowerCase())); }}>
                  <Icon name="mute" size={16} /> {mutedSet.has(actionSheet.from_email.toLowerCase()) ? 'Unmute sender' : 'Mute sender notifications'}
                </button>
              )}
              {props.onFilterBySender && actionSheet.from_email && (
                <button className="pop-item" onClick={() => { const em = actionSheet.from_email; setActionSheet(null); props.onFilterBySender!(em); }}>
                  <Icon name="search" size={16} /> Find all from {actionSheet.from_email.split('@')[0]}
                </button>
              )}
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], actionSheet.is_read ? 'unread' : 'read'); setActionSheet(null); }}>
                <Icon name={actionSheet.is_read ? 'envelope' : 'envelopeOpen'} size={16} /> {actionSheet.is_read ? 'Mark as unread' : 'Mark as read'}
              </button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], actionSheet.is_starred ? 'unstar' : 'star'); setActionSheet(null); }}>
                <Icon name={actionSheet.is_starred ? 'starFilled' : 'star'} size={16} /> {actionSheet.is_starred ? 'Remove star' : 'Star'}
              </button>
              <button className="pop-item" onClick={() => { toggleSelect(actionSheet.id); setActionSheet(null); }}>
                <Icon name="check" size={16} /> {selected.has(actionSheet.id) ? 'Deselect email' : 'Select email'}
              </button>
              <button className="pop-item" onClick={() => { props.onAction([actionSheet.id], 'spam'); props.onToast('Reported as spam'); setActionSheet(null); }}>
                <Icon name="alert" size={16} /> Report spam
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      {ctxMenu && createPortal(
        <>
          <div className="ctx-backdrop" onClick={() => setCtxMenu(null)} onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }} />
          <div className="popover ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} role="menu" aria-label="Email options">
            <button className="pop-item ctx-spark" onClick={() => { const it = ctxMenu.item; setCtxMenu(null); openPeekPopup(it); void runPeekSummary(it); }}><Icon name="sparkles" size={15} /> Quick Peek & Summary</button>
            {props.onCreateTask && (
              <button className="pop-item" onClick={() => { const it = ctxMenu.item; setCtxMenu(null); void props.onCreateTask!(it); }}><Icon name="task" size={15} /> Turn into task</button>
            )}
            {props.onFilterBySender && ctxMenu.item.from_email && (
              <button className="pop-item" onClick={() => { const em = ctxMenu.item.from_email; setCtxMenu(null); props.onFilterBySender!(em); }}><Icon name="search" size={15} /> All from sender</button>
            )}
            <div className="pop-sep" />
            <button className="pop-item" onClick={() => { props.onOpen(ctxMenu.item); setCtxMenu(null); }}><Icon name="envelopeOpen" size={15} /> Open email</button>
            <button className="pop-item" onClick={() => { toggleSelect(ctxMenu.item.id); setCtxMenu(null); }}><Icon name="check" size={15} /> {selected.has(ctxMenu.item.id) ? 'Deselect' : 'Select'}</button>
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], ctxMenu.item.is_read ? 'unread' : 'read'); setCtxMenu(null); }}><Icon name={ctxMenu.item.is_read ? 'envelope' : 'envelopeOpen'} size={15} /> {ctxMenu.item.is_read ? 'Mark as unread' : 'Mark as read'}</button>
            <button className="pop-item" onClick={() => { props.onAction([ctxMenu.item.id], ctxMenu.item.is_starred ? 'unstar' : 'star'); setCtxMenu(null); }}><Icon name={ctxMenu.item.is_starred ? 'starFilled' : 'star'} size={15} /> {ctxMenu.item.is_starred ? 'Remove star' : 'Star'}</button>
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
