import { Router, type Request, type Response } from 'express';
import { all, get, nowIso, run } from '../db.ts';
import {
  attachUser, changePassword, csrfGuard, destroySession, getSettings, listSessions, loginUser, publicUser, registerUser,
  requireAuth, revokeSession, setSetting, type UserRow,
} from '../auth.ts';
import { audit, asyncRoute, clientIp, HttpError, isEmail, normEmail, rateLimit, str, toBool } from '../util.ts';
import { decryptSecret, encryptSecret, randomToken } from '../crypto.ts';
import { resolveAndVerify, MailAuthError, MailNetError, verifyImap, type MailServerConfig } from '../providers.ts';
import { isValidEmailPrefix, normalizePrefix, type DomainRow } from './domains.ts';
import { syncAccount, fetchOlderMessages, ensureBodyLoaded, getAccountRow } from '../mail/sync.ts';
import { withImap } from '../mail/imap.ts';
import { applyMessageAction, deleteDraft, getOwnedAccount, saveDraft, submitCompose, type MailAction } from '../mail/actions.ts';
import { restartWorker, startWorker, stopWorker } from '../mail/engine.ts';
import { emitUser, onUser } from '../bus.ts';
import { getVapid, notifyUser, sendPushToUserTest } from '../notify.ts';
import { sanitizeComposeHtml, htmlToText } from '../sanitize.ts';
import { summarizeEmail } from '../ai.ts';
import type { AccountRow } from '../mail/types.ts';

export const api = Router();

// Never cache private API responses in shared/browser caches by default.
api.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// Make sure a CSRF cookie exists before any state-changing request.
api.use((req: Request, res: Response, next) => {
  const has = (req.headers.cookie || '').split(';').some((c) => c.trim().startsWith('apna_csrf='));
  if (!has) {
    const token = randomToken(24);
    const secure = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === '1';
    res.cookie('apna_csrf', token, { httpOnly: false, sameSite: 'lax', secure, path: '/', maxAge: 30 * 86400_000 });
  }
  next();
});
api.use(attachUser);
api.use(csrfGuard);

// Light global rate limit per IP.
api.use((req, _res, next) => {
  if (!rateLimit(`api:${clientIp(req)}`, 1200, 60_000)) return next(new HttpError(429, 'Too many requests. Slow down.'));
  next();
});

export function publicAccount(a: AccountRow) {
  let notifyPrefs: Record<string, boolean> = {};
  try { notifyPrefs = JSON.parse(a.notify_prefs_json || '{}') || {}; } catch { notifyPrefs = {}; }
  return {
    id: a.id, email: a.email, displayName: a.display_name, provider: a.provider,
    imapHost: a.imap_host, imapPort: a.imap_port, imapSecure: !!a.imap_secure,
    smtpHost: a.smtp_host, smtpPort: a.smtp_port, smtpSecure: !!a.smtp_secure, smtpStarttls: !!a.smtp_starttls,
    signatureHtml: a.signature_html, color: a.color, status: a.status, statusMessage: a.status_message,
    lastSyncAt: a.last_sync_at, domainId: a.domain_id ?? null,
    domain: a.email.split('@')[1]?.toLowerCase() || '', notifyPrefs, createdAt: a.created_at,
  };
}

function ownedAccount(req: Request, id: number): AccountRow {
  const acc = get<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', id, req.user!.id);
  if (!acc) throw new HttpError(404, 'Account not found.');
  return acc;
}

function wrapMailError(err: any): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof MailAuthError || err instanceof MailNetError) throw new HttpError(400, err.message);
  throw err;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

api.get('/auth/me', (req, res) => {
  if (!req.user) {
    const count = get<{ c: number }>('SELECT COUNT(*) AS c FROM users')?.c || 0;
    return res.json({ user: null, hasUsers: count > 0 });
  }
  res.json({ user: publicUser(req.user), settings: getSettings(req.user.id) });
});

api.post('/auth/register', (req, res) => { registerUser(req, res); });
api.post('/auth/login', (req, res) => { loginUser(req, res); });
api.post('/auth/change-password', requireAuth, (req, res) => { changePassword(req, res); });

