import { all, get, nowIso, run } from '../db.ts';
import { createImapClient } from './imap.ts';
import { syncAccount, getAccountRow } from './sync.ts';
import { applyMessageAction, deliverScheduled, type MailAction } from './actions.ts';
import { notifyUser } from '../notify.ts';
import { formatInTz } from '../tz.ts';
import { emitUser } from '../bus.ts';
import type { AccountRow } from './types.ts';
import type { ImapFlow } from 'imapflow';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class IdleWorker {
  accountId: number;
  stopped = false;
  private idleClient: ImapFlow | null = null;
  private retryMs = 5000;
  private syncTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(accountId: number) {
    this.accountId = accountId;
  }

  start() {
    if (this.loopPromise) return;
    this.pollTimer = setInterval(() => {
      // Polling fallback keeps sync reliable when IDLE is unsupported or a notification is missed.
      this.triggerSync();
    }, 120_000);
    this.loopPromise = this.loop();
  }

  stop() {
    this.stopped = true;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    try { this.idleClient?.close(); } catch { /* ignore */ }
  }

  triggerSync() {
    if (this.stopped || this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      syncAccount(this.accountId, { notify: true }).catch(() => {});
    }, 1200);
  }

  private async loop() {
    let consecutiveFailures = 0;
    while (!this.stopped) {
      const account = getAccountRow(this.accountId);
      if (!account) break; // account removed
      if (account.status === 'disabled') break;
      let normalEnd = false;
      try {
        await this.connectAndIdle(account);
        normalEnd = true;
        consecutiveFailures = 0;
        this.retryMs = 5000;
      } catch (err: any) {
        consecutiveFailures += 1;
        this.retryMs = Math.min(this.retryMs * 2, 120_000);
        if (consecutiveFailures >= 3 && account.status === 'connected') {
          const msg = String(err?.responseText || err?.message || 'Connection lost; retrying…').slice(0, 240);
          run("UPDATE accounts SET status = 'offline', status_message = ? WHERE id = ?", msg, this.accountId);
          emitUser(account.user_id, { type: 'accounts-updated' });
        }
      }
      if (this.stopped) break;
      await sleep(normalEnd ? 1000 : this.retryMs);
    }
  }

  private connectAndIdle(account: AccountRow): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = createImapClient(account, { timeout: 30000, socketTimeout: 35 * 60 * 1000 });
      this.idleClient = client;
      let settled = false;
      const done = (err?: any) => {
        if (settled) return;
        settled = true;
        this.idleClient = null;
        try { client.close(); } catch { /* ignore */ }
        if (err) reject(err); else resolve();
      };
      client.on('error', (err: any) => done(err));
      client.on('close', () => done());
      client.on('exists', () => this.triggerSync());
      client.on('expunge', () => this.triggerSync());
      client.on('flags', () => this.triggerSync());
      (async () => {
        await client.connect();
        let inboxPath = 'INBOX';
        try {
          const inbox = get<{ path: string }>("SELECT path FROM folders WHERE account_id = ? AND special_use = 'inbox' LIMIT 1", this.accountId);
          if (inbox?.path) inboxPath = inbox.path;
        } catch { /* default INBOX */ }
        await client.mailboxOpen(inboxPath, { readOnly: true });
        this.triggerSync();
        // IDLE keeps the connection open and emits events above. It resolves when IDLE ends.
        await client.idle();
        done();
      })().catch((err) => done(err));
    });
  }
}

const workers = new Map<number, IdleWorker>();
let engineStarted = false;
let scheduledTimer: NodeJS.Timeout | null = null;
let queueTimer: NodeJS.Timeout | null = null;
let reminderTimer: NodeJS.Timeout | null = null;
let tickingScheduled = false;

export function startWorker(accountId: number) {
  if (workers.has(accountId)) return;
  const w = new IdleWorker(accountId);
  workers.set(accountId, w);
  w.start();
}

export function stopWorker(accountId: number) {
  const w = workers.get(accountId);
  if (w) {
    w.stop();
    workers.delete(accountId);
  }
}

export function restartWorker(accountId: number) {
  stopWorker(accountId);
  startWorker(accountId);
}

export function bootEngine() {
  if (engineStarted) return;
  engineStarted = true;
  for (const a of all<{ id: number }>("SELECT id FROM accounts WHERE status <> 'disabled'")) startWorker(a.id);

  scheduledTimer = setInterval(() => { void tickScheduled(); }, 15_000);
  queueTimer = setInterval(() => { void tickPendingOps(); }, 60_000);
  reminderTimer = setInterval(() => { void tickReminders(); }, 45_000);
  setTimeout(() => { void tickScheduled(); void tickReminders(); }, 3000);
}

async function tickScheduled() {
  if (tickingScheduled) return;
  tickingScheduled = true;
  try {
    const due = all<{ id: number }>("SELECT id FROM scheduled_emails WHERE status = 'scheduled' AND send_at <= ? ORDER BY send_at LIMIT 10", nowIso());
    for (const row of due) {
      try { await deliverScheduled(row.id); } catch { /* handled inside */ }
    }
  } finally {
    tickingScheduled = false;
  }
}

