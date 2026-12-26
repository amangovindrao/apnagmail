import { all, get, nowIso, run } from './db.ts';
import { notifyUser } from './notify.ts';
import { emitUser } from './bus.ts';
import { detectOtp } from './extract/otp.ts';
import { categorizeEmail } from './extract/categorize.ts';
import { extractRuleBased, isAutomatedSender, mergeInsights } from './extract/insights.ts';
import { aiExtract, aiConfigured } from './ai.ts';
import { formatInTz, safeTimeZone } from './tz.ts';
import { getSettings } from './auth.ts';
import type { MessageRow } from './mail/types.ts';

interface ProcessOpts {
  special: string; // inbox, sent, drafts, trash, spam, archive, flagged, '' (custom folder)
  isNew: boolean;
  notify?: boolean;
}

function upsertContact(userId: number, email: string, name: string, when: string) {
  const e = (email || '').toLowerCase().trim();
  if (!e || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return;
  run(
    `INSERT INTO contacts (user_id, email, name, last_contacted_at, created_at) VALUES (?,?,?,?,?)
     ON CONFLICT(user_id, email) DO UPDATE SET
       name = CASE WHEN excluded.name <> '' AND (contacts.name = '' OR excluded.last_contacted_at > COALESCE(contacts.last_contacted_at, '')) THEN excluded.name ELSE contacts.name END,
       last_contacted_at = CASE WHEN COALESCE(excluded.last_contacted_at,'') > COALESCE(contacts.last_contacted_at,'') THEN excluded.last_contacted_at ELSE contacts.last_contacted_at END`,
    userId, e, (name || '').slice(0, 120), when, nowIso(),
  );
}

function parseList(json: string): { name: string; email: string }[] {
  try {
    const arr = JSON.parse(json || '[]');
    return Array.isArray(arr) ? arr.filter((a) => a && typeof a.email === 'string') : [];
  } catch {
    return [];
  }
}

export interface ProcessResult {
  otp: string | null;
  meetingsCreated: number[];
  tasksCreated: number[];
}

/**
 * Runs OTP detection, category assignment, contact capture, meeting/task extraction
 * and notifications for one stored message. Safe to call more than once.
 */
export async function processMessage(messageId: number, opts: ProcessOpts): Promise<ProcessResult> {
  const result: ProcessResult = { otp: null, meetingsCreated: [], tasksCreated: [] };
  const msg = get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
  if (!msg) return result;
  const account = get<{ id: number; user_id: number; email: string; display_name: string }>('SELECT id, user_id, email, display_name FROM accounts WHERE id = ?', msg.account_id);
  if (!account) return result;
  const user = get<{ id: number; timezone: string }>('SELECT id, timezone FROM users WHERE id = ?', account.user_id);
  const settings = getSettings(account.user_id);
  const isFromSelf = msg.from_email.toLowerCase() === account.email.toLowerCase();
  const inInbox = opts.special === 'inbox';

  // ----- OTP detection -----
  const otp = detectOtp(msg.subject, msg.body_text || '') || msg.otp_code || null;
  if (otp !== msg.otp_code) run('UPDATE messages SET otp_code = ? WHERE id = ?', otp, msg.id);
  result.otp = otp;

  // ----- Category -----
  const category = categorizeEmail({
    subject: msg.subject, text: msg.body_text || '', fromEmail: msg.from_email,
    listUnsubscribe: !!msg.list_unsubscribe, otp,
  });
  run('UPDATE messages SET category = ? WHERE id = ?', category, msg.id);

  // ----- Contacts -----
  const contactTime = msg.date || nowIso();
  upsertContact(account.user_id, msg.from_email, msg.from_name, contactTime);
  for (const t of parseList(msg.to_json)) if (t.email.toLowerCase() !== account.email.toLowerCase()) upsertContact(account.user_id, t.email, t.name, contactTime);
  for (const t of parseList(msg.cc_json)) if (t.email.toLowerCase() !== account.email.toLowerCase()) upsertContact(account.user_id, t.email, t.name, contactTime);

  // ----- Meeting and task extraction -----
  const shouldAnalyze =
    opts.isNew && inInbox && !isFromSelf && !!msg.body_loaded && !!msg.body_text &&
    !isAutomatedSender(msg.from_email) && category !== 'promotions' && category !== 'social' && !msg.is_draft;

  if (shouldAnalyze && msg.body_text) {
    const tz = safeTimeZone(user?.timezone, 'UTC');
    const input = {
      subject: msg.subject,
      text: msg.body_text,
      fromEmail: msg.from_email,
      fromName: msg.from_name,
      to: parseList(msg.to_json),
      cc: parseList(msg.cc_json),
      date: new Date(msg.date || Date.now()),
      timezone: tz,
      accountEmail: account.email,
    };
    let insights = extractRuleBased(input);
    if (aiConfigured()) {
      const ai = await aiExtract(input);
      if (ai) insights = mergeInsights(insights, ai);
    }
    for (const m of insights.meetings.slice(0, 3)) {
      const dup = get('SELECT id FROM meetings WHERE message_id = ? AND lower(title) = lower(?)', msg.id, m.title);
      if (dup) continue;
      const r = run(
        `INSERT INTO meetings (user_id, account_id, message_id, title, starts_at, time_known, timezone, location, link, participants_json, purpose, status, source, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, 'suggested', ?, ?, ?)`,
        account.user_id, account.id, msg.id, m.title, m.startsAt, m.timeKnown ? 1 : 0, m.timezone, m.location, m.link,
        JSON.stringify(m.participants), m.purpose, m.source, nowIso(), nowIso(),
      );
      result.meetingsCreated.push(r.lastInsertRowid);
      const whenText = m.startsAt ? formatInTz(new Date(m.startsAt), m.timezone, m.timeKnown ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }) + (m.timeKnown ? '' : ' (time not stated)') : 'time not stated';
      notifyUser(account.user_id, {
        key: `meeting:${r.lastInsertRowid}`,
        type: 'meeting',
        title: `Meeting suggested: ${m.title}`,
        body: `From ${msg.from_name || msg.from_email} · ${whenText}`,
        link: `/?view=meetings&focus=${r.lastInsertRowid}`,
        accountId: account.id,
      });
    }
    for (const t of insights.tasks.slice(0, 4)) {
      const dup = get('SELECT id FROM tasks WHERE message_id = ? AND lower(title) = lower(?)', msg.id, t.title);
      if (dup) continue;
      const r = run(
        `INSERT INTO tasks (user_id, account_id, message_id, title, description, deadline, priority, status, source, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?, 'suggested', ?, ?, ?)`,
        account.user_id, account.id, msg.id, t.title, t.description, t.deadline, t.priority, t.source, nowIso(), nowIso(),
      );
      result.tasksCreated.push(r.lastInsertRowid);
      notifyUser(account.user_id, {
        key: `task:${r.lastInsertRowid}`,
        type: 'task',
        title: `Task suggested: ${t.title}`,
        body: t.deadline ? `Due ${t.deadline} · from ${msg.from_name || msg.from_email}` : `From ${msg.from_name || msg.from_email}`,
        link: `/?view=tasks&focus=${r.lastInsertRowid}`,
        accountId: account.id,
      });
    }
  }

  // ----- VIP / Muted check -----
  const senderLower = (msg.from_email || '').toLowerCase();
  const isVip = !!get('SELECT id FROM vip_senders WHERE user_id = ? AND lower(email) = ?', account.user_id, senderLower);
  const isMuted = !!get('SELECT id FROM muted_senders WHERE user_id = ? AND lower(email) = ?', account.user_id, senderLower);

  // ----- Auto-important -----
  let important = !!msg.is_important;
  if (!important && opts.isNew && inInbox && !isFromSelf) {
    if (isVip) important = true;
    else if (result.meetingsCreated.length || result.tasksCreated.length) important = true;
    else if (category === 'work' && !msg.list_unsubscribe) important = true;
  }
  if (important !== !!msg.is_important) run('UPDATE messages SET is_important = 1 WHERE id = ?', msg.id);

  // ----- Auto-Rules (User-defined 1-tap inbox rules) -----
  if (opts.isNew && inInbox && !isFromSelf) {
    const rules = all<{ id: number; match_type: string; match_value: string; action_type: string; action_value: string }>(
      'SELECT id, match_type, match_value, action_type, action_value FROM auto_rules WHERE user_id = ?',
      account.user_id,
    );
    const subjLower = (msg.subject || '').toLowerCase();
    for (const rule of rules) {
      const mv = (rule.match_value || '').toLowerCase();
      const matched =
        (rule.match_type === 'from' && senderLower === mv) ||
        (rule.match_type === 'domain' && senderLower.endsWith(`@${mv.replace(/^@/, '')}`)) ||
        (rule.match_type === 'subject' && subjLower.includes(mv));
      if (!matched) continue;
      if (rule.action_type === 'archive') run('UPDATE messages SET is_archived = 1, updated_at = ? WHERE id = ?', nowIso(), msg.id);
      else if (rule.action_type === 'important') { important = true; run('UPDATE messages SET is_important = 1, updated_at = ? WHERE id = ?', nowIso(), msg.id); }
      else if (rule.action_type === 'star') run('UPDATE messages SET is_starred = 1, updated_at = ? WHERE id = ?', nowIso(), msg.id);
      else if (rule.action_type === 'read') run('UPDATE messages SET is_read = 1, updated_at = ? WHERE id = ?', nowIso(), msg.id);
      else if (rule.action_type === 'trash') {
        const tf = get<{ path: string }>("SELECT path FROM folders WHERE account_id = ? AND special_use = 'trash' LIMIT 1", msg.account_id);
        if (tf) run('UPDATE OR IGNORE messages SET folder_path = ?, updated_at = ? WHERE id = ?', tf.path, nowIso(), msg.id);
      } else if (rule.action_type === 'label' && rule.action_value) {
        const lbl = get<{ id: number }>('SELECT id FROM labels WHERE user_id = ? AND lower(name) = lower(?)', account.user_id, rule.action_value);
        if (lbl) run('INSERT OR IGNORE INTO message_labels (message_id, label_id) VALUES (?, ?)', msg.id, lbl.id);
      } else if (rule.action_type === 'task') {
        run(
          'INSERT INTO tasks (user_id, account_id, message_id, title, description, priority, status, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          account.user_id, msg.account_id, msg.id, (msg.subject || 'Follow up').slice(0, 140), (msg.snippet || '').slice(0, 400), 'normal', 'confirmed', 'rule', nowIso(), nowIso(),
        );
      }
    }
  }

  // ----- New mail notification -----
  if (opts.isNew && opts.notify !== false && inInbox && !isFromSelf) {
    const sender = msg.from_name || msg.from_email;
    if (otp) {
      notifyUser(account.user_id, {
        key: `mail:${msg.id}`,
        type: 'otp',
        title: `Verification code from ${sender}`,
        body: settings.otpInNotifications ? `Code: ${otp} · Open Apna Gmail to copy it.` : 'A verification code arrived. Open Apna Gmail to copy it.',
        link: `/?open=${msg.id}&otp=1`,
        accountId: account.id,
      });
    } else if (!isMuted) {
      notifyUser(account.user_id, {
        key: `mail:${msg.id}`,
        type: isVip ? 'important' : 'new_mail',
        title: isVip ? `VIP · ${sender}` : sender,
        body: `${msg.subject || '(no subject)'}${msg.snippet ? ` — ${msg.snippet}` : ''}`.slice(0, 180),
        link: `/?open=${msg.id}`,
        accountId: account.id,
      });
    }
  }

  emitUser(account.user_id, { type: 'mail-updated', accountId: account.id, messageId: msg.id, folder: msg.folder_path });
  if (result.meetingsCreated.length || result.tasksCreated.length || (opts.isNew && inInbox)) {
    emitUser(account.user_id, { type: 'refresh' });
  }
  return result;
}

/** Re-runs classification for messages that were analyzed before their body was loaded. */
export async function analyzePendingBody(messageId: number, special: string) {
  const msg = get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
  if (!msg || !msg.body_loaded) return;
  await processMessage(messageId, { special, isNew: true, notify: false });
}

export function unreadCounts(userId: number): { accountId: number; path: string; unread: number; total: number }[] {
  return all(
    `SELECT f.account_id AS accountId, f.path, f.unread_count AS unread, f.total_count AS total
     FROM folders f JOIN accounts a ON a.id = f.account_id WHERE a.user_id = ?`,
    userId,
  );
}
