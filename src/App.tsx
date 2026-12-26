import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, errorMessage } from './api';
import { Avatar, Icon, Logo, Modal, Spinner, type IconName } from './ui';
import { AuthScreen } from './components/AuthScreen';
import { ConnectAccount } from './components/ConnectAccount';
import { Compose, type ComposeInitial } from './components/Compose';
import { MailPanel } from './components/MailPanel';
import { Reader } from './components/Reader';
import { MailLoader, SentCelebration, SplashScreen, type SentEvent } from './components/Animations';
import { CommandPalette, type PaletteCommand } from './components/CommandPalette';
import { AppLockScreen } from './components/AppLock';
import { ContactsView, DraftsView, ImportantHub, MeetingsView, OtpView, ScheduledView, TasksView } from './views/OrganizeViews';
import { AttachmentsView, InvoicesView, SweepView } from './views/PowerViews';
import { SettingsView } from './views/SettingsView';
import { enqueueOutbox, flushOutbox } from './lib/outbox';
import { EMPTY_SEARCH, type Account, type Address, type AppNotification, type Label, type LocalDraft, type MailItem, type MailListResponse, type SearchState, type Settings, type Summary, type ThreadMessage, type ThreadResponse, type User, type ViewState } from './types';
import { copyText, escapeHtml, fullDateTime, quoteBody, senderName, timeAgo } from './lib/format';
import { refreshPushSubscription } from './lib/push';

const MAIL_VIEWS = new Set(['inbox', 'starred', 'snoozed', 'important', 'sent', 'all', 'spam', 'trash', 'category', 'label', 'folder']);
const CATEGORIES: { id: string; label: string; icon: IconName; color: string }[] = [
  { id: 'primary', label: 'Primary', icon: 'inbox', color: '#1f5eff' },
  { id: 'work', label: 'Work', icon: 'task', color: '#0e9f6e' },
  { id: 'finance', label: 'Finance', icon: 'file', color: '#7c3aed' },
  { id: 'updates', label: 'Updates', icon: 'bell', color: '#0891b2' },
  { id: 'promotions', label: 'Promotions', icon: 'tag', color: '#d97706' },
  { id: 'social', label: 'Social', icon: 'users', color: '#db2777' },
];

interface Me {
  user: User;
  settings: Settings;
}

interface ToastItem {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}

function buildMailParams(view: ViewState, accountFilter: number | 'all', search: SearchState, page: number, limit: number): string {
  const p = new URLSearchParams();
  p.set('view', view.name === 'label' ? 'label' : view.name);
  p.set('page', String(page));
  p.set('limit', String(limit));
  if (accountFilter !== 'all') p.set('accountId', String(accountFilter));
  if (view.name === 'category' && view.param) p.set('category', view.param);
  if (view.name === 'label' && view.param) p.set('labelId', view.param);
  if (view.name === 'folder' && view.param) p.set('folder', view.param);
  if (search.q.trim()) p.set('q', search.q.trim());
  if (search.from.trim()) p.set('from', search.from.trim());
  if (search.to.trim()) p.set('to', search.to.trim());
  if (search.subject.trim()) p.set('subject', search.subject.trim());
  if (search.keyword.trim()) p.set('keyword', search.keyword.trim());
  if (search.dateFrom) p.set('dateFrom', search.dateFrom);
  if (search.dateTo) p.set('dateTo', search.dateTo);
  if (search.hasAttachment) p.set('hasAttachment', '1');
  if (search.unread) p.set('unread', search.unread);
  if (search.important) p.set('important', '1');
  if (search.starred) p.set('starred', '1');
  if (search.sort && search.sort !== 'newest') p.set('sort', search.sort);
  if (view.name !== 'label' && search.labelId) p.set('labelId', search.labelId);
  if (view.name !== 'category' && search.category) p.set('category', search.category);
  return p.toString();
}

function dedupeAddresses(list: Address[]): Address[] {
  const seen = new Set<string>();
  const out: Address[] = [];
  for (const a of list) {
    const e = (a.email || '').toLowerCase().trim();
    if (!e || seen.has(e)) continue;
    seen.add(e);
    out.push({ name: a.name || '', email: e });
  }
  return out;
}

function notifIcon(type: string): IconName {
  switch (type) {
    case 'otp': return 'key';
    case 'meeting': case 'reminder': return 'calendar';
    case 'task': case 'deadline': return 'task';
    case 'failure': case 'sync': return 'alert';
    case 'test': return 'bell';
    default: return 'mail';
  }
}

