import { Router } from 'express';
import { all, get, nowIso, run } from '../db.ts';
import { requireAuth, setSetting } from '../auth.ts';
import { hashPassword, verifyPassword } from '../crypto.ts';
import { emitUser } from '../bus.ts';
import { asyncRoute, HttpError, isEmail, normEmail, rateLimit, str } from '../util.ts';
import { sanitizeComposeHtml } from '../sanitize.ts';
import { ensureBodyLoaded } from '../mail/sync.ts';

export const extras = Router();
extras.use(requireAuth);

// ---------------------------------------------------------------------------
// 1. VIP / Priority Senders
// ---------------------------------------------------------------------------

extras.get('/vip', (req, res) => {
  const rows = all<{ id: number; email: string; name: string; created_at: string }>(
    'SELECT id, email, name, created_at FROM vip_senders WHERE user_id = ? ORDER BY created_at DESC',
    req.user!.id,
  );
  res.json({ vips: rows });
});

extras.post('/vip', (req, res) => {
  const email = normEmail(str(req.body?.email, 250));
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
  const name = str(req.body?.name, 120).trim();
  run(
    `INSERT INTO vip_senders (user_id, email, name, created_at) VALUES (?,?,?,?)
     ON CONFLICT(user_id, email) DO UPDATE SET name = COALESCE(NULLIF(excluded.name, ''), vip_senders.name)`,
    req.user!.id, email, name, nowIso(),
  );
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true, email });
});

extras.delete('/vip', (req, res) => {
  const email = normEmail(str(req.query.email || req.body?.email, 250));
  if (!email) throw new HttpError(400, 'Missing email.');
  run('DELETE FROM vip_senders WHERE user_id = ? AND email = ?', req.user!.id, email);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 2. Muted Senders & Safe Newsletter Unsubscribe Link Extraction
// ---------------------------------------------------------------------------

extras.get('/muted', (req, res) => {
  const rows = all<{ id: number; email: string; created_at: string }>(
    'SELECT id, email, created_at FROM muted_senders WHERE user_id = ? ORDER BY created_at DESC',
    req.user!.id,
  );
  res.json({ muted: rows });
});

extras.post('/muted', (req, res) => {
  const email = normEmail(str(req.body?.email, 250));
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
  run(
    'INSERT OR IGNORE INTO muted_senders (user_id, email, created_at) VALUES (?,?,?)',
    req.user!.id, email, nowIso(),
  );
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true, email });
});

