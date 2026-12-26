import { api } from '../api';

export interface QueuedAction {
  id: string;
  path: string;
  method: string;
  body: any;
  label: string;
  createdAt: number;
}

const KEY = 'apna_offline_outbox_v1';

export function readOutbox(): QueuedAction[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function enqueueOutbox(item: Omit<QueuedAction, 'id' | 'createdAt'>): void {
  const list = readOutbox();
  list.push({ ...item, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, createdAt: Date.now() });
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-50))); } catch { /* ignore */ }
}

export async function flushOutbox(): Promise<number> {
  if (!navigator.onLine) return 0;
  const list = readOutbox();
  if (!list.length) return 0;
  const remaining: QueuedAction[] = [];
  let sent = 0;
  for (const item of list) {
    try {
      await api(item.path, { method: item.method, body: item.body });
      sent += 1;
    } catch {
      remaining.push(item);
    }
  }
  try {
    if (remaining.length) localStorage.setItem(KEY, JSON.stringify(remaining));
    else localStorage.removeItem(KEY);
  } catch { /* ignore */ }
  return sent;
}