api.post('/auth/logout', (req, res) => {
  if (req.user) audit(req.user.id, 'auth.logout', '', req);
  destroySession(req, res);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Settings, sessions
// ---------------------------------------------------------------------------

const SETTING_KEYS = new Set([
  'theme', 'viewMode', 'pageSize', 'signatureHtml', 'otpPreviews', 'otpInNotifications', 'notifyNewMail',
  'notifyImportant', 'notifyOtp', 'notifyMeetings', 'notifyTasks', 'notifyFailures', 'loadRemoteImages', 'undoSeconds', 'density',
]);

api.get('/settings', requireAuth, (req, res) => {
  res.json({ settings: getSettings(req.user!.id) });
});

api.put('/settings', requireAuth, (req, res) => {
  const body = req.body || {};
  const allowed: Record<string, (v: any) => any> = {
    theme: (v) => (['light', 'dark', 'system'].includes(v) ? v : 'system'),
    viewMode: (v) => (v === 'grid' ? 'grid' : 'list'),
    pageSize: (v) => Math.min(200, Math.max(20, Number(v) || 50)),
    signatureHtml: (v) => sanitizeComposeHtml(str(v, 20000)),
    otpPreviews: (v) => !!v,
    otpInNotifications: (v) => !!v,
    notifyNewMail: (v) => !!v,
    notifyImportant: (v) => !!v,
    notifyOtp: (v) => !!v,
    notifyMeetings: (v) => !!v,
    notifyTasks: (v) => !!v,
    notifyFailures: (v) => !!v,
    loadRemoteImages: (v) => !!v,
    undoSeconds: (v) => Math.min(30, Math.max(0, Number(v) || 0)),
  };
  for (const [key, raw] of Object.entries(body)) {
    if (!SETTING_KEYS.has(key) || !allowed[key]) continue;
    setSetting(req.user!.id, key, allowed[key](raw));
  }
  if (typeof body.timezone === 'string' && body.timezone.length <= 80) {
    run('UPDATE users SET timezone = ? WHERE id = ?', body.timezone, req.user!.id);
  }
  if (typeof body.name === 'string' && body.name.trim()) {
    run('UPDATE users SET name = ? WHERE id = ?', str(body.name, 120), req.user!.id);
  }
  res.json({ settings: getSettings(req.user!.id) });
});

api.get('/sessions', requireAuth, (req, res) => {
  res.json({ sessions: listSessions(req.user!.id), currentSessionId: req.sessionId });
});

api.delete('/sessions/:id', requireAuth, (req, res) => {
  revokeSession(req.user!.id, Number(req.params.id));
  audit(req.user!.id, 'auth.session_revoke', `session ${req.params.id}`, req);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

api.get('/accounts', requireAuth, (req, res) => {
  const rows = all<AccountRow>('SELECT * FROM accounts WHERE user_id = ? ORDER BY id', req.user!.id);
  res.json({ accounts: rows.map(publicAccount) });
});

api.post('/accounts/connect', requireAuth, asyncRoute(async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  const send = (obj: Record<string, any>) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client gone */ } };
  try {
    const userId = req.user!.id;
    if (!rateLimit(`connect:${userId}`, 15, 10 * 60_000)) throw new HttpError(429, 'Too many connection attempts. Wait a few minutes.');
    let email = normEmail(str(req.body?.email, 320));
    let linkedDomain: DomainRow | undefined;
    const reqDomainId = Number(req.body?.domainId) || 0;
    if (reqDomainId > 0) {
      linkedDomain = get<DomainRow>('SELECT * FROM domains WHERE id = ? AND user_id = ?', reqDomainId, userId);
      if (!linkedDomain) throw new HttpError(404, 'Selected website / domain was not found.');
      if (typeof req.body?.prefix === 'string' && req.body.prefix.trim()) {
        const prefix = normalizePrefix(str(req.body.prefix, 64));
        if (!isValidEmailPrefix(prefix)) throw new HttpError(400, 'Enter a valid email prefix, for example info, support, or verify.');
        email = `${prefix}@${linkedDomain.domain}`;
      }
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const displayName = str(req.body?.displayName, 120).trim();
    if (!isEmail(email)) throw new HttpError(400, 'Enter a valid professional email address.');
    if (!password) throw new HttpError(400, 'Enter the mailbox password.');
    if (password.length > 500) throw new HttpError(400, 'The password is too long.');
    if (get('SELECT id FROM accounts WHERE user_id = ? AND email = ?', userId, email)) throw new HttpError(409, 'This email account is already connected.');

    const emailDomain = email.split('@')[1]?.toLowerCase() || '';
    if (!linkedDomain && emailDomain) {
      linkedDomain = get<DomainRow>('SELECT * FROM domains WHERE user_id = ? AND domain = ?', userId, emailDomain);
    }

    let hint: Partial<MailServerConfig> | undefined;
    const h = req.body?.advanced;
    if (h && typeof h === 'object' && h.imapHost && h.smtpHost) {
      hint = {
        provider: 'custom', imapHost: str(h.imapHost, 255), imapPort: Number(h.imapPort) || 993, imapSecure: h.imapSecure !== false,
        smtpHost: str(h.smtpHost, 255), smtpPort: Number(h.smtpPort) || 465, smtpSecure: h.smtpSecure !== false, smtpStarttls: !!h.smtpStarttls,
      };
    }

    send({ step: 'start', message: `Starting connection test for ${email}…` });
    const cfg = await resolveAndVerify(email, password, hint, (step, detail) => send({ step, message: detail }), {
      preferHostinger: !!linkedDomain?.mx_hostinger || req.body?.preferHostinger === true,
    });
    if (get('SELECT id FROM accounts WHERE user_id = ? AND email = ?', userId, email)) throw new HttpError(409, 'This email account is already connected.');

    const colors = ['#1f5eff', '#0e9f6e', '#7c3aed', '#db2777', '#d97706', '#0891b2'];
    const count = get<{ c: number }>('SELECT COUNT(*) AS c FROM accounts WHERE user_id = ?', userId)?.c || 0;
    const r = run(
      `INSERT INTO accounts (user_id, email, display_name, provider, imap_host, imap_port, imap_secure, smtp_host, smtp_port, smtp_secure, smtp_starttls, username, password_enc, signature_html, color, status, domain_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'connected',?,?)`,
      userId, email, displayName || email.split('@')[0], cfg.provider, cfg.imapHost, cfg.imapPort, cfg.imapSecure ? 1 : 0,
      cfg.smtpHost, cfg.smtpPort, cfg.smtpSecure ? 1 : 0, cfg.smtpStarttls ? 1 : 0, cfg.username, encryptSecret(password),
      `<p>Best regards,<br>${(displayName || email.split('@')[0]).replace(/[<>&]/g, '')}</p>`, colors[count % colors.length], linkedDomain?.id ?? null, nowIso(),
    );
    const id = r.lastInsertRowid;
    audit(userId, 'account.connect', `${email} (${cfg.provider})`, req);
    const account = publicAccount(getAccountRow(id)!);
    send({ step: 'done', account, message: 'Connected. Synchronizing your mail…' });
    res.end();
    emitUser(userId, { type: 'accounts-updated' });
    startWorker(id);
    syncAccount(id, { initial: true, notify: true }).catch(() => {});
  } catch (err: any) {
    audit(req.user?.id ?? null, 'account.connect_failed', str(req.body?.email, 200), req);
    send({ step: 'error', message: err instanceof HttpError || err instanceof MailAuthError || err instanceof MailNetError ? err.message : 'Connection failed. Try again.' });
    res.end();
  }
}));

api.post('/accounts/:id/reconnect', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  if (!rateLimit(`reconnect:${userId}`, 20, 10 * 60_000)) throw new HttpError(429, 'Too many attempts. Wait a few minutes.');
  const acc = ownedAccount(req, Number(req.params.id));
  const password = typeof req.body?.password === 'string' && req.body.password ? req.body.password : '';
  try {
    if (password) {
      const cfg = await resolveAndVerify(acc.email, password, undefined, () => {});
      run(
        "UPDATE accounts SET provider=?, imap_host=?, imap_port=?, imap_secure=?, smtp_host=?, smtp_port=?, smtp_secure=?, smtp_starttls=?, password_enc=?, status='connected', status_message='' WHERE id=?",
        cfg.provider, cfg.imapHost, cfg.imapPort, cfg.imapSecure ? 1 : 0, cfg.smtpHost, cfg.smtpPort, cfg.smtpSecure ? 1 : 0, cfg.smtpStarttls ? 1 : 0, encryptSecret(password), acc.id,
      );
    } else {
      await verifyImap({ provider: acc.provider, imapHost: acc.imap_host, imapPort: acc.imap_port, imapSecure: !!acc.imap_secure, smtpHost: acc.smtp_host, smtpPort: acc.smtp_port, smtpSecure: !!acc.smtp_secure, smtpStarttls: !!acc.smtp_starttls, username: acc.username }, decryptSecret(acc.password_enc));
      run("UPDATE accounts SET status='connected', status_message='' WHERE id = ?", acc.id);
    }
  } catch (err) {
    wrapMailError(err);
  }
  audit(userId, 'account.reconnect', acc.email, req);
  emitUser(userId, { type: 'accounts-updated' });
  restartWorker(acc.id);
  syncAccount(acc.id, { notify: true }).catch(() => {});
  res.json({ account: publicAccount(getAccountRow(acc.id)!), message: 'Reconnected. Synchronizing…' });
}));