extras.delete('/muted', (req, res) => {
  const email = normEmail(str(req.query.email || req.body?.email, 250));
  if (!email) throw new HttpError(400, 'Missing email.');
  run('DELETE FROM muted_senders WHERE user_id = ? AND email = ?', req.user!.id, email);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

extras.post('/mail/unsubscribe-info', asyncRoute(async (req, res) => {
  const messageId = Number(req.body?.messageId);
  if (!messageId) throw new HttpError(400, 'Missing messageId.');
  const owned = get<{ id: number }>(
    'SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND a.user_id = ?',
    messageId, req.user!.id,
  );
  if (!owned) throw new HttpError(404, 'Message not found.');
  const msg = await ensureBodyLoaded(messageId);
  if (!msg) throw new HttpError(404, 'Message not found.');

  // Extract safe https:// unsubscribe link from HTML anchors near "unsubscribe" / "opt out"
  let url: string | null = null;
  const html = String(msg.body_html || '');
  const anchorRe = /<a\b[^>]*\bhref\s*=\s*["'](https:\/\/[^"'\s>]+)["'][^>]*>([\s\S]{0,120}?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    const href = m[1].replace(/&amp;/g, '&');
    const label = m[2].replace(/<[^>]+>/g, ' ').toLowerCase();
    if (/unsubscribe|opt[- ]?out|manage (?:email )?preferences|email settings/.test(label) || /unsubscribe|optout|opt-out/.test(href.toLowerCase())) {
      url = href.slice(0, 600);
      break;
    }
  }
  if (!url && msg.body_text) {
    const tMatch = String(msg.body_text).match(/https:\/\/[^\s<>\]"']*(?:unsubscribe|opt[-_]?out)[^\s<>\]"']*/i);
    if (tMatch) url = tMatch[0].slice(0, 600);
  }
  res.json({ url, hasHeader: !!msg.list_unsubscribe, senderEmail: msg.from_email });
}));

// ---------------------------------------------------------------------------
// 3. Reusable Email Templates / Saved Snippets
// ---------------------------------------------------------------------------

extras.get('/templates', (req, res) => {
  const rows = all<any>(
    'SELECT id, title, subject, body_html AS bodyHtml, created_at AS createdAt, updated_at AS updatedAt FROM templates WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100',
    req.user!.id,
  );
  res.json({ templates: rows });
});

extras.post('/templates', (req, res) => {
  const title = str(req.body?.title, 100).trim();
  if (!title) throw new HttpError(400, 'Template title is required.');
  const subject = str(req.body?.subject, 300).trim();
  const bodyHtml = sanitizeComposeHtml(String(req.body?.bodyHtml || '')).slice(0, 50_000);
  const now = nowIso();
  const r = run(
    'INSERT INTO templates (user_id, title, subject, body_html, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    req.user!.id, title, subject, bodyHtml, now, now,
  );
  res.json({ template: { id: r.lastInsertRowid, title, subject, bodyHtml, createdAt: now, updatedAt: now } });
});

extras.put('/templates/:id', (req, res) => {
  const id = Number(req.params.id);
  const existing = get('SELECT id FROM templates WHERE id = ? AND user_id = ?', id, req.user!.id);
  if (!existing) throw new HttpError(404, 'Template not found.');
  const title = str(req.body?.title, 100).trim();
  if (!title) throw new HttpError(400, 'Template title is required.');
  const subject = str(req.body?.subject, 300).trim();
  const bodyHtml = sanitizeComposeHtml(String(req.body?.bodyHtml || '')).slice(0, 50_000);
  const now = nowIso();
  run('UPDATE templates SET title = ?, subject = ?, body_html = ?, updated_at = ? WHERE id = ?', title, subject, bodyHtml, now, id);
  res.json({ template: { id, title, subject, bodyHtml, updatedAt: now } });
});

extras.delete('/templates/:id', (req, res) => {
  run('DELETE FROM templates WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 4. Explicit Follow-Up Reminders ("Remind me if no reply")
// ---------------------------------------------------------------------------

function reconcileFollowUps(userId: number) {
  const pending = all<any>(
    "SELECT id, account_id, thread_id, created_at FROM follow_ups WHERE user_id = ? AND status = 'pending'",
    userId,
  );
  for (const f of pending) {
    if (!f.thread_id || !f.account_id) continue;
    const reply = get<{ id: number }>(
      `SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id
       WHERE m.account_id = ? AND m.thread_id = ? AND m.date > ? AND lower(m.from_email) != lower(a.email) LIMIT 1`,
      f.account_id, f.thread_id, f.created_at,
    );
    if (reply) run("UPDATE follow_ups SET status = 'replied' WHERE id = ?", f.id);
  }
}

extras.get('/follow-ups', (req, res) => {
  reconcileFollowUps(req.user!.id);
  const rows = all<any>(
    `SELECT fu.id, fu.account_id AS accountId, fu.message_id AS messageId, fu.thread_id AS threadId,
            fu.subject, fu.recipient, fu.remind_at AS remindAt, fu.status, fu.created_at AS createdAt,
            a.email AS accountEmail
     FROM follow_ups fu LEFT JOIN accounts a ON a.id = fu.account_id
     WHERE fu.user_id = ? AND fu.status IN ('pending','replied')
     ORDER BY fu.remind_at ASC LIMIT 50`,
    req.user!.id,
  );
  res.json({ followUps: rows });
});

extras.post('/follow-ups', (req, res) => {
  const b = req.body || {};
  const remindDate = new Date(String(b.remindAt || ''));
  if (isNaN(remindDate.getTime())) throw new HttpError(400, 'Choose a valid reminder date.');
  const messageId = b.messageId ? Number(b.messageId) : null;
  let accountId = b.accountId ? Number(b.accountId) : null;
  let threadId = str(b.threadId, 300);
  let subject = str(b.subject, 300);
  let recipient = str(b.recipient, 250);
  if (messageId) {
    const m = get<any>(
      'SELECT m.id, m.account_id, m.thread_id, m.subject, m.from_email FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND a.user_id = ?',
      messageId, req.user!.id,
    );
    if (!m) throw new HttpError(404, 'Message not found.');
    accountId = m.account_id;
    threadId = threadId || m.thread_id;
    subject = subject || m.subject;
    recipient = recipient || m.from_email;
  }
  const now = nowIso();
  const r = run(
    'INSERT INTO follow_ups (user_id, account_id, message_id, thread_id, subject, recipient, remind_at, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    req.user!.id, accountId, messageId, threadId, subject, recipient, remindDate.toISOString(), 'pending', now,
  );
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true, id: r.lastInsertRowid, remindAt: remindDate.toISOString() });
});

extras.patch('/follow-ups/:id', (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '');
  if (!['pending', 'done', 'dismissed'].includes(status)) throw new HttpError(400, 'Invalid status.');
  run('UPDATE follow_ups SET status = ? WHERE id = ? AND user_id = ?', status, id, req.user!.id);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

extras.delete('/follow-ups/:id', (req, res) => {
  run('DELETE FROM follow_ups WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 5. Smart Daily Focus Digest
// ---------------------------------------------------------------------------

extras.get('/digest', (req, res) => {
  const userId = req.user!.id;
  reconcileFollowUps(userId);
  const now = new Date();
  const nowStr = now.toISOString();
  const todayYmd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const in48h = new Date(now.getTime() + 48 * 3600_000).toISOString();

  const unread = get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM messages m JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND f.special_use = 'inbox' AND m.is_read = 0 AND m.is_archived = 0`,
    userId,
  )?.c || 0;

  const vipUnread = all<any>(
    `SELECT m.id, m.subject, m.from_name, m.from_email, m.date, m.account_id, m.thread_id
     FROM messages m JOIN accounts a ON a.id = m.account_id
     JOIN vip_senders v ON v.user_id = a.user_id AND lower(v.email) = lower(m.from_email)
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND m.is_read = 0 AND COALESCE(f.special_use,'') NOT IN ('trash','spam')
     ORDER BY m.date DESC LIMIT 5`,
    userId,
  );

  const recentOtps = all<any>(
    `SELECT m.id, m.otp_code, m.from_name, m.from_email, m.date
     FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND m.otp_code IS NOT NULL AND m.date >= ?
     ORDER BY m.date DESC LIMIT 3`,
    userId, new Date(now.getTime() - 24 * 3600_000).toISOString(),
  );

  const dueTasks = all<any>(
    `SELECT id, title, deadline, priority, message_id AS messageId
     FROM tasks WHERE user_id = ? AND status IN ('suggested','confirmed') AND deadline IS NOT NULL AND deadline <= ?
     ORDER BY deadline ASC LIMIT 5`,
    userId, todayYmd,
  );

  const upcomingMeetings = all<any>(
    `SELECT id, title, starts_at AS startsAt, time_known AS timeKnown, link, message_id AS messageId
     FROM meetings WHERE user_id = ? AND status IN ('suggested','confirmed') AND starts_at >= ? AND starts_at <= ?
     ORDER BY starts_at ASC LIMIT 5`,
    userId, nowStr, in48h,
  );

  const dueFollowUps = all<any>(
    `SELECT id, subject, recipient, remind_at AS remindAt, message_id AS messageId
     FROM follow_ups WHERE user_id = ? AND status = 'pending' AND remind_at <= ?
     ORDER BY remind_at ASC LIMIT 5`,
    userId, in48h,
  );

  res.json({
    unread,
    vipUnread,
    recentOtps,
    dueTasks,
    upcomingMeetings,
    dueFollowUps,
    generatedAt: nowStr,
  });
});

// ---------------------------------------------------------------------------
// 6. Server-Verified PIN Lock (with client-side WebAuthn Face ID / Touch ID option)
// ---------------------------------------------------------------------------

function readLockConfig(userId: number): { enabled: boolean; hash: string; autoMinutes: number } {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE user_id = ? AND key = 'appLock'", userId);
  if (!row) return { enabled: false, hash: '', autoMinutes: 15 };
  try {
    const v = JSON.parse(row.value);
    return { enabled: !!v.enabled && !!v.hash, hash: String(v.hash || ''), autoMinutes: Number(v.autoMinutes) || 15 };
  } catch {
    return { enabled: false, hash: '', autoMinutes: 15 };
  }
}

extras.get('/lock/status', (req, res) => {
  const cfg = readLockConfig(req.user!.id);
  res.json({ enabled: cfg.enabled, autoMinutes: cfg.autoMinutes });
});

extras.post('/lock/setup', (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  const autoMinutes = Math.max(1, Math.min(120, Number(req.body?.autoMinutes) || 15));
  if (!/^\d{4,6}$/.test(pin)) throw new HttpError(400, 'PIN must be 4 to 6 digits.');
  const hash = hashPassword(pin);
  setSetting(req.user!.id, 'appLock', { enabled: true, hash, autoMinutes });
  res.json({ ok: true, enabled: true, autoMinutes });
});

extras.post('/lock/verify', (req, res) => {
  if (!rateLimit(`lock-verify:${req.user!.id}`, 12, 5 * 60_000)) throw new HttpError(429, 'Too many PIN attempts. Wait a few minutes.');
  const cfg = readLockConfig(req.user!.id);
  if (!cfg.enabled) { res.json({ ok: true }); return; }
  const pin = String(req.body?.pin || '').trim();
  if (!verifyPassword(pin, cfg.hash)) throw new HttpError(401, 'Incorrect PIN. Try again.');
  res.json({ ok: true });
});

extras.post('/lock/disable', (req, res) => {
  const cfg = readLockConfig(req.user!.id);
  if (cfg.enabled && req.body?.pin !== undefined) {
    const pin = String(req.body.pin || '').trim();
    if (!verifyPassword(pin, cfg.hash)) throw new HttpError(401, 'Incorrect PIN.');
  }
  setSetting(req.user!.id, 'appLock', { enabled: false, hash: '', autoMinutes: cfg.autoMinutes });
  res.json({ ok: true, enabled: false });
});
