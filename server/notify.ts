import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { all, DATA_DIR, get, nowIso, run } from './db.ts';
import { getSettings } from './auth.ts';
import { emitUser } from './bus.ts';

let vapid: { publicKey: string; privateKey: string } | null = null;

export function getVapid(): { publicKey: string; privateKey: string } {
  if (vapid) return vapid;
  const envPub = process.env.VAPID_PUBLIC_KEY;
  const envPriv = process.env.VAPID_PRIVATE_KEY;
  if (envPub && envPriv) {
    vapid = { publicKey: envPub, privateKey: envPriv };
  } else {
    const file = path.join(DATA_DIR, 'vapid.json');
    if (fs.existsSync(file)) {
      try { vapid = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* regenerate */ }
    }
    if (!vapid || !vapid.publicKey || !vapid.privateKey) {
      vapid = webpush.generateVAPIDKeys();
      fs.writeFileSync(file, JSON.stringify(vapid), { mode: 0o600 });
    }
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@apnagmail.local', vapid.publicKey, vapid.privateKey);
  return vapid;
}

const PREF_BY_TYPE: Record<string, string> = {
  new_mail: 'notifyNewMail',
  important: 'notifyImportant',
  otp: 'notifyOtp',
  meeting: 'notifyMeetings',
  reminder: 'notifyMeetings',
  task: 'notifyTasks',
  deadline: 'notifyTasks',
  failure: 'notifyFailures',
  sync: 'notifyFailures',
};

export interface NotifyInput {
  key: string;
  type: string;
  title: string;
  body?: string;
  link?: string;
  accountId?: number | null;
  /** Set to false for in-app only notifications. */
  push?: boolean;
}

export function notifyUser(userId: number, input: NotifyInput): number | null {
  const settings = getSettings(userId);
  const prefKey = PREF_BY_TYPE[input.type];
  if (prefKey && settings[prefKey] === false) return null;
  if (input.accountId && prefKey) {
    try {
      const acc = get<{ notify_prefs_json: string }>('SELECT notify_prefs_json FROM accounts WHERE id = ? AND user_id = ?', input.accountId, userId);
      if (acc?.notify_prefs_json) {
        const prefs = JSON.parse(acc.notify_prefs_json || '{}');
        if (prefs && prefs[prefKey] === false) return null;
        if (input.type === 'new_mail' && prefs.muted === true) return null;
      }
    } catch { /* ignore malformed prefs */ }
  }
  const exists = get('SELECT id FROM notifications WHERE user_id = ? AND dedupe_key = ?', userId, input.key);
  if (exists) return null;
  const createdAt = nowIso();
  const r = run(
    'INSERT INTO notifications (user_id, dedupe_key, type, title, body, link, created_at) VALUES (?,?,?,?,?,?,?)',
    userId, input.key, input.type, input.title.slice(0, 200), (input.body || '').slice(0, 500), input.link || '', createdAt,
  );
  const notification = { id: r.lastInsertRowid, type: input.type, title: input.title, body: input.body || '', link: input.link || '', is_read: 0, created_at: createdAt };
  emitUser(userId, { type: 'notification', notification });
  if (input.push !== false) {
    sendPushToUser(userId, { title: input.title, body: input.body || '', link: input.link || '/', type: input.type, tag: input.key }).catch(() => { /* push is best-effort */ });
  }
  return r.lastInsertRowid;
}

export async function sendPushToUser(userId: number, payload: { title: string; body: string; link: string; type: string; tag: string }) {
  const subs = all<{ id: number; endpoint: string; p256dh: string; auth: string }>('SELECT * FROM push_subscriptions WHERE user_id = ?', userId);
  if (!subs.length) return;
  try { getVapid(); } catch { return; }
  const data = JSON.stringify({ ...payload, url: payload.link, timestamp: Date.now() });
  await Promise.all(subs.map(async (sub) => {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, data, { TTL: 3600, urgency: 'high' });
    } catch (err: any) {
      const code = err?.statusCode;
      if (code === 404 || code === 410) run('DELETE FROM push_subscriptions WHERE id = ?', sub.id);
    }
  }));
}

export async function sendPushToUserTest(userId: number) {
  await sendPushToUser(userId, { title: 'Apna Gmail notifications are on', body: 'You will get alerts for new mail, meetings and tasks here.', link: '/', type: 'test', tag: `test:${Date.now()}` });
}