api.patch('/accounts/:id', requireAuth, asyncRoute(async (req, res) => {
  const acc = ownedAccount(req, Number(req.params.id));
  const b = req.body || {};
  if (typeof b.displayName === 'string') run('UPDATE accounts SET display_name = ? WHERE id = ?', str(b.displayName, 120), acc.id);
  if (typeof b.signatureHtml === 'string') run('UPDATE accounts SET signature_html = ? WHERE id = ?', sanitizeComposeHtml(str(b.signatureHtml, 20000)), acc.id);
  if (typeof b.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(b.color)) run('UPDATE accounts SET color = ? WHERE id = ?', b.color, acc.id);
  if (b.notifyPrefs && typeof b.notifyPrefs === 'object') {
    const allowedPrefKeys = ['notifyNewMail', 'notifyImportant', 'notifyOtp', 'notifyMeetings', 'notifyTasks', 'notifyFailures', 'muted'];
    const clean: Record<string, boolean> = {};
    for (const k of allowedPrefKeys) {
      if (typeof b.notifyPrefs[k] === 'boolean') clean[k] = b.notifyPrefs[k];
    }
    run('UPDATE accounts SET notify_prefs_json = ? WHERE id = ?', JSON.stringify(clean), acc.id);
  }
  emitUser(req.user!.id, { type: 'accounts-updated' });
  res.json({ account: publicAccount(getAccountRow(acc.id)!) });
}));

api.post('/accounts/:id/sync', requireAuth, asyncRoute(async (req, res) => {
  const acc = ownedAccount(req, Number(req.params.id));
  await syncAccount(acc.id, { notify: true });
  res.json({ ok: true, account: publicAccount(getAccountRow(acc.id)!) });
}));