export default function App() {
  // ---------- boot / auth ----------
  const [booting, setBooting] = useState(true);
  const [hasUsers, setHasUsers] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const [sentEvent, setSentEvent] = useState<SentEvent | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [lockEnabled, setLockEnabled] = useState(false);
  const [locked, setLocked] = useState(false);
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [swipeRightAction, setSwipeRightAction] = useState<'archive' | 'trash' | 'read' | 'star'>(() => ((typeof localStorage !== 'undefined' && localStorage.getItem('apna_swipe_right')) as any) || 'archive');
  const [swipeLeftAction, setSwipeLeftAction] = useState<'archive' | 'trash' | 'read' | 'star'>(() => ((typeof localStorage !== 'undefined' && localStorage.getItem('apna_swipe_left')) as any) || 'trash');
  const lockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lockAutoMinRef = useRef<number>(15);
  const meRef = useRef<Me | null>(null);
  meRef.current = me;

  // ---------- core data ----------
  const [summary, setSummary] = useState<Summary | null>(null);
  const summaryRef = useRef<Summary | null>(null);
  summaryRef.current = summary;

  // ---------- navigation ----------
  const [view, setView] = useState<ViewState>({ name: 'inbox' });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [accountFilter, setAccountFilter] = useState<number | 'all'>('all');
  const accountRef = useRef(accountFilter);
  accountRef.current = accountFilter;
  const [search, setSearch] = useState<SearchState>(EMPTY_SEARCH);
  const searchRef = useRef(search);
  searchRef.current = search;
  const [qInput, setQInput] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [focusId, setFocusId] = useState<number | null>(null);
  const [settingsTab, setSettingsTab] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);

  // ---------- list ----------
  const [messages, setMessages] = useState<MailItem[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const pageRef = useRef(1);
  const listReqId = useRef(0);
  const [refreshTick, setRefreshTick] = useState(0);

  // ---------- reader ----------
  const [thread, setThread] = useState<ThreadResponse | null>(null);
  const threadRef = useRef<ThreadResponse | null>(null);
  threadRef.current = thread;
  const [threadLoading, setThreadLoading] = useState(false);

  // ---------- overlays ----------
  const [compose, setCompose] = useState<{ key: number; initial: ComposeInitial } | null>(null);
  const composeKeyRef = useRef(0);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectDomainId, setConnectDomainId] = useState<number | null>(null);
  const openConnect = useCallback((domainId?: number) => {
    setConnectDomainId(domainId ?? null);
    setConnectOpen(true);
  }, []);
  const [helpOpen, setHelpOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<any>(null);
  const isIos = useMemo(() => /iphone|ipad|ipod/i.test(navigator.userAgent), []);
  const isStandalone = useMemo(() => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as any).standalone === true, []);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [notifOpen, setNotifOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [notifUnread, setNotifUnread] = useState(0);
  const [contactsMini, setContactsMini] = useState<{ name: string; email: string }[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastId = useRef(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const accounts = summary?.accounts || [];
  const settings = me?.settings;

  // ---------- toasts ----------
  const toast = useCallback((text: string, tone: ToastItem['tone'] = 'info') => {
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  // ---------- loaders ----------
  const loadSummary = useCallback(async () => {
    try {
      const s = await api<Summary>('/api/summary');
      setSummary(s);
    } catch { /* offline: keep cached summary */ }
  }, []);

  const loadNotifications = useCallback(async () => {
    try {
      const r = await api<{ notifications: AppNotification[]; unread: number }>('/api/notifications');
      setNotifications(r.notifications);
      setNotifUnread(r.unread);
    } catch { /* ignore */ }
  }, []);

  const loadList = useCallback(async (opts: { append?: boolean; silent?: boolean } = {}) => {
    if (!meRef.current) return;
    const pageSize = Math.max(10, Math.min(200, Number(meRef.current.settings.pageSize) || 50));
    const page = opts.append ? pageRef.current + 1 : 1;
    const reqId = ++listReqId.current;
    if (opts.append) setLoadingMore(true);
    else if (!opts.silent) setLoading(true);
    try {
      const data = await api<MailListResponse>(`/api/mail?${buildMailParams(viewRef.current, accountRef.current, searchRef.current, page, pageSize)}`);
      if (reqId !== listReqId.current) return;
      pageRef.current = page;
      if (opts.append) {
        setMessages((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          return [...prev, ...data.messages.filter((m) => !seen.has(m.id))];
        });
      } else {
        setMessages(data.messages);
        if (!opts.silent) setSelected(new Set());
      }
      setTotal(data.total);
      setHasMore(data.hasMore);
    } catch (e) {
      if (!opts.silent) toast(errorMessage(e), 'error');
    } finally {
      if (reqId === listReqId.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [toast]);

  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadAll = useCallback(async (silent = true) => {
    await Promise.all([loadSummary(), loadList({ silent }), loadNotifications()]);
    setRefreshTick((t) => t + 1);
  }, [loadSummary, loadList, loadNotifications]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void reloadAll(true);
    }, 500);
  }, [reloadAll]);

  const loadContactsMini = useCallback(async () => {
    try {
      const r = await api<{ contacts: { name: string; email: string }[] }>('/api/contacts?q=');
      setContactsMini(r.contacts.map((c) => ({ name: c.name, email: c.email })).slice(0, 500));
    } catch { /* ignore */ }
  }, []);

  // ---------- boot ----------
  useEffect(() => {
    (async () => {
      try {
        const res = await api<any>('/api/auth/me');
        setHasUsers(!!res.hasUsers);
        if (res.user) setMe({ user: res.user, settings: res.settings });
      } catch { /* show auth screen */ } finally {
        setBooting(false);
      }
    })();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').then(() => refreshPushSubscription()).catch(() => {});
      navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
        if (e.data?.type === 'navigate' && typeof e.data.url === 'string') {
          const u = new URL(e.data.url, location.origin);
          const id = Number(u.searchParams.get('open'));
          if (id > 0) void openEmailByIdRef.current?.(id);
          else if (u.searchParams.get('view')) applyLinkRef.current?.(u.href);
        }
      });
    }
    const onBip = (e: Event) => { e.preventDefault(); setInstallPrompt(e); };
    window.addEventListener('beforeinstallprompt', onBip);
    return () => window.removeEventListener('beforeinstallprompt', onBip);
  }, []);

  // Load everything when signed in, then listen for real-time events.
  useEffect(() => {
    if (!me) return;
    void reloadAll(true);
    const es = new EventSource('/api/events');
    es.onmessage = (e) => {
      let ev: any;
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === 'notification' && ev.notification) {
        setNotifications((prev) => (prev.some((n) => n.id === ev.notification.id) ? prev : [ev.notification, ...prev].slice(0, 60)));
        setNotifUnread((c) => c + 1);
      } else if (ev.type === 'refresh' || ev.type === 'mail-updated' || ev.type === 'folders-updated') {
        scheduleRefresh();
      } else if (ev.type === 'accounts-updated' || ev.type === 'domains-updated') {
        void loadSummary();
        setRefreshTick((t) => t + 1);
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') scheduleRefresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    const poll = setInterval(() => { if (document.visibilityState === 'visible') scheduleRefresh(); }, 90_000);
    return () => {
      es.close();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
      clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.user.id]);

  // Reload the list when the view, account filter or search changes.
  useEffect(() => {
    if (!me) return;
    const t = setTimeout(() => { void loadList(); }, 200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, accountFilter, search, me?.user.id]);

  // Theme
  useEffect(() => {
    const theme = settings?.theme || 'system';
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const resolved = theme === 'dark' || (theme === 'system' && mq.matches) ? 'dark' : 'light';
      document.documentElement.dataset.theme = resolved;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', resolved === 'dark' ? '#080a0f' : '#1a73e8');
    };
    apply();
    if (theme === 'system') {
      mq.addEventListener('change', apply);
      return () => mq.removeEventListener('change', apply);
    }
  }, [settings?.theme]);

  // ---------- deep links ----------
  const openEmailByIdRef = useRef<((id: number) => Promise<void>) | null>(null);
  const applyLinkRef = useRef<((url: string) => void) | null>(null);
  const deepLinkDone = useRef(false);

  const go = useCallback((name: string, extra: { param?: string; title?: string } = {}) => {
    const labels = summaryRef.current?.labels || [];
    let title = extra.title;
    if (!title && name === 'label' && extra.param) title = labels.find((l) => String(l.id) === String(extra.param))?.name;
    if (!title && name === 'category' && extra.param) title = CATEGORIES.find((c) => c.id === extra.param)?.label;
    if (name === 'all' && !extra.title) setAccountFilter('all');
    setView({ name, ...(extra.param !== undefined ? { param: extra.param } : {}), ...(title ? { title } : {}) });
    setSearch(EMPTY_SEARCH);
    setQInput('');
    setFiltersOpen(false);
    setThread(null);
    setNotifOpen(false);
    setProfileOpen(false);
    setNavOpen(false);
  }, []);

  const applyLink = useCallback((url: string) => {
    let u: URL;
    try { u = new URL(url, window.location.origin); } catch { return; }
    const p = u.searchParams;
    setNotifOpen(false); setProfileOpen(false); setNavOpen(false);
    const openId = Number(p.get('open'));
    if (openId > 0) { void openEmailByIdRef.current?.(openId); return; }
    const v = p.get('view');
    if (v) {
      const focus = Number(p.get('focus'));
      setFocusId(focus > 0 ? focus : null);
      if (v === 'settings') { setSettingsTab(p.get('tab')); go('settings'); return; }
      if (v === 'thread') {
        const tid = p.get('thread') || p.get('threadId') || '';
        if (tid) { setView({ name: 'inbox' }); setThread(null); void openThreadRef.current?.(tid, Number(p.get('tacc')) || 0); return; }
      }
      go(v, { param: p.get('param') || undefined, title: p.get('title') || undefined });
    }
  }, [go]);

  const openThreadRef = useRef<((threadId: string, accountId: number) => Promise<void>) | null>(null);
  applyLinkRef.current = applyLink;

  // Keep the URL shareable and refresh-safe.
  useEffect(() => {
    if (!me) return;
    const p = new URLSearchParams();
    if (view.name !== 'inbox' || view.param) {
      p.set('view', view.name);
      if (view.param) p.set('param', view.param);
      if (view.title) p.set('title', view.title);
    }
    if (accountFilter !== 'all') p.set('account', String(accountFilter));
    if (thread) { p.set('thread', thread.threadId); p.set('tacc', String(thread.accountId)); }
    const qs = p.toString();
    history.replaceState(null, '', qs ? `/?${qs}` : '/');
  }, [me, view, accountFilter, thread]);

  useEffect(() => {
    if (!me || deepLinkDone.current) return;
    deepLinkDone.current = true;
    const p = new URLSearchParams(window.location.search);
    if (p.get('account') && Number(p.get('account')) > 0) setAccountFilter(Number(p.get('account')));
    applyLink(window.location.href);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me]);

  // Handle Web Share Target payloads (/?share=1) stored by service worker.
  useEffect(() => {
    if (!me || !summary?.accounts.length) return;
    const p = new URLSearchParams(window.location.search);
    if (p.get('share') !== '1') return;
    (async () => {
      try {
        const cache = await window.caches?.open('apna-gmail-share-v1');
        const res = await cache?.match('/__apna_shared__');
        if (!res) return;
        const payload = await res.json();
        await cache?.delete('/__apna_shared__');
        const parts: string[] = [];
        if (payload.text) parts.push(escapeHtml(String(payload.text)).replace(/\n/g, '<br>'));
        if (payload.url) {
          const safeUrl = /^https?:\/\//i.test(payload.url) ? payload.url : '';
          if (safeUrl) parts.push(`<a href="${escapeHtml(safeUrl)}">${escapeHtml(safeUrl)}</a>`);
          else parts.push(escapeHtml(String(payload.url)));
        }
        openCompose({
          mode: 'new',
          subject: String(payload.title || ''),
          bodyHtml: `<p>${parts.join('<br><br>') || '<br>'}</p>`,
          attachments: Array.isArray(payload.files) ? payload.files : [],
        });
        toast('Shared content loaded into composer', 'success');
      } catch {
        /* ignore malformed share data */
      } finally {
        history.replaceState(null, '', '/');
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.user.id, summary?.accounts.length]);

  // ---------- actions ----------
  const applyOptimistic = useCallback((ids: number[], action: string) => {
    const idSet = new Set(ids);
    setMessages((prev) => {
      if (['archive', 'trash', 'spam', 'delete', 'snooze', 'move'].includes(action)) return prev.filter((m) => !idSet.has(m.id) || (viewRef.current.name === 'moved' ? true : false));
      return prev.map((m) => {
        if (!idSet.has(m.id)) return m;
        if (action === 'read' || action === 'unread') return { ...m, is_read: action === 'read' ? 1 : 0, thread_unread: action === 'read' ? 0 : Math.max(1, m.thread_unread) };
        if (action === 'star' || action === 'unstar') return { ...m, is_starred: action === 'star' ? 1 : 0, thread_starred: action === 'star' ? 1 : 0 };
        if (action === 'important' || action === 'unimportant') return { ...m, is_important: action === 'important' ? 1 : 0, thread_important: action === 'important' ? 1 : 0 };
        return m;
      });
    });
    setThread((prev) => prev ? {
      ...prev,
      messages: prev.messages.map((m) => {
        if (!idSet.has(m.id)) return m;
        if (action === 'read') return { ...m, is_read: 1 };
        if (action === 'unread') return { ...m, is_read: 0 };
        if (action === 'star') return { ...m, is_starred: 1 };
        if (action === 'unstar') return { ...m, is_starred: 0 };
        if (action === 'important') return { ...m, is_important: 1 };
        if (action === 'unimportant') return { ...m, is_important: 0 };
        return m;
      }),
    } : prev);
  }, []);

  const act = useCallback(async (ids: number[], action: string, value?: string) => {
    if (!ids.length) return;
    applyOptimistic(ids, action);
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueOutbox({ path: '/api/mail/action', method: 'POST', body: { ids, action, value }, label: `${action} (${ids.length})` });
      toast('Saved offline — will sync automatically when online', 'info');
      return;
    }
    try {
      await api('/api/mail/action', { body: { ids, action, value } });
      if (['archive', 'trash', 'spam', 'delete', 'snooze', 'move', 'inbox'].includes(action) && threadRef.current) {
        const remaining = threadRef.current.messages.some((m) => !ids.includes(m.id));
        if (!remaining) setThread(null);
      }
      scheduleRefresh();
    } catch (e) {
      toast(errorMessage(e), 'error');
      void loadList({ silent: true });
      void loadSummary();
      throw e;
    }
  }, [applyOptimistic, scheduleRefresh, toast, loadList, loadSummary]);

  const openThread = useCallback(async (threadId: string, accountId: number) => {
    setThreadLoading(true);
    try {
      const res = await api<ThreadResponse>(`/api/mail/thread/${encodeURIComponent(threadId)}${accountId ? `?accountId=${accountId}` : ''}`);
      setThread(res);
      const unread = res.messages.filter((m) => !m.is_read).map((m) => m.id);
      if (unread.length) {
        setMessages((prev) => prev.map((m) => (m.thread_id === res.threadId && m.account_id === res.accountId ? { ...m, is_read: 1, thread_unread: 0 } : m)));
        act(unread, 'read').catch(() => {});
      }
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setThreadLoading(false);
    }
  }, [act, toast]);
  openThreadRef.current = openThread;

  const openEmailById = useCallback(async (id: number) => {
    try {
      const res = await api<{ message: ThreadMessage }>(`/api/mail/message/${id}`);
      const m = res.message;
      if (!MAIL_VIEWS.has(viewRef.current.name)) setView({ name: 'inbox' });
      await openThread(m.thread_id, m.account_id);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }, [openThread, toast]);
  openEmailByIdRef.current = openEmailById;

  // ---------- labels / otp ----------
  const createLabel = useCallback(async (name: string): Promise<Label | null> => {
    try {
      const r = await api<{ label: Label }>('/api/labels', { body: { name } });
      await loadSummary();
      toast(`Label "${name}" created`);
      return r.label;
    } catch (e) { toast(errorMessage(e), 'error'); return null; }
  }, [loadSummary, toast]);

  const toggleLabel = useCallback(async (ids: number[], labelId: number, add: boolean) => {
    try {
      await api('/api/mail/labels', { body: { ids, labelId, add } });
      setThread((prev) => prev ? { ...prev, messages: prev.messages.map((m) => ids.includes(m.id) ? { ...m, labels: add ? Array.from(new Set([...m.labels, labelId])) : m.labels.filter((l) => l !== labelId) } : m) } : prev);
      scheduleRefresh();
      toast(add ? 'Label added' : 'Label removed');
    } catch (e) { toast(errorMessage(e), 'error'); throw e; }
  }, [scheduleRefresh, toast]);

  const copyOtp = useCallback(async (item: MailItem) => {
    if (!item.otp_code) return;
    const ok = await copyText(item.otp_code);
    if (ok) {
      toast(`OTP ${item.otp_code} copied`, 'success');
      if (!item.is_read) act([item.id], 'read').catch(() => {});
    } else {
      toast('Could not copy automatically. Open the email to copy the code.', 'error');
    }
  }, [act, toast]);

  // ---------- compose ----------
  const openCompose = useCallback((opts: Partial<ComposeInitial> = {}) => {
    const accs = summaryRef.current?.accounts || [];
    if (!accs.length) { setConnectOpen(true); return; }
    const wanted = opts.accountId || (accountRef.current !== 'all' ? Number(accountRef.current) : accs[0].id);
    const acc = accs.find((a) => a.id === wanted) || accs[0];
    const mode = opts.mode || 'new';
    const initial: ComposeInitial = {
      id: opts.id,
      accountId: acc.id,
      mode,
      to: opts.to || [],
      cc: opts.cc || [],
      bcc: opts.bcc || [],
      subject: opts.subject || '',
      bodyHtml: opts.bodyHtml ?? `<p><br></p>${mode === 'new' ? (acc.signatureHtml || '') : ''}`,
      attachments: opts.attachments || [],
      inReplyTo: opts.inReplyTo,
      references: opts.references,
      messageId: opts.messageId ?? null,
    };
    composeKeyRef.current += 1;
    setCompose({ key: composeKeyRef.current, initial });
    void loadContactsMini();
  }, [loadContactsMini]);

  const handleReply = useCallback((msg: ThreadMessage, mode: 'reply' | 'reply_all' | 'forward', presetText?: string) => {
    const accs = summaryRef.current?.accounts || [];
    if (!accs.length) { setConnectOpen(true); return; }
    const acc = accs.find((a) => a.id === msg.account_id) || accs[0];
    const own = acc.email.toLowerCase();
    const sig = acc.signatureHtml || '';
    const fromAddr: Address = { name: msg.from_name, email: msg.from_email };
    const isFromMe = msg.from_email.toLowerCase() === own;
    const notMe = (a: Address) => a.email.toLowerCase() !== own;
    let to: Address[] = [];
    let cc: Address[] = [];
    if (mode === 'reply') {
      to = isFromMe ? dedupeAddresses(msg.to.filter(notMe)) : [fromAddr];
    } else if (mode === 'reply_all') {
      const primary = isFromMe ? msg.to.filter(notMe) : [fromAddr];
      to = dedupeAddresses(primary);
      cc = dedupeAddresses([...msg.to, ...msg.cc].filter(notMe)).filter((a) => !to.some((t) => t.email === a.email));
    }
    let subject = msg.subject || '';
    if (mode === 'forward') { if (!/^fwd?:/i.test(subject)) subject = `Fwd: ${subject}`; }
    else if (!/^re:/i.test(subject)) subject = `Re: ${subject}`;
    const original = msg.body_html
      ? msg.body_html
      : `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(msg.body_text || '')}</pre>`;
    const leadHtml = presetText ? `<p>${escapeHtml(presetText)}</p><p><br></p>` : '<p><br></p>';
    let bodyHtml: string;
    if (mode === 'forward') {
      bodyHtml = `${leadHtml}${sig}<br><div style="border-left:2px solid #c7d2e5;padding-left:12px;color:#5b6472">---------- Forwarded message ----------<br>From: ${escapeHtml(fromAddr.name ? `${fromAddr.name} <${fromAddr.email}>` : fromAddr.email)}<br>Date: ${escapeHtml(fullDateTime(msg.date))}<br>Subject: ${escapeHtml(msg.subject)}<br>To: ${escapeHtml(msg.to.map((t) => t.email).join(', '))}<br><br>${original}</div>`;
    } else {
      bodyHtml = `${leadHtml}${sig}${quoteBody(msg)}`;
    }
    const references = mode === 'forward' ? undefined : [...(msg.references || []), msg.message_id].filter(Boolean).slice(-20);
    openCompose({ accountId: acc.id, mode, to, cc, bcc: [], subject, bodyHtml, inReplyTo: mode === 'forward' ? undefined : msg.message_id, references, messageId: msg.id });
  }, [openCompose]);

  const createTaskFromEmail = useCallback(async (item: { id: number; account_id: number; subject: string; snippet?: string; from_name?: string; from_email?: string }) => {
    try {
      const title = (item.subject || 'Follow up on email').slice(0, 140);
      const from = item.from_name || item.from_email || '';
      const desc = `${from ? `From: ${from}\n` : ''}${item.snippet || ''}`.slice(0, 800);
      await api('/api/tasks', { body: { accountId: item.account_id, messageId: item.id, title, description: desc, priority: 'normal' } });
      void loadSummary();
      toast('Added to Tasks', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  }, [loadSummary, toast]);

  const filterBySender = useCallback((email: string) => {
    setView({ name: 'search', title: `From: ${email}` });
    setQInput(email);
    setSearch({ ...EMPTY_SEARCH, from: email });
  }, []);

  const toggleVip = useCallback(async (email: string, name: string, isVip: boolean) => {
    try {
      if (isVip) await api(`/api/vip?email=${encodeURIComponent(email)}`, { method: 'DELETE' });
      else await api('/api/vip', { body: { email, name } });
      await loadSummary();
      toast(isVip ? 'Removed from VIP' : `${name || email} marked as VIP`, 'success');
    } catch (e) { toast(errorMessage(e), 'error'); }
  }, [loadSummary, toast]);

  const toggleMute = useCallback(async (email: string, isMuted: boolean) => {
    try {
      if (isMuted) await api(`/api/muted?email=${encodeURIComponent(email)}`, { method: 'DELETE' });
      else await api('/api/muted', { body: { email } });
      await loadSummary();
      toast(isMuted ? 'Sender unmuted' : 'Sender muted (no notifications)', 'success');
    } catch (e) { toast(errorMessage(e), 'error'); }
  }, [loadSummary, toast]);

  const scheduleFollowUp = useCallback(async (item: { id: number; account_id: number; thread_id: string; subject: string; from_email: string }, days: number) => {
    try {
      const remindAt = new Date(Date.now() + days * 86400_000).toISOString();
      await api('/api/follow-ups', { body: { messageId: item.id, accountId: item.account_id, threadId: item.thread_id, subject: item.subject, recipient: item.from_email, remindAt } });
      void loadSummary();
      toast(`Follow-up reminder set for ${days} day${days === 1 ? '' : 's'}`, 'success');
    } catch (e) { toast(errorMessage(e), 'error'); }
  }, [loadSummary, toast]);

  // Global Command Palette shortcut (Ctrl+K / Cmd+K)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Load App Lock status & auto-lock on inactivity
  useEffect(() => {
    if (!me) return;
    api<{ enabled: boolean; autoMinutes: number }>('/api/lock/status')
      .then((s) => {
        setLockEnabled(s.enabled);
        lockAutoMinRef.current = s.autoMinutes || 15;
      })
      .catch(() => {});
  }, [me, view.name]);

  useEffect(() => {
    if (!lockEnabled || locked) return;
    const reset = () => {
      if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
      lockTimerRef.current = setTimeout(() => setLocked(true), lockAutoMinRef.current * 60_000);
    };
    reset();
    window.addEventListener('pointerdown', reset, { passive: true });
    window.addEventListener('keydown', reset, { passive: true });
    return () => {
      if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
      window.removeEventListener('pointerdown', reset);
      window.removeEventListener('keydown', reset);
    };
  }, [lockEnabled, locked]);

  // Listen for custom swipe preference changes & offline/online outbox flushing
  useEffect(() => {
    const syncSwipe = () => {
      setSwipeRightAction(((localStorage.getItem('apna_swipe_right') as any) || 'archive'));
      setSwipeLeftAction(((localStorage.getItem('apna_swipe_left') as any) || 'trash'));
    };
    const onOnline = () => {
      setIsOnline(true);
      void flushOutbox().then((n) => {
        if (n > 0) {
          toast(`Synced ${n} offline change${n === 1 ? '' : 's'}`, 'success');
          void reloadAll(true);
        }
      });
    };
    const onOffline = () => setIsOnline(false);
    window.addEventListener('apna-swipe-changed', syncSwipe);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('apna-swipe-changed', syncSwipe);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [toast]);

  const openDraft = useCallback((d: LocalDraft) => {
    openCompose({
      id: d.id ? Number(d.id) : undefined, accountId: d.accountId, mode: d.mode, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, bodyHtml: d.bodyHtml,
      attachments: d.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
      messageId: d.messageId,
    });
  }, [openCompose]);

  const onComposeSent = useCallback((result: any, wasScheduled: boolean) => {
    setCompose(null);
    if (wasScheduled) {
      setSentEvent({ id: Date.now(), title: 'Email scheduled!', subtitle: `Sending ${fullDateTime(result.sendAt)}`, scheduled: true });
    } else if (result.rejected?.length) {
      toast(`Sent, but these recipients were rejected: ${result.rejected.join(', ')}`, 'error');
    } else {
      setSentEvent({ id: Date.now(), title: 'Email sent!', subtitle: 'Delivered via your mailbox' });
    }
    setRefreshTick((t) => t + 1);
    void loadSummary();
    void loadList({ silent: true });
  }, [toast, loadSummary, loadList]);

  // ---------- settings ----------
  const updateSettings = useCallback(async (patch: Record<string, any>) => {
    const res = await api<{ settings: Settings }>('/api/settings', { method: 'PUT', body: patch });
    setMe((prev) => prev ? {
      ...prev,
      settings: res.settings,
      user: { ...prev.user, timezone: patch.timezone || prev.user.timezone, name: patch.name || prev.user.name },
    } : prev);
  }, []);

  const logout = useCallback(async () => {
    try { await api('/api/auth/logout', { body: {} }); } catch { /* ignore */ }
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      reg?.active?.postMessage({ type: 'CLEAR_PRIVATE_CACHE' });
      const keys = await window.caches?.keys();
      if (keys) await Promise.all(keys.filter((k) => k.startsWith('apna-gmail-mail')).map((k) => window.caches.delete(k)));
    } catch { /* ignore */ }
    window.location.href = '/';
  }, []);

  // ---------- notifications ----------
  const openNotification = useCallback(async (n: AppNotification) => {
    if (!n.is_read) {
      setNotifications((prev) => prev.map((x) => (x.id === n.id ? { ...x, is_read: 1 } : x)));
      setNotifUnread((c) => Math.max(0, c - 1));
      api('/api/notifications/read', { body: { ids: [n.id] } }).catch(() => {});
    }
    setNotifOpen(false);
    if (n.link) applyLink(n.link);
  }, [applyLink]);

  const markAllRead = useCallback(async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: 1 })));
    setNotifUnread(0);
    try { await api('/api/notifications/read', { body: {} }); } catch { /* ignore */ }
  }, []);

  // ---------- global keyboard shortcuts ----------
  useEffect(() => {
    if (!me) return;
    let gAt = 0;
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector('.modal-overlay, .compose-overlay')) return;
      const key = e.key;
      if (key === 'g') { gAt = Date.now(); return; }
      if (gAt && Date.now() - gAt < 1500) {
        gAt = 0;
        if (key === 'i') { e.preventDefault(); go('inbox'); return; }
        if (key === 's') { e.preventDefault(); go('starred'); return; }
        if (key === 't') { e.preventDefault(); go('sent'); return; }
        if (key === 'd') { e.preventDefault(); go('drafts'); return; }
        if (key === 'a') { e.preventDefault(); go('all'); return; }
        if (key === 'm') { e.preventDefault(); go('meetings'); return; }
        if (key === 'k') { e.preventDefault(); go('tasks'); return; }
      }
      if (key === 'c') { e.preventDefault(); openCompose(); }
      else if (key === '/') { e.preventDefault(); searchInputRef.current?.focus(); }
      else if (key === '?') { e.preventDefault(); setShortcutsOpen(true); }
      else if (key === 'u') { if (threadRef.current) { e.preventDefault(); setThread(null); } }
      else if (key === 'r' || key === 'f') {
        const th = threadRef.current;
        if (th) {
          const lastMsg = th.messages[th.messages.length - 1];
          if (lastMsg) { e.preventDefault(); handleReply(lastMsg, key === 'r' ? 'reply' : 'forward'); }
        }
      }
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [me, go, openCompose, handleReply]);

  // ---------- search ----------
  const activeFilterCount = useMemo(() => {
    let n = 0;
    for (const k of ['from', 'to', 'subject', 'keyword', 'dateFrom', 'dateTo', 'labelId', 'category', 'unread'] as const) if ((search[k] as string).trim()) n++;
    if (search.hasAttachment) n++;
    if (search.important) n++;
    if (search.starred) n++;
    return n;
  }, [search]);

  function submitSearch(e: React.FormEvent) {
    e.preventDefault();
    const q = qInput.trim();
    if (!q && activeFilterCount === 0) return;
    setThread(null);
    setView({ name: 'all', title: 'Search results' });
    setSearch((prev) => ({ ...prev, q }));
  }

  function onSearchChange(patch: Partial<SearchState>) {
    setThread(null);
    setSearch((prev) => ({ ...prev, ...patch }));
    if (!MAIL_VIEWS.has(view.name) || view.name === 'inbox' && view.title !== 'Search results') {
      // Filters applied from another section: search across all mail.
      if (!MAIL_VIEWS.has(view.name)) setView({ name: 'all', title: 'Search results' });
    }
  }

  function clearSearch() {
    setQInput('');
    setSearch(EMPTY_SEARCH);
    if (view.name === 'all' && view.title === 'Search results') { setView({ name: 'inbox' }); }
  }

  function selectAccount(id: number | 'all') {
    setAccountFilter(id);
    setProfileOpen(false);
    setNavOpen(false);
    if (!MAIL_VIEWS.has(view.name)) go('inbox');
  }

  const isMailView = MAIL_VIEWS.has(view.name);
  const counts = summary?.counts;

  // ---------- render ----------
  if (booting) {
    return <SplashScreen ready={false} />;
  }

  if (!me || !settings) {
    return (
      <>
        <SplashScreen ready />
        <AuthScreen hasUsers={hasUsers} onAuthed={(data) => setMe({ user: data.user, settings: data.settings })} />
      </>
    );
  }

  const onConnected = (account: Account) => {
    setConnectOpen(false);
    void loadSummary();
    setRefreshTick((t) => t + 1);
    toast(`${account.email} connected. Fetching your emails…`, 'success');
    setTimeout(() => { void reloadAll(true); }, 1500);
  };

  const readerAction = async (ids: number[], action: string, value?: string) => { await act(ids, action, value); };

  const navItems: { name: string; label: string; icon: IconName; count?: number; tone?: string }[] = [
    { name: 'inbox', label: 'Inbox', icon: 'inbox', count: counts?.inboxUnread },
    { name: 'starred', label: 'Starred', icon: 'star' },
    { name: 'snoozed', label: 'Snoozed', icon: 'clock', count: counts?.snoozed },
    { name: 'important', label: 'Important', icon: 'tag', count: counts?.important },
    { name: 'sent', label: 'Sent', icon: 'send' },
  ];
  const navItems2: { name: string; label: string; icon: IconName; count?: number }[] = [
    { name: 'drafts', label: 'Drafts', icon: 'file', count: counts?.drafts },
    { name: 'scheduled', label: 'Scheduled', icon: 'schedule', count: counts?.scheduled },
    { name: 'all', label: 'All Mail', icon: 'mail', count: counts?.allMail },
    { name: 'spam', label: 'Spam', icon: 'alert', count: counts?.spam },
    { name: 'trash', label: 'Trash', icon: 'trash' },
  ];

  return (
    <div className="app">
      <div className="ambient-orbs" aria-hidden="true"><span className="ambient-orb orb-a" /><span className="ambient-orb orb-b" /></div>
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} />}
      <aside className={`sidebar ${navOpen ? 'open' : ''}`}>
        <button className="btn btn-primary compose-btn" onClick={() => { setNavOpen(false); openCompose(); }}>
          <Icon name="compose" size={18} /> Compose
        </button>
        <nav className="nav" aria-label="Mail folders">
          {navItems.map((it) => (
            <button key={it.name} className={`nav-item ${view.name === it.name ? 'active' : ''}`} onClick={() => go(it.name)}>
              <Icon name={it.icon} size={19} /> <span className="nav-label">{it.label}</span>
              {!!it.count && it.count > 0 && <span className="nav-count">{it.count}</span>}
            </button>
          ))}
          <button className={`nav-item ${view.name === 'otp' ? 'active' : ''}`} onClick={() => go('otp')}>
            <Icon name="key" size={19} /> <span className="nav-label">Verification codes</span>
            {!!counts?.otpUnread && <span className="nav-count accent">{counts.otpUnread}</span>}
          </button>
          {navItems2.map((it) => (
            <button key={it.name} className={`nav-item ${view.name === it.name ? 'active' : ''}`} onClick={() => go(it.name)}>
              <Icon name={it.icon} size={19} /> <span className="nav-label">{it.label}</span>
              {!!it.count && it.count > 0 && <span className="nav-count">{it.count}</span>}
            </button>
          ))}
        </nav>

        <div className="nav-section">
          <div className="nav-heading">Categories</div>
          {CATEGORIES.map((c) => (
            <button key={c.id} className={`nav-item sub ${view.name === 'category' && view.param === c.id ? 'active' : ''}`} onClick={() => go('category', { param: c.id, title: c.label })}>
              <span className="nav-glyph" style={{ color: c.color }}><Icon name={c.icon} size={17} /></span> <span className="nav-label">{c.label}</span>
            </button>
          ))}
        </div>

        <div className="nav-section">
          <div className="nav-heading">Labels <button className="icon-btn tiny-btn" title="Create label" aria-label="Create label" onClick={async () => {
            const name = window.prompt('New label name');
            if (name && name.trim()) await createLabel(name.trim());
          }}><Icon name="plus" size={15} /></button></div>
          {(summary?.labels || []).length === 0 && <div className="nav-empty">No labels yet</div>}
          {(summary?.labels || []).map((l) => (
            <button key={l.id} className={`nav-item sub ${view.name === 'label' && view.param === String(l.id) ? 'active' : ''}`} onClick={() => go('label', { param: String(l.id), title: l.name })}>
              <span className="label-dot" style={{ background: l.color }} /> <span className="nav-label">{l.name}</span>
            </button>
          ))}
        </div>

        <div className="nav-section">
          <div className="nav-heading">Workspace</div>
          <button className={`nav-item sub ${view.name === 'hub' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('hub'); }}>
            <span className="nav-glyph"><Icon name="flame" size={17} /></span><span className="nav-label">Important overview</span>
          </button>
          <button className={`nav-item sub ${view.name === 'tasks' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('tasks'); }}>
            <span className="nav-glyph"><Icon name="task" size={17} /></span><span className="nav-label">Tasks</span>
            {!!counts?.tasksOpen && <span className="nav-count">{counts.tasksOpen}</span>}
          </button>
          <button className={`nav-item sub ${view.name === 'meetings' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('meetings'); }}>
            <span className="nav-glyph"><Icon name="calendar" size={17} /></span><span className="nav-label">Meetings</span>
            {!!(counts?.meetingsSuggested) && <span className="nav-count accent">{counts.meetingsSuggested}</span>}
          </button>
          <button className={`nav-item sub ${view.name === 'contacts' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('contacts'); }}>
            <span className="nav-glyph"><Icon name="users" size={17} /></span><span className="nav-label">Contacts</span>
          </button>
          <button className={`nav-item sub ${view.name === 'attachments' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('attachments'); }}>
            <span className="nav-glyph"><Icon name="paperclip" size={17} /></span><span className="nav-label">Attachments</span>
          </button>
          <button className={`nav-item sub ${view.name === 'invoices' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('invoices'); }}>
            <span className="nav-glyph"><Icon name="file" size={17} /></span><span className="nav-label">Invoices &amp; Receipts</span>
          </button>
          <button className={`nav-item sub ${view.name === 'sweep' ? 'active' : ''}`} onClick={() => { setFocusId(null); go('sweep'); }}>
            <span className="nav-glyph"><Icon name="trash" size={17} /></span><span className="nav-label">Cleanup &amp; Sweep</span>
          </button>
        </div>

        <div className="nav-section">
          <div className="nav-heading">Accounts <button className="icon-btn tiny-btn" title="Add account" aria-label="Add account" onClick={() => { setNavOpen(false); setConnectOpen(true); }}><Icon name="plus" size={15} /></button></div>
          <button className={`nav-item sub ${accountFilter === 'all' ? 'active' : ''}`} onClick={() => selectAccount('all')}>
            <Icon name="inbox" size={17} /> <span className="nav-label">All accounts (unified)</span>
          </button>
          {accounts.map((a) => (
            <button key={a.id} className={`nav-item sub acct-nav ${accountFilter === a.id ? 'active' : ''}`} onClick={() => selectAccount(a.id)} title={`${a.email} · ${a.status}`}>
              <span className={`acct-dot ${a.status === 'connected' ? '' : 'warn'}`} style={{ background: a.color }} />
              <span className="nav-label">{a.email}</span>
            </button>
          ))}
          {accounts.filter((a) => a.status !== 'connected').map((a) => (
            <button key={`st-${a.id}`} className="acct-status" onClick={() => go('settings')} title={a.statusMessage || a.status}>
              <Icon name="alert" size={13} /> {a.email}: {a.status === 'offline' ? 'offline, retrying' : a.status === 'error' ? 'needs reconnect' : a.status}
            </button>
          ))}
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="icon-btn menu-btn" onClick={() => setNavOpen(true)} aria-label="Open folders"><Icon name="menu" /></button>
          <button className="logo-btn" onClick={() => go('inbox')} aria-label="Apna Gmail — go to inbox"><Logo size={34} /></button>
          <form className="topsearch" onSubmit={submitSearch} role="search">
            <Icon name="search" size={19} />
            <input
              ref={searchInputRef}
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              placeholder="Search all mail — try from:hostinger has:attachment is:unread"
              aria-label="Search mail"
              autoComplete="off"
            />
            {qInput && <button type="button" className="icon-btn" onClick={clearSearch} aria-label="Clear search"><Icon name="close" size={17} /></button>}
            <button
              type="button"
              className={`icon-btn filter-btn ${filtersOpen || activeFilterCount > 0 ? 'active' : ''}`}
              title="Advanced search filters"
              aria-label="Advanced search filters"
              onClick={() => { if (!isMailView) go('all'); setFiltersOpen((v) => !v); }}
            >
              <Icon name="filter" size={18} />
              {activeFilterCount > 0 && <span className="filter-badge">{activeFilterCount}</span>}
            </button>
          </form>
          <div className="topbar-right">
            <button className="icon-btn cmd-trigger-btn" title="Command Palette (Ctrl+K)" aria-label="Command palette" onClick={() => setCmdOpen(true)}><Icon name="command" size={18} /></button>
            <button className="icon-btn" title="Help" aria-label="Help" onClick={() => setHelpOpen(true)}><Icon name="help" /></button>
            <button className={`icon-btn ${view.name === 'settings' ? 'active' : ''}`} title="Settings" aria-label="Settings" onClick={() => go('settings')}><Icon name="settings" /></button>
            <div className="pop-anchor">
              <button className="icon-btn bell-btn" title="Notifications" aria-label="Notifications" onClick={() => { setNotifOpen((v) => !v); setProfileOpen(false); if (!notifOpen) void loadNotifications(); }}>
                <Icon name="bell" />
                {notifUnread > 0 && <span className="bell-badge">{notifUnread > 99 ? '99+' : notifUnread}</span>}
              </button>
              {notifOpen && createPortal(
                <>
                  <div className="pop-backdrop" onClick={() => setNotifOpen(false)} />
                  <div className="popover notif-pop popover-portal">
                    <div className="notif-head">
                      <strong>Notifications</strong>
                      <div>
                        {notifUnread > 0 && <button className="link-btn tiny" onClick={() => void markAllRead()}>Mark all read</button>}
                        <button className="icon-btn" onClick={() => setNotifOpen(false)} aria-label="Close notifications"><Icon name="close" size={16} /></button>
                      </div>
                    </div>
                    <div className="notif-list">
                      {notifications.length === 0 && <div className="notif-empty">No notifications yet. New mail, OTPs, meetings and tasks appear here.</div>}
                      {notifications.map((n) => (
                        <div key={n.id} className={`notif-item ${n.is_read ? '' : 'unread'}`}>
                          <button className="notif-main" onClick={() => void openNotification(n)}>
                            <span className={`notif-icon type-${n.type}`}><Icon name={notifIcon(n.type)} size={16} /></span>
                            <span className="notif-text">
                              <strong>{n.title}</strong>
                              {n.body && <span>{n.body}</span>}
                              <em>{timeAgo(n.created_at)}</em>
                            </span>
                          </button>
                          <button className="icon-btn notif-del" aria-label="Delete notification" onClick={async () => {
                            setNotifications((prev) => prev.filter((x) => x.id !== n.id));
                            if (!n.is_read) setNotifUnread((c) => Math.max(0, c - 1));
                            try { await api(`/api/notifications/${n.id}`, { method: 'DELETE' }); } catch { /* ignore */ }
                          }}><Icon name="close" size={14} /></button>
                        </div>
                      ))}
                    </div>
                    <button className="notif-settings" onClick={() => { setNotifOpen(false); go('settings'); setSettingsTab('notifications'); }}>Notification settings</button>
                  </div>
                </>,
                document.body,
              )}
            </div>
            <div className="pop-anchor">
              <button className="profile-btn" onClick={() => { setProfileOpen((v) => !v); setNotifOpen(false); }} aria-label="Account menu and switcher">
                <Avatar name={me.user.name} email={me.user.email} size={32} />
              </button>
              {profileOpen && createPortal(
                <>
                  <div className="pop-backdrop" onClick={() => setProfileOpen(false)} />
                  <div className="popover profile-pop popover-portal">
                    <div className="profile-head">
                      <Avatar name={me.user.name} email={me.user.email} size={40} />
                      <div><strong>{me.user.name}</strong><span className="tiny muted">{me.user.email}</span><span className="tiny badge badge-green"><Icon name="shield" size={11} /> Signed in securely</span></div>
                    </div>
                    <div className="pop-sep" />
                    <div className="pop-title">Mailbox view</div>
                    <button className={`pop-item ${accountFilter === 'all' ? 'checked' : ''}`} onClick={() => selectAccount('all')}>
                      <Icon name="inbox" size={16} /> Unified inbox (all accounts) {accountFilter === 'all' && <Icon name="check" size={15} />}
                    </button>
                    {accounts.map((a) => (
                      <button key={a.id} className={`pop-item ${accountFilter === a.id ? 'checked' : ''}`} onClick={() => selectAccount(a.id)} title={a.email}>
                        <span className="acct-dot" style={{ background: a.color }} /> <span className="pop-email">{a.email}</span>
                        {a.status !== 'connected' && <span className={`status-dot ${a.status}`} title={a.status} />}
                        {accountFilter === a.id && <Icon name="check" size={15} />}
                      </button>
                    ))}
                    <button className="pop-item accent" onClick={() => { setProfileOpen(false); setConnectOpen(true); }}><Icon name="plus" size={16} /> Add professional email account</button>
                    <div className="pop-sep" />
                    <button className="pop-item" onClick={() => { setProfileOpen(false); go('settings'); setSettingsTab('accounts'); }}><Icon name="settings" size={16} /> Manage accounts &amp; settings</button>
                    {lockEnabled && (
                      <button className="pop-item" onClick={() => { setProfileOpen(false); setLocked(true); }}><Icon name="lock" size={16} /> Lock app now</button>
                    )}
                    {!isStandalone && (
                      <button
                        className="pop-item accent"
                        onClick={async () => {
                          setProfileOpen(false);
                          if (installPrompt && !isIos) {
                            try {
                              await installPrompt.prompt();
                              setInstallPrompt(null);
                            } catch {
                              setInstallOpen(true);
                            }
                          } else {
                            setInstallOpen(true);
                          }
                        }}
                      >
                        <Icon name="download" size={16} /> {isIos ? 'Install app (iPhone / iPad)' : 'Install Apna Gmail app'}
                      </button>
                    )}
                    <button className="pop-item" onClick={() => { setProfileOpen(false); setHelpOpen(true); }}><Icon name="help" size={16} /> Help &amp; setup guide</button>
                    <button className="pop-item danger" onClick={() => void logout()}><Icon name="logout" size={16} /> Sign out</button>
                  </div>
                </>,
                document.body,
              )}
            </div>
          </div>
        </header>

        {!isOnline && (
          <div className="offline-bar" role="status"><Icon name="wifiOff" size={14} /> Offline — actions are queued and will sync automatically when you reconnect.</div>
        )}

        <div className="content">
          {isMailView ? (
            <div className={`workspace ${thread ? 'with-reader' : ''}`}>
              <MailPanel
                view={view}
                accountFilter={accountFilter}
                search={search}
                messages={messages}
                total={total}
                loading={loading}
                loadingMore={loadingMore}
                hasMore={hasMore}
                selected={selected}
                setSelected={setSelected}
                viewMode={settings.viewMode === 'grid' ? 'grid' : 'list'}
                setViewMode={(v) => { void updateSettings({ viewMode: v }).catch(() => {}); }}
                otpPreviews={settings.otpPreviews !== false}
                labels={summary?.labels || []}
                folders={summary?.folders || []}
                accounts={accounts}
                activeThreadId={thread?.threadId || null}
                filtersOpen={filtersOpen}
                onSearchChange={onSearchChange}
                onAccountFilterChange={(id) => setAccountFilter(id)}
                onCloseFilters={() => setFiltersOpen(false)}
                onOpen={(item) => void openThread(item.thread_id, item.account_id)}
                onAction={(ids, action, value) => { void act(ids, action, value).catch(() => {}); }}
                onToggleLabel={(ids, labelId, add) => { void toggleLabel(ids, labelId, add).catch(() => {}); }}
                onCreateLabel={async (name) => { await createLabel(name); }}
                onLoadMore={() => void loadList({ append: true })}
                onFetchOlder={async (accountId, folderPath) => {
                  try {
                    const r = await api<{ loaded: number }>('/api/mail/older', { body: { accountId, folderPath, limit: 100 } });
                    if (r.loaded > 0) await reloadAll(true);
                    return r.loaded;
                  } catch (e) {
                    toast(errorMessage(e), 'error');
                    return 0;
                  }
                }}
                onRefresh={() => void loadList()}
                onCopyOtp={(item) => void copyOtp(item)}
                onAddAccount={() => setConnectOpen(true)}
                onCreateTask={createTaskFromEmail}
                onFilterBySender={filterBySender}
                vipEmails={summary?.vipEmails || []}
                mutedEmails={summary?.mutedEmails || []}
                onToggleVip={toggleVip}
                onToggleMute={toggleMute}
                onScheduleFollowUp={scheduleFollowUp}
                swipeRightAction={swipeRightAction}
                swipeLeftAction={swipeLeftAction}
                onToast={toast}
              />
              {thread ? (
                <Reader
                  thread={thread}
                  settings={settings}
                  labels={summary?.labels || []}
                  folders={summary?.folders || []}
                  onClose={() => setThread(null)}
                  onAction={readerAction}
                  onReply={handleReply}
                  onReplaceMessage={(updated) => setThread((prev) => prev ? { ...prev, messages: prev.messages.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)) } : prev)}
                  onCreateTask={createTaskFromEmail}
                  vipEmails={summary?.vipEmails || []}
                  mutedEmails={summary?.mutedEmails || []}
                  onToggleVip={toggleVip}
                  onToggleMute={toggleMute}
                  onScheduleFollowUp={scheduleFollowUp}
                  onToggleLabel={toggleLabel}
                  onCreateLabel={createLabel}
                  toast={toast}
                />
              ) : threadLoading ? (
                <div className="reader-loading"><MailLoader label="Opening conversation…" /></div>
              ) : null}
            </div>
          ) : view.name === 'otp' ? (
            <OtpView refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'tasks' ? (
            <TasksView refreshTick={refreshTick} focusId={focusId} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'meetings' ? (
            <MeetingsView refreshTick={refreshTick} focusId={focusId} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'contacts' ? (
            <ContactsView refreshTick={refreshTick} onComposeTo={(email, name) => openCompose({ to: [{ email, name }] })} onOpenEmail={(id) => void openEmailById(id)} toast={toast} />
          ) : view.name === 'attachments' ? (
            <AttachmentsView refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'invoices' ? (
            <InvoicesView refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'sweep' ? (
            <SweepView refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'drafts' ? (
            <DraftsView refreshTick={refreshTick} onOpenDraft={openDraft} toast={toast} />
          ) : view.name === 'scheduled' ? (
            <ScheduledView refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast} />
          ) : view.name === 'hub' ? (
            <ImportantHub
              refreshTick={refreshTick} onOpenEmail={(id) => void openEmailById(id)} onChanged={() => void reloadAll(true)} toast={toast}
              onOpenMail={(m) => { if (m.thread_id) { if (!MAIL_VIEWS.has(view.name)) setView({ name: 'all', title: 'All Mail' }); void openThread(m.thread_id, m.account_id); } }}
            />
          ) : view.name === 'settings' ? (
            <SettingsView
              user={me.user} settings={settings} summary={summary} initialTab={settingsTab} refreshTick={refreshTick}
              updateSettings={updateSettings}
              onAccountsChanged={() => { void reloadAll(true); }}
              onAddAccount={(domainId) => openConnect(domainId)}
              onToast={toast}
            />
          ) : null}
        </div>
      </div>

      {compose && (
        <Compose
          key={compose.key}
          initial={compose.initial}
          accounts={accounts}
          contacts={contactsMini}
          undoSeconds={Number(settings.undoSeconds ?? 8)}
          onClose={() => setCompose(null)}
          onSent={onComposeSent}
          onToast={toast}
        />
      )}

      {connectOpen && (
        <ConnectAccount
          existingEmails={accounts.map((a) => a.email.toLowerCase())}
          initialDomainId={connectDomainId}
          onClose={() => { setConnectOpen(false); setConnectDomainId(null); }}
          onConnected={onConnected}
        />
      )}

      {helpOpen && (
        <Modal title="Help and setup guide" onClose={() => setHelpOpen(false)} wide>
          <div className="help-body">
            <h3>Connect Hostinger Business Email</h3>
            <ol>
              <li>Create the mailbox in Hostinger hPanel (Emails → Email Accounts) if you have not already.</li>
              <li>In Apna Gmail, click <strong>Add professional email account</strong> (or the + next to Accounts in the sidebar).</li>
              <li>Enter the full email address (for example <code>info@yourdomain.com</code>) and its password. Leave the advanced settings closed.</li>
              <li>Apna Gmail tests <code>imap.hostinger.com:993</code> (SSL/TLS) and <code>smtp.hostinger.com:465</code> (SSL/TLS, with 587 STARTTLS as fallback) automatically, then syncs your folders and emails.</li>
            </ol>
            <h3>Login problems?</h3>
            <ul>
              <li>Make sure the mailbox exists and IMAP access is enabled in hPanel.</li>
              <li>If two-step verification or an app password is required, create an app password and use it in place of your normal password.</li>
              <li>Use <strong>Settings → Accounts → Reconnect</strong> to test the saved password or enter a new one.</li>
            </ul>
            <h3>What Apna Gmail does automatically</h3>
            <ul>
              <li><strong>OTP detection:</strong> codes are found in new emails and shown in the inbox row with a Copy button. They are never forwarded, and hidden in notifications unless you enable it.</li>
              <li><strong>Meeting and task suggestions:</strong> dates like "27 December at 3 PM" or "by 25 December" are extracted from email text. Nothing is confirmed or sent automatically. Missing dates or times are never invented.</li>
              <li><strong>Sync:</strong> a persistent IMAP IDLE connection listens for new mail, with a polling fallback every 2 minutes and automatic reconnect.</li>
            </ul>
            <h3>Install as an app</h3>
            <ul>
              <li><strong>Android / Desktop (Chrome, Edge):</strong> browser menu → Install app (or the install icon in the address bar).</li>
              <li><strong>iPhone / iPad (Safari):</strong> Share → Add to Home Screen. Open Apna Gmail from the icon, then enable notifications in Settings → Notifications.</li>
            </ul>
            <h3>Keyboard shortcuts</h3>
            <p>Press <kbd>?</kbd> anywhere in the inbox to see all shortcuts.</p>
          </div>
        </Modal>
      )}

      {shortcutsOpen && (
        <Modal title="Keyboard shortcuts" onClose={() => setShortcutsOpen(false)}>
          <div className="shortcut-grid">
            {[['c', 'Compose new email'], ['/', 'Focus search'], ['g then i', 'Go to Inbox'], ['g then s', 'Go to Starred'], ['g then t', 'Go to Sent'], ['g then d', 'Go to Drafts'], ['g then a', 'Go to All Mail'], ['j / k', 'Next / previous email'], ['Enter', 'Open conversation'], ['x', 'Select email'], ['s', 'Star email'], ['e', 'Archive'], ['#', 'Delete'], ['r', 'Reply'], ['f', 'Forward'], ['u', 'Close conversation']].map(([k, d]) => (
              <div key={k}><kbd>{k}</kbd><span>{d}</span></div>
            ))}
          </div>
        </Modal>
      )}

      {installOpen && (
        <Modal title="Install Apna Gmail" onClose={() => setInstallOpen(false)}>
          <div className="help-body">
            {isIos ? (
              <>
                <p>Install Apna Gmail on your iPhone or iPad for full-screen access, swipe gestures, and push notifications:</p>
                <ol>
                  <li>Tap the <strong>Share</strong> icon (square with arrow pointing up) in Safari&apos;s bottom toolbar.</li>
                  <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
                  <li>Tap <strong>Add</strong> in the top-right corner.</li>
                  <li>Open <strong>Apna Gmail</strong> from your Home Screen icon, then turn on notifications under <strong>Settings → Notifications</strong>.</li>
                </ol>
              </>
            ) : (
              <>
                <p>Install Apna Gmail as an app for fast startup, notifications, and sharing files/links from other apps:</p>
                <ol>
                  <li>On <strong>Android (Chrome/Edge):</strong> open the browser menu (<code>⋮</code>) → <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
                  <li>On <strong>Desktop (Chrome/Edge):</strong> click the install icon in the right side of the address bar.</li>
                </ol>
              </>
            )}
          </div>
        </Modal>
      )}

      {!thread && !compose && (
        <button type="button" className="mobile-fab" aria-label="Compose email" onClick={() => openCompose()}>
          <Icon name="compose" size={20} />
          <span>Compose</span>
        </button>
      )}

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.tone}`}>
            <Icon name={t.tone === 'error' ? 'alert' : t.tone === 'success' ? 'check' : 'bell'} size={16} />
            <span>{t.text}</span>
            <button className="icon-btn" aria-label="Dismiss" onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}><Icon name="close" size={14} /></button>
          </div>
        ))}
      </div>
      <SplashScreen ready />
      <SentCelebration event={sentEvent} onDone={() => setSentEvent(null)} />
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        commands={[
          { id: 'compose', label: 'Compose new email', group: 'Action', icon: 'compose', keywords: 'write send mail', run: () => openCompose() },
          { id: 'inbox', label: 'Go to Inbox', group: 'Navigate', icon: 'inbox', run: () => go('inbox') },
          { id: 'all', label: 'Go to All Mail', group: 'Navigate', icon: 'mail', run: () => go('all') },
          { id: 'hub', label: 'Today’s Focus Digest / Important', group: 'Navigate', icon: 'flame', keywords: 'digest summary overview', run: () => go('hub') },
          { id: 'tasks', label: 'Go to Tasks', group: 'Navigate', icon: 'task', run: () => go('tasks') },
          { id: 'meetings', label: 'Go to Meetings', group: 'Navigate', icon: 'calendar', run: () => go('meetings') },
          { id: 'otp', label: 'Verification codes (OTP)', group: 'Navigate', icon: 'key', run: () => go('otp') },
          { id: 'sent', label: 'Go to Sent', group: 'Navigate', icon: 'send', run: () => go('sent') },
          { id: 'drafts', label: 'Go to Drafts', group: 'Navigate', icon: 'file', run: () => go('drafts') },
          { id: 'contacts', label: 'Go to Contacts', group: 'Navigate', icon: 'users', run: () => go('contacts') },
          { id: 'attachments', label: 'Attachments Hub (all files)', group: 'Navigate', icon: 'paperclip', keywords: 'pdf image doc file', run: () => go('attachments') },
          { id: 'invoices', label: 'Invoices & Receipts Vault', group: 'Navigate', icon: 'file', keywords: 'bill payment tax gst csv', run: () => go('invoices') },
          { id: 'sweep', label: 'Cleanup & Smart Sweep', group: 'Action', icon: 'trash', keywords: 'clean otp storage bulk', run: () => go('sweep') },
          { id: 'settings', label: 'Open Settings', group: 'Navigate', icon: 'settings', run: () => go('settings') },
          ...accounts.map((a): PaletteCommand => ({
            id: `acct-${a.id}`, label: `Mailbox: ${a.email}`, hint: a.status, group: 'Accounts', icon: 'envelope', run: () => selectAccount(a.id),
          })),
          { id: 'theme', label: `Switch to ${settings.theme === 'dark' ? 'Light' : 'Dark'} theme`, group: 'View', icon: 'sparkles', run: () => { void updateSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' }); } },
          { id: 'viewmode', label: `Switch to ${settings.viewMode === 'grid' ? 'List' : 'Grid'} view`, group: 'View', icon: settings.viewMode === 'grid' ? 'list' : 'grid', run: () => { void updateSettings({ viewMode: settings.viewMode === 'grid' ? 'list' : 'grid' }); } },
          { id: 'sync', label: 'Refresh & sync inbox', group: 'Action', icon: 'refresh', run: () => void reloadAll(true) },
          ...(lockEnabled ? [{ id: 'lock', label: 'Lock Apna Gmail now', group: 'Privacy', icon: 'lock' as IconName, run: () => setLocked(true) }] : []),
        ]}
      />
      {locked && <AppLockScreen userEmail={me.user.email} onUnlock={() => setLocked(false)} />}
    </div>
  );
}