async function tickPendingOps() {
  const ops = all<any>("SELECT * FROM pending_ops WHERE status = 'pending' ORDER BY id LIMIT 20");
  for (const op of ops) {
    if (op.attempts >= 5) {
      run("UPDATE pending_ops SET status = 'failed', updated_at = ? WHERE id = ?", nowIso(), op.id);
      continue;
    }
    run('UPDATE pending_ops SET attempts = attempts + 1, updated_at = ? WHERE id = ?', nowIso(), op.id);
    const account = getAccountRow(op.account_id);
    if (!account) { run("UPDATE pending_ops SET status = 'failed', updated_at = ? WHERE id = ?", nowIso(), op.id); continue; }
    let payload: any;
    try { payload = JSON.parse(op.payload_json); } catch { run("UPDATE pending_ops SET status = 'failed', updated_at = ? WHERE id = ?", nowIso(), op.id); continue; }
    try {
      await applyMessageAction(account.user_id, payload.messageIds || [], payload.action as MailAction, payload.value ?? undefined, { queueOnFailure: false });
      run("DELETE FROM pending_ops WHERE id = ?", op.id);
    } catch (err: any) {
      const message = String(err?.message || '');
      if (err?.status === 404) {
        run('DELETE FROM pending_ops WHERE id = ?', op.id);
      } else if (err?.status === 502 || op.attempts + 1 >= 5) {
        run("UPDATE pending_ops SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", message.slice(0, 300), nowIso(), op.id);
        notifyUser(account.user_id, {
          key: `opfail:${op.id}`,
          type: 'failure',
          title: 'A mail action could not be synced',
          body: message.slice(0, 160),
          link: '/',
        });
      }
    }
  }
}

async function tickReminders() {
  const now = Date.now();
  const nowIsoStr = new Date(now).toISOString();
  const in20 = new Date(now + 20 * 60_000).toISOString();
  const in24h = new Date(now + 24 * 60 * 60_000).toISOString();

  // Confirmed meetings that start soon.
  for (const m of all<any>(
    "SELECT * FROM meetings WHERE status = 'confirmed' AND time_known = 1 AND reminded_at IS NULL AND starts_at IS NOT NULL AND starts_at > ? AND starts_at <= ?",
    nowIsoStr, in20,
  )) {
    run('UPDATE meetings SET reminded_at = ? WHERE id = ?', nowIsoStr, m.id);
    const when = formatInTz(new Date(m.starts_at), m.timezone || 'UTC', { timeStyle: 'short', dateStyle: 'medium' });
    notifyUser(m.user_id, {
      key: `reminder:meeting:${m.id}`,
      type: 'reminder',
      title: `Meeting soon: ${m.title}`,
      body: `${when}${m.location ? ` · ${m.location}` : ''}${m.link ? ` · ${m.link}` : ''}`.slice(0, 180),
      link: `/?view=meetings&focus=${m.id}`,
    });
  }

  // Confirmed tasks with a custom reminder due now, or a deadline in the next 24 hours.
  for (const t of all<any>(
    `SELECT * FROM tasks WHERE status = 'confirmed' AND notified_at IS NULL AND (
      (remind_at IS NOT NULL AND remind_at <= ?) OR
      (remind_at IS NULL AND deadline IS NOT NULL AND deadline <= ?)
    )`,
    nowIsoStr, in24h,
  )) {
    run('UPDATE tasks SET notified_at = ? WHERE id = ?', nowIsoStr, t.id);
    const bodyText = t.remind_at
      ? (t.deadline ? `Reminder · Due ${t.deadline.slice(0, 10)}` : 'Task reminder')
      : (t.deadline.slice(0, 10) === nowIsoStr.slice(0, 10) ? 'Due today' : `Due ${t.deadline.slice(0, 10)}`);
    notifyUser(t.user_id, {
      key: `deadline:task:${t.id}:${t.remind_at || t.deadline || 'now'}`,
      type: 'deadline',
      title: `Task reminder: ${t.title}`,
      body: bodyText,
      link: `/?view=tasks&focus=${t.id}`,
      accountId: t.account_id ?? null,
    });
  }

  // Snoozed emails that are due back.
  for (const msg of all<any>('SELECT * FROM messages WHERE snoozed_until IS NOT NULL AND snoozed_until <= ?', nowIsoStr)) {
    run('UPDATE messages SET snoozed_until = NULL, is_read = 0, updated_at = ? WHERE id = ?', nowIsoStr, msg.id);
    const account = get<{ user_id: number }>('SELECT user_id FROM accounts WHERE id = ?', msg.account_id);
    if (account) {
      notifyUser(account.user_id, {
        key: `snooze:${msg.id}:${nowIsoStr.slice(0, 16)}`,
        type: 'new_mail',
        title: `Snoozed email is back: ${msg.from_name || msg.from_email}`,
        body: msg.subject || '(no subject)',
        link: `/?open=${msg.id}`,
      });
      emitUser(account.user_id, { type: 'refresh' });
    }
  }
}

export function shutdownEngine() {
  if (scheduledTimer) { clearInterval(scheduledTimer); scheduledTimer = null; }
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
  if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; }
  for (const [, w] of workers) w.stop();
  workers.clear();
  engineStarted = false;
}

export function engineStatus() {
  return { workers: Array.from(workers.keys()) };
}