api.delete('/accounts/:id', requireAuth, asyncRoute(async (req, res) => {
  const acc = ownedAccount(req, Number(req.params.id));
  stopWorker(acc.id);
  run('DELETE FROM accounts WHERE id = ? AND user_id = ?', acc.id, req.user!.id);
  audit(req.user!.id, 'account.disconnect', acc.email, req);
  emitUser(req.user!.id, { type: 'accounts-updated' });
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

api.get('/summary', requireAuth, (req, res) => {
  const userId = req.user!.id;
  const now = nowIso();
  const base = 'FROM messages m JOIN accounts a ON a.id = m.account_id LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path WHERE a.user_id = ?';
  const c = get<any>(
    `SELECT
      SUM(CASE WHEN f.special_use='inbox' AND m.is_read=0 AND m.is_archived=0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?) THEN 1 ELSE 0 END) AS inboxUnread,
      SUM(CASE WHEN f.special_use='inbox' AND m.is_archived=0 AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?) THEN 1 ELSE 0 END) AS inboxTotal,
      SUM(CASE WHEN m.is_starred=1 AND f.special_use NOT IN ('trash','spam') THEN 1 ELSE 0 END) AS starred,
      SUM(CASE WHEN m.snoozed_until IS NOT NULL AND m.snoozed_until > ? THEN 1 ELSE 0 END) AS snoozed,
      SUM(CASE WHEN m.is_important=1 AND COALESCE(f.special_use,'') NOT IN ('trash','spam','drafts') AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?) THEN 1 ELSE 0 END) AS important,
      SUM(CASE WHEN f.special_use='spam' THEN 1 ELSE 0 END) AS spam,
      SUM(CASE WHEN f.special_use='trash' THEN 1 ELSE 0 END) AS trash,
      SUM(CASE WHEN COALESCE(f.special_use,'') NOT IN ('trash','spam') THEN 1 ELSE 0 END) AS allMail,
      SUM(CASE WHEN COALESCE(f.special_use,'') NOT IN ('trash','spam','drafts') AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?) AND f.special_use='inbox' AND m.is_archived=0 THEN 1 ELSE 0 END) AS inboxVisible,
      SUM(CASE WHEN f.special_use='inbox' AND m.is_read=0 AND m.is_archived=0 AND m.otp_code IS NOT NULL AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?) THEN 1 ELSE 0 END) AS otpUnread
     ${base}`,
    now, now, now, now, now, now, userId,
  ) || {};
  const num = (v: any) => Number(v || 0);

  const accounts = all<AccountRow>('SELECT * FROM accounts WHERE user_id = ? ORDER BY id', userId).map(publicAccount);
  const folders = all<any>(
    `SELECT f.account_id AS accountId, f.path, f.name, f.special_use AS specialUse, f.unread_count AS unread, f.total_count AS total, f.sort_order AS sortOrder
     FROM folders f JOIN accounts a ON a.id = f.account_id WHERE a.user_id = ? AND f.selectable = 1 ORDER BY f.sort_order, f.name`, userId,
  );
  const labels = all<any>('SELECT id, name, color FROM labels WHERE user_id = ? ORDER BY name', userId);
  const drafts = get<{ c: number }>('SELECT COUNT(*) AS c FROM local_drafts WHERE user_id = ?', userId)?.c || 0;
  const scheduled = get<{ c: number }>("SELECT COUNT(*) AS c FROM scheduled_emails WHERE user_id = ? AND status = 'scheduled'", userId)?.c || 0;
  const tasks = get<any>(
    "SELECT SUM(CASE WHEN status IN ('suggested','confirmed') THEN 1 ELSE 0 END) AS open, SUM(CASE WHEN status = 'suggested' THEN 1 ELSE 0 END) AS suggested FROM tasks WHERE user_id = ?", userId,
  ) || {};
  const meetings = get<any>(
    "SELECT SUM(CASE WHEN status = 'suggested' THEN 1 ELSE 0 END) AS suggested, SUM(CASE WHEN status = 'confirmed' AND starts_at >= ? THEN 1 ELSE 0 END) AS upcoming FROM meetings WHERE user_id = ?", now, userId,
  ) || {};
  const notificationsUnread = get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', userId)?.c || 0;
  const contacts = get<{ c: number }>('SELECT COUNT(*) AS c FROM contacts WHERE user_id = ?', userId)?.c || 0;
  const vipEmails = all<{ email: string }>('SELECT email FROM vip_senders WHERE user_id = ?', userId).map((r) => r.email);
  const mutedEmails = all<{ email: string }>('SELECT email FROM muted_senders WHERE user_id = ?', userId).map((r) => r.email);
  const followUpsDue = get<{ c: number }>("SELECT COUNT(*) AS c FROM follow_ups WHERE user_id = ? AND status = 'pending' AND remind_at <= ?", userId, now)?.c || 0;

  res.json({
    counts: {
      inboxUnread: num(c.inboxUnread), inboxTotal: num(c.inboxTotal), starred: num(c.starred), snoozed: num(c.snoozed),
      important: num(c.important), spam: num(c.spam), trash: num(c.trash), allMail: num(c.allMail), drafts,
      scheduled, otpUnread: num(c.otpUnread), tasksOpen: num(tasks.open), tasksSuggested: num(tasks.suggested),
      meetingsSuggested: num(meetings.suggested), meetingsUpcoming: num(meetings.upcoming), notificationsUnread, contacts,
      followUpsDue,
    },
    accounts, folders, labels, vipEmails, mutedEmails, serverTime: now,
  });
});

// ---------------------------------------------------------------------------
// Mail list, thread, message
// ---------------------------------------------------------------------------

function likeArg(s: string): string {
  return `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

function tokenizeQuery(q: string): string[] {
  const out: string[] = [];
  const re = /([a-zA-Z]+:"[^"]*"|"[^"]*"|\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q)) !== null) out.push(m[1].replace(/^"|"$/g, ''));
  return out.slice(0, 20);
}

function buildWhere(userId: number, p: Record<string, any>) {
  const now = nowIso();
  const where: string[] = ['a.user_id = ?'];
  const args: any[] = [userId];
  const view = str(p.view, 30) || 'inbox';
  const hasSearch = !!(str(p.q, 500).trim() || str(p.from, 200) || str(p.to, 200) || str(p.subject, 200) || str(p.dateFrom, 30) || str(p.dateTo, 30) || str(p.hasAttachment) || str(p.unread) || str(p.important) || str(p.starred) || str(p.category, 30) || str(p.labelId, 20));

  switch (view) {
    case 'inbox':
      where.push("f.special_use = 'inbox'", 'm.is_archived = 0', '(m.snoozed_until IS NULL OR m.snoozed_until <= ?)');
      args.push(now);
      break;
    case 'starred':
      where.push('m.is_starred = 1', "COALESCE(f.special_use,'') NOT IN ('trash','spam')", '(m.snoozed_until IS NULL OR m.snoozed_until <= ?)');
      args.push(now);
      break;
    case 'snoozed':
      where.push('m.snoozed_until IS NOT NULL AND m.snoozed_until > ?');
      args.push(now);
      break;
    case 'important':
      where.push('m.is_important = 1', "COALESCE(f.special_use,'') NOT IN ('trash','spam','drafts')", '(m.snoozed_until IS NULL OR m.snoozed_until <= ?)');
      args.push(now);
      break;
    case 'sent':
      where.push("f.special_use = 'sent'");
      break;
    case 'spam':
      where.push("f.special_use = 'spam'");
      break;
    case 'trash':
      where.push("f.special_use = 'trash'");
      break;
    case 'drafts':
      where.push("f.special_use = 'drafts'");
      break;
    case 'category':
      where.push("COALESCE(f.special_use,'') NOT IN ('trash','spam','drafts')", 'm.category = ?', '(m.snoozed_until IS NULL OR m.snoozed_until <= ?)');
      args.push(str(p.category, 30), now);
      break;
    case 'label': {
      const label = get('SELECT id FROM labels WHERE id = ? AND user_id = ?', Number(p.labelId) || 0, userId);
      if (!label) { where.push('1 = 0'); break; }
      where.push('EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ?)', "COALESCE(f.special_use,'') NOT IN ('trash','spam')");
      args.push(label.id);
      break;
    }
    case 'folder':
      where.push('m.folder_path = ?');
      args.push(str(p.folder, 500));
      break;
    default: // all / search
      where.push("COALESCE(f.special_use,'') NOT IN ('trash','spam')");
  }

  if (p.accountId && p.accountId !== 'all') {
    const aid = Number(p.accountId);
    if (aid > 0) { where.push('m.account_id = ?'); args.push(aid); }
  }

  const addLike = (cols: string[], value: string) => {
    const clause = cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(' OR ');
    where.push(`(${clause})`);
    for (let i = 0; i < cols.length; i++) args.push(likeArg(value));
  };

  const q = str(p.q, 500).trim();
  for (const rawToken of tokenizeQuery(q)) {
    const token = rawToken.trim();
    if (!token) continue;
    const m = token.match(/^([a-zA-Z]+):(.*)$/);
    if (m) {
      const key = m[1].toLowerCase();
      const val = m[2];
      if (key === 'from') { addLike(['m.from_name', 'm.from_email'], val); continue; }
      if (key === 'to') { addLike(['m.to_json', 'm.cc_json'], val); continue; }
      if (key === 'subject') { addLike(['m.subject'], val); continue; }
      if (key === 'has' && /^attach(ment)?s?$/i.test(val)) { where.push('EXISTS (SELECT 1 FROM attachments at WHERE at.message_id = m.id AND at.is_inline = 0)'); continue; }
      if (key === 'is' || key === 'in') {
        if (key === 'is' && /^unread$/i.test(val)) { where.push('m.is_read = 0'); continue; }
        if (key === 'is' && /^read$/i.test(val)) { where.push('m.is_read = 1'); continue; }
        if (key === 'is' && /^starred$/i.test(val)) { where.push('m.is_starred = 1'); continue; }
        if (key === 'is' && /^important$/i.test(val)) { where.push('m.is_important = 1'); continue; }
        if (key === 'is' && /^snoozed$/i.test(val)) { where.push('m.snoozed_until IS NOT NULL AND m.snoozed_until > ?'); args.push(now); continue; }
        if (key === 'in') {
          const box = val.toLowerCase();
          const su = ['inbox', 'sent', 'trash', 'spam', 'drafts', 'archive'].includes(box) ? box : '';
          if (su) { where.push('f.special_use = ?'); args.push(su); continue; }
          if (box === 'anywhere') continue;
        }
      }
      if (key === 'label') {
        const label = get<{ id: number }>('SELECT id FROM labels WHERE user_id = ? AND lower(name) = lower(?)', userId, val);
        if (label) { where.push('EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ?)'); args.push(label.id); }
        else { addLike(['m.subject', 'm.snippet', 'm.body_text'], val); }
        continue;
      }
      if (key === 'before' || key === 'after') {
        const t = Date.parse(val);
        if (!isNaN(t)) { where.push(key === 'before' ? 'm.date < ?' : 'm.date > ?'); args.push(new Date(t).toISOString()); continue; }
        if (/^\d{4}-\d{2}-\d{2}$/.test(val)) { where.push(key === 'before' ? 'm.date < ?' : 'm.date >= ?'); args.push(val); continue; }
      }
      if (key === 'larger' || key === 'smaller') {
        const size = parseSize(val);
        if (size) { where.push(key === 'larger' ? 'm.size > ?' : 'm.size < ?'); args.push(size); continue; }
      }
      if (key === 'newer' || key === 'older') {
        const t = Date.parse(val + 'T00:00:00Z');
        if (!isNaN(t)) { where.push(key === 'newer' ? 'm.date >= ?' : 'm.date < ?'); args.push(new Date(t).toISOString()); continue; }
      }
    }
    addLike(['m.subject', 'm.from_name', 'm.from_email', 'm.snippet', 'm.body_text', 'm.to_json'], token);
  }

  const addDateRange = (from: string, to: string) => {
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('m.date >= ?'); args.push(`${from}T00:00:00.000Z`); }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('m.date <= ?'); args.push(`${to}T23:59:59.999Z`); }
  };
  addDateRange(str(p.dateFrom, 10), str(p.dateTo, 10));
  if (str(p.from, 200).trim()) addLike(['m.from_name', 'm.from_email'], str(p.from, 200).trim());
  if (str(p.to, 200).trim()) addLike(['m.to_json', 'm.cc_json'], str(p.to, 200).trim());
  if (str(p.subject, 200).trim()) addLike(['m.subject'], str(p.subject, 200).trim());
  if (str(p.keyword, 200).trim()) addLike(['m.subject', 'm.snippet', 'm.body_text'], str(p.keyword, 200).trim());
  if (toBool(p.hasAttachment)) where.push('EXISTS (SELECT 1 FROM attachments at WHERE at.message_id = m.id AND at.is_inline = 0)');
  if (p.unread === '1' || p.unread === 1 || p.unread === true) where.push('m.is_read = 0');
  if (p.unread === '0' || p.unread === 0) where.push('m.is_read = 1');
  if (toBool(p.important)) where.push('m.is_important = 1');
  if (toBool(p.starred)) where.push('m.is_starred = 1');
  if (str(p.labelId, 20) && view !== 'label') {
    const label = get<{ id: number }>('SELECT id FROM labels WHERE id = ? AND user_id = ?', Number(p.labelId), userId);
    if (label) { where.push('EXISTS (SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id AND ml.label_id = ?)'); args.push(label.id); }
  }
  if (str(p.category, 30) && view !== 'category') { where.push('m.category = ?'); args.push(str(p.category, 30)); }
  return { where: where.join(' AND '), args, view, hasSearch };
}

function parseSize(v: string): number {
  const m = String(v).toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(k|m|g)?b?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  const mult = m[2] === 'g' ? 1e9 : m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1;
  return Math.floor(n * mult);
}

const SUMMARY_COLS = `m.id, m.account_id, m.folder_path, m.uid, m.thread_id, m.subject, m.from_name, m.from_email, m.to_json, m.cc_json, m.date, m.snippet,
  m.has_attachments, m.size, m.is_read, m.is_starred, m.is_important, m.is_draft, m.is_archived, m.is_answered, m.body_loaded, m.category, m.snoozed_until, m.otp_code,
  a.email AS account_email, a.color AS account_color, a.display_name AS account_name,
  f.special_use AS folder_special, f.name AS folder_name`;

api.get('/mail', requireAuth, (req, res) => {
  const userId = req.user!.id;
  const p = req.query as Record<string, any>;
  const { where, args, view } = buildWhere(userId, p);
  const page = Math.max(1, Math.min(10000, Number(p.page) || 1));
  const limit = Math.max(1, Math.min(200, Number(p.limit) || 50));
  const offset = (page - 1) * limit;
  const fromClause = `FROM messages m JOIN accounts a ON a.id = m.account_id LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path WHERE ${where}`;
  const wantThreads = p.threaded !== '0' && view !== 'snoozed' && !['sent', 'drafts', 'trash', 'spam'].includes(view);
  const sort = str(p.sort, 20) || 'newest';
  const orderThreaded =
    sort === 'oldest' ? 'date ASC, id ASC'
      : sort === 'unread' ? 'CASE WHEN thread_unread > 0 THEN 0 ELSE 1 END ASC, date DESC, id DESC'
        : sort === 'sender' ? 'lower(COALESCE(NULLIF(from_name, \'\'), from_email)) ASC, date DESC'
          : sort === 'largest' ? 'size DESC, date DESC'
            : 'date DESC, id DESC';
  const orderFlat =
    sort === 'oldest' ? 'm.date ASC, m.id ASC'
      : sort === 'unread' ? 'm.is_read ASC, m.date DESC, m.id DESC'
        : sort === 'sender' ? 'lower(COALESCE(NULLIF(m.from_name, \'\'), m.from_email)) ASC, m.date DESC'
          : sort === 'largest' ? 'm.size DESC, m.date DESC'
            : 'm.date DESC, m.id DESC';

  let messages: any[];
  let total: number;
  if (wantThreads) {
    total = get<{ c: number }>(`SELECT COUNT(*) AS c FROM (SELECT DISTINCT m.account_id, m.thread_id ${fromClause})`, ...args)?.c || 0;
    messages = all(
      `SELECT * FROM (
        SELECT ${SUMMARY_COLS},
          ROW_NUMBER() OVER (PARTITION BY m.account_id, m.thread_id ORDER BY m.date DESC, m.id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY m.account_id, m.thread_id) AS thread_count,
          SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) OVER (PARTITION BY m.account_id, m.thread_id) AS thread_unread,
          SUM(CASE WHEN m.is_starred = 1 THEN 1 ELSE 0 END) OVER (PARTITION BY m.account_id, m.thread_id) AS thread_starred,
          SUM(CASE WHEN m.is_important = 1 THEN 1 ELSE 0 END) OVER (PARTITION BY m.account_id, m.thread_id) AS thread_important
        ${fromClause}
      ) WHERE rn = 1 ORDER BY ${orderThreaded} LIMIT ? OFFSET ?`,
      ...args, limit, offset,
    );
  } else {
    total = get<{ c: number }>(`SELECT COUNT(*) AS c ${fromClause}`, ...args)?.c || 0;
    messages = all(
      `SELECT ${SUMMARY_COLS}, 1 AS thread_count, CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END AS thread_unread, m.is_starred AS thread_starred, m.is_important AS thread_important
       ${fromClause} ORDER BY ${orderFlat} LIMIT ? OFFSET ?`,
      ...args, limit, offset,
    ).map((r) => ({ ...r }));
  }

  // Attach labels for returned messages.
  const ids = messages.map((m) => m.id).filter((id) => id > 0);
  const labelMap = new Map<number, { id: number; name: string; color: string }[]>();
  if (ids.length) {
    for (const row of all<any>(
      `SELECT ml.message_id AS messageId, l.id, l.name, l.color FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE l.user_id = ? AND ml.message_id IN (${ids.map(() => '?').join(',')})`,
      userId, ...ids,
    )) {
      const arr = labelMap.get(row.messageId) || [];
      arr.push({ id: row.id, name: row.name, color: row.color });
      labelMap.set(row.messageId, arr);
    }
  }
  // Attach meeting/task extraction counts for returned messages.
  const meetingCounts = new Map<number, number>();
  const taskCounts = new Map<number, number>();
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    for (const row of all<{ messageId: number; c: number }>(
      `SELECT message_id AS messageId, COUNT(*) AS c FROM meetings WHERE user_id = ? AND status <> 'dismissed' AND message_id IN (${marks}) GROUP BY message_id`,
      userId, ...ids,
    )) meetingCounts.set(row.messageId, Number(row.c));
    for (const row of all<{ messageId: number; c: number }>(
      `SELECT message_id AS messageId, COUNT(*) AS c FROM tasks WHERE user_id = ? AND status IN ('suggested','confirmed') AND message_id IN (${marks}) GROUP BY message_id`,
      userId, ...ids,
    )) taskCounts.set(row.messageId, Number(row.c));
  }
  messages = messages.map((m) => ({ ...m, labels: labelMap.get(m.id) || [], thread_count: Number(m.thread_count || 1), thread_unread: Number(m.thread_unread || 0), thread_starred: Number(m.thread_starred || 0), thread_important: Number(m.thread_important || 0), insights: { meetings: meetingCounts.get(m.id) || 0, tasks: taskCounts.get(m.id) || 0 } }));
  res.json({ messages, total, page, limit, hasMore: offset + messages.length < total, view });
});

api.get('/mail/message/:id', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const row = get<any>('SELECT m.id, m.account_id, a.user_id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND a.user_id = ?', Number(req.params.id), userId);
  if (!row) throw new HttpError(404, 'Message not found.');
  const msg = await ensureBodyLoaded(row.id);
  if (!msg) throw new HttpError(404, 'Message not found.');
  const attachments = all('SELECT id, filename, content_type, size, is_inline FROM attachments WHERE message_id = ? ORDER BY id', msg.id);
  const labels = all<{ id: number }>('SELECT label_id AS id FROM message_labels WHERE message_id = ?', msg.id).map((l) => l.id);
  res.json({
    message: {
      ...msg,
      to: safeParse(msg.to_json), cc: safeParse(msg.cc_json), bcc: safeParse(msg.bcc_json), references: safeParse(msg.references_json),
      attachments, labels,
    },
  });
}));

function safeParse(s: string): any[] {
  try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

api.get('/mail/thread/:threadId', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const threadId = str(req.params.threadId, 400);
  const accountId = Number(req.query.accountId) || 0;
  if (!threadId) throw new HttpError(400, 'Missing thread.');
  const rows = all<any>(
    `SELECT m.*, a.email AS account_email, a.color AS account_color FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND m.thread_id = ? ${accountId ? 'AND m.account_id = ?' : ''} ORDER BY m.date ASC, m.id ASC LIMIT 60`,
    ...(accountId ? [userId, threadId, accountId] : [userId, threadId]),
  );
  if (!rows.length) throw new HttpError(404, 'Conversation not found.');
  // Make sure the newest few messages have bodies (needed to read the conversation).
  const unloaded = rows.filter((r) => !r.body_loaded).slice(-3);
  for (const r of unloaded) {
    try { await ensureBodyLoaded(r.id); } catch { /* keep as is */ }
  }
  const finalRows = all<any>(
    `SELECT m.*, a.email AS account_email, a.color AS account_color FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND m.thread_id = ? ${accountId ? 'AND m.account_id = ?' : ''} ORDER BY m.date ASC, m.id ASC LIMIT 60`,
    ...(accountId ? [userId, threadId, accountId] : [userId, threadId]),
  );
  const messages = finalRows.map((r) => {
    let summary = null;
    if (r.summary_json) {
      try { summary = JSON.parse(r.summary_json); } catch { summary = null; }
    }
    // Tracker Shield: strip invisible 1x1 tracking pixels & known open-tracking beacons.
    let bodyHtml = r.body_html || '';
    let trackersBlocked = 0;
    if (bodyHtml) {
      bodyHtml = bodyHtml.replace(/<img\b[^>]*>/gi, (tag: string) => {
        const isTiny = /\b(?:width|height)\s*=\s*["']?(?:0|1)(?:px)?["']?(?=[\s/>])/i.test(tag) ||
          /style\s*=\s*["'][^"']*\b(?:width|height)\s*:\s*(?:0|1)px/i.test(tag) ||
          /display\s*:\s*none|visibility\s*:\s*hidden/i.test(tag);
        const isBeacon = /(?:\/track\/open|\/wf\/open|\/t\/open|mailtrack|list-manage\.com\/track|open\.substack\.com|sendgrid\.net\/wf|hubspotlinks|ct\.sendgrid|pixel\.|beacon\.|\/o\/[a-z0-9_-]{12,}\.gif)/i.test(tag);
        if (isTiny || isBeacon) {
          trackersBlocked += 1;
          return '';
        }
        return tag;
      });
    }
    // Sender Trust check: warn if Reply-To points to a completely different domain than From.
    let trustWarning: string | null = null;
    const fromDom = (String(r.from_email || '').split('@')[1] || '').toLowerCase();
    const replyDom = (String(r.reply_to || '').match(/@([a-z0-9.-]+)/i)?.[1] || '').toLowerCase();
    if (fromDom && replyDom && fromDom !== replyDom && !replyDom.endsWith(`.${fromDom}`) && !fromDom.endsWith(`.${replyDom}`)) {
      trustWarning = `Reply-To domain (${replyDom}) differs from sender (${fromDom}). Verify before replying.`;
    }
    return {
      ...r,
      body_html: bodyHtml,
      trackersBlocked,
      trustWarning,
      summary,
      to: safeParse(r.to_json), cc: safeParse(r.cc_json), bcc: safeParse(r.bcc_json), references: safeParse(r.references_json),
      attachments: all('SELECT id, filename, content_type, size, is_inline FROM attachments WHERE message_id = ? ORDER BY id', r.id),
      labels: all<{ id: number }>('SELECT label_id AS id FROM message_labels WHERE message_id = ?', r.id).map((l) => l.id),
    };
  });
  res.json({ threadId, accountId: messages[0].account_id, messages });
}));

api.post('/mail/summarize', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const messageId = Number(req.body?.messageId);
  const force = !!req.body?.force;
  if (!messageId) throw new HttpError(400, 'Missing messageId.');
  const owned = get<any>(
    'SELECT m.id, m.summary_json FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND a.user_id = ?',
    messageId, userId,
  );
  if (!owned) throw new HttpError(404, 'Message not found.');
  if (!force && owned.summary_json) {
    try {
      const cached = JSON.parse(owned.summary_json);
      if (cached?.tldr && Array.isArray(cached?.bullets)) {
        res.json({ summary: cached, cached: true });
        return;
      }
    } catch { /* recompute */ }
  }
  const msg = await ensureBodyLoaded(messageId);
  if (!msg) throw new HttpError(404, 'Message not found.');
  const plainText = (msg.body_text && msg.body_text.trim()) || (msg.body_html ? htmlToText(msg.body_html) : msg.snippet || '');
  const summary = await summarizeEmail({
    subject: msg.subject || '',
    fromName: msg.from_name || '',
    fromEmail: msg.from_email || '',
    date: msg.date || nowIso(),
    text: plainText,
    otpCode: msg.otp_code || null,
    category: msg.category || 'primary',
  });
  run('UPDATE messages SET summary_json = ?, updated_at = ? WHERE id = ?', JSON.stringify(summary), nowIso(), messageId);
  res.json({ summary, cached: false });
}));

api.post('/mail/older', requireAuth, asyncRoute(async (req, res) => {
  const accountId = Number(req.body?.accountId);
  const folderPath = str(req.body?.folderPath, 500);
  const limit = Math.max(1, Math.min(100, Number(req.body?.limit) || 50));
  if (!accountId || !folderPath) throw new HttpError(400, 'Missing folder.');
  const n = await fetchOlderMessages(req.user!.id, accountId, folderPath, limit);
  res.json({ ok: true, loaded: n });
}));

api.post('/mail/action', requireAuth, asyncRoute(async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n: number) => n > 0).slice(0, 500) : [];
  const action = str(req.body?.action, 30) as MailAction;
  if (!ids.length) throw new HttpError(400, 'No messages selected.');
  const result = await applyMessageAction(req.user!.id, ids, action, typeof req.body?.value === 'string' ? req.body.value : undefined);
  res.json(result);
}));

api.post('/mail/labels', requireAuth, asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n: number) => n > 0).slice(0, 500) : [];
  const labelId = Number(req.body?.labelId);
  const add = !!req.body?.add;
  const label = get('SELECT id FROM labels WHERE id = ? AND user_id = ?', labelId, userId);
  if (!label) throw new HttpError(404, 'Label not found.');
  const owned = all<{ id: number }>(
    `SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE a.user_id = ? AND m.id IN (${ids.map(() => '?').join(',') || 'NULL'})`, userId, ...ids,
  );
  for (const m of owned) {
    if (add) run('INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?,?)', m.id, labelId);
    else run('DELETE FROM message_labels WHERE message_id = ? AND label_id = ?', m.id, labelId);
  }
  emitUser(userId, { type: 'refresh' });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

api.get('/attachments/:id', requireAuth, (req, res) => {
  const row = get<any>(
    `SELECT at.id, at.filename, at.content_type, at.size, at.is_inline, at.content, a.user_id
     FROM attachments at JOIN messages m ON m.id = at.message_id JOIN accounts a ON a.id = m.account_id WHERE at.id = ?`,
    Number(req.params.id),
  );
  if (!row || row.user_id !== req.user!.id || !row.content) throw new HttpError(404, 'Attachment not found.');
  const download = req.query.download === '1';
  const preview = req.query.preview === '1';
  const previewSafe = (preview || !!row.is_inline) && /^(image\/(png|jpe?g|gif|webp|bmp|avif)|application\/pdf|text\/plain)$/i.test(row.content_type) && !download;
  const asciiName = String(row.filename || 'attachment').replace(/[^\x20-\x7E]/g, '_').replace(/["\\\r\n]/g, '_');
  res.setHeader('Content-Type', previewSafe ? (row.content_type === 'text/plain' ? 'text/plain; charset=utf-8' : row.content_type) : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Content-Disposition', `${previewSafe ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(String(row.filename || 'attachment'))}`);
  res.send(Buffer.from(row.content));
});

// ---------------------------------------------------------------------------
// Drafts and compose
// ---------------------------------------------------------------------------

api.get('/drafts', requireAuth, (req, res) => {
  const rows = all<any>('SELECT * FROM local_drafts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200', req.user!.id);
  res.json({
    drafts: rows.map((r) => ({
      id: r.id, accountId: r.account_id, mode: r.mode, messageId: r.message_id,
      to: safeParse(r.to_json), cc: safeParse(r.cc_json), bcc: safeParse(r.bcc_json),
      subject: r.subject, bodyHtml: r.body_html, attachments: safeParse(r.attachments_json).map((a: any) => ({ filename: a.filename, contentType: a.contentType, size: Math.floor((a.content?.length || 0) * 3 / 4), content: a.content })),
      updatedAt: r.updated_at,
    })),
  });
});

api.post('/drafts', requireAuth, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const accountId = Number(b.accountId);
  if (!accountId) throw new HttpError(400, 'Choose a sending account.');
  const result = await saveDraft(req.user!.id, {
    id: b.id ? Number(b.id) : undefined, accountId, mode: b.mode, messageId: b.messageId ?? null,
    to: b.to, cc: b.cc, bcc: b.bcc, subject: b.subject, bodyHtml: b.bodyHtml, attachments: b.attachments,
    inReplyTo: b.inReplyTo, references: b.references,
  });
  res.json(result);
}));

api.delete('/drafts/:id', requireAuth, asyncRoute(async (req, res) => {
  await deleteDraft(req.user!.id, Number(req.params.id));
  res.json({ ok: true });
}));

api.post('/compose', requireAuth, asyncRoute(async (req, res) => {
  if (!rateLimit(`send:${req.user!.id}`, 60, 60_000)) throw new HttpError(429, 'Too many emails sent in one minute. Wait a moment.');
  const b = req.body || {};
  if (!Number(b.accountId)) throw new HttpError(400, 'Choose a sending account.');
  getOwnedAccount(req.user!.id, Number(b.accountId));
  try {
    const result = await submitCompose(req.user!.id, {
      accountId: Number(b.accountId), to: b.to, cc: b.cc, bcc: b.bcc, subject: b.subject, html: b.html, attachments: b.attachments,
      inReplyTo: b.inReplyTo, references: b.references, draftId: b.draftId ? Number(b.draftId) : undefined,
      scheduledAt: b.scheduledAt, fromName: b.fromName,
    });
    res.json(result);
  } catch (err: any) {
    if (err instanceof HttpError) throw err;
    audit(req.user!.id, 'mail.send_failed', String(err?.message || '').slice(0, 200), req);
    const msg = String(err?.message || 'Sending failed.');
    notifyUser(req.user!.id, { key: `sendfail:${Date.now()}`, type: 'failure', title: 'Email delivery failed', body: msg.slice(0, 160), link: '/?view=sent' });
    throw new HttpError(502, msg);
  }
}));

// ---------------------------------------------------------------------------
// Scheduled emails
// ---------------------------------------------------------------------------

api.get('/scheduled', requireAuth, (req, res) => {
  const rows = all<any>('SELECT s.*, a.email AS account_email FROM scheduled_emails s JOIN accounts a ON a.id = s.account_id WHERE s.user_id = ? ORDER BY s.send_at ASC LIMIT 200', req.user!.id);
  res.json({
    scheduled: rows.map((r) => {
      let payload: any = {};
      try { payload = JSON.parse(r.payload_json); } catch { /* ignore */ }
      return { id: r.id, accountId: r.account_id, accountEmail: r.account_email, to: payload.to || [], cc: payload.cc || [], bcc: payload.bcc || [], subject: payload.subject || '', bodyHtml: payload.html || '', sendAt: r.send_at, status: r.status, error: r.error, createdAt: r.created_at, sentAt: r.sent_at };
    }),
  });
});

api.delete('/scheduled/:id', requireAuth, (req, res) => {
  const row = get<{ id: number; status: string }>('SELECT id, status FROM scheduled_emails WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  if (!row) throw new HttpError(404, 'Scheduled email not found.');
  if (row.status === 'scheduled' || row.status === 'failed') run('DELETE FROM scheduled_emails WHERE id = ?', row.id);
  else throw new HttpError(400, 'This email was already sent.');
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Notifications and push
// ---------------------------------------------------------------------------

api.get('/notifications', requireAuth, (req, res) => {
  const rows = all('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 60', req.user!.id);
  const unread = get<{ c: number }>('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND is_read = 0', req.user!.id)?.c || 0;
  res.json({ notifications: rows, unread });
});

api.post('/notifications/read', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n: number) => n > 0) : null;
  if (ids && ids.length) {
    for (const id of ids) run('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', id, req.user!.id);
  } else {
    run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', req.user!.id);
  }
  res.json({ ok: true });
});

api.delete('/notifications/:id', requireAuth, (req, res) => {
  run('DELETE FROM notifications WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  res.json({ ok: true });
});

api.get('/push/key', requireAuth, (_req, res) => {
  res.json({ publicKey: getVapid().publicKey });
});

api.post('/push/subscribe', requireAuth, (req, res) => {
  const sub = req.body?.subscription || req.body;
  const endpoint = str(sub?.endpoint, 1000);
  const p256dh = str(sub?.keys?.p256dh, 300);
  const auth = str(sub?.keys?.auth, 300);
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) throw new HttpError(400, 'Invalid push subscription.');
  run(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, created_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, user_agent = excluded.user_agent`,
    req.user!.id, endpoint, p256dh, auth, String(req.headers['user-agent'] || '').slice(0, 300), nowIso(),
  );
  res.json({ ok: true });
});

api.post('/push/unsubscribe', requireAuth, (req, res) => {
  const endpoint = str(req.body?.endpoint, 1000);
  if (endpoint) run('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', endpoint, req.user!.id);
  res.json({ ok: true });
});

api.post('/push/test', requireAuth, asyncRoute(async (req, res) => {
  await sendPushToUserTest(req.user!.id);
  notifyUser(req.user!.id, { key: `test:${Date.now()}`, type: 'new_mail', title: 'Test notification', body: 'In-app notifications work. Push is sent if this device subscribed.', link: '/' });
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Server-Sent Events
// ---------------------------------------------------------------------------

api.get('/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
  const unsubscribe = onUser(req.user!.id, (event) => {
    try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* closed */ }
  });
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

export function isPushConfigured() {
  return !!process.env.VAPID_PUBLIC_KEY || all('SELECT id FROM push_subscriptions LIMIT 1').length > 0;
}
