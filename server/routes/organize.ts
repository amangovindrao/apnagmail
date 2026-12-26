import { Router } from 'express';
import { all, get, nowIso, run } from '../db.ts';
import { getSettings, requireAuth } from '../auth.ts';
import { asyncRoute, HttpError, parseEmailList, str, isEmail, normEmail, audit } from '../util.ts';
import { emitUser } from '../bus.ts';
import { isValidTimeZone, formatInTz } from '../tz.ts';
import { deliverScheduled } from '../mail/actions.ts';

export const organize = Router();
organize.use(requireAuth);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// OTP list
// ---------------------------------------------------------------------------

organize.get('/otp', (req, res) => {
  const userId = req.user!.id;
  const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = all<any>(
    `SELECT m.id, m.otp_code, m.subject, m.from_name, m.from_email, m.date, m.is_read, m.account_id, m.folder_path, a.email AS account_email
     FROM messages m JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND m.otp_code IS NOT NULL AND COALESCE(f.special_use,'') NOT IN ('trash','spam','sent','drafts') AND m.date >= ?
     ORDER BY m.date DESC LIMIT 60`, userId, since,
  );
  res.json({ otps: rows });
});

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

function serializeTask(t: any) {
  return {
    id: t.id, accountId: t.account_id, messageId: t.message_id, title: t.title, description: t.description,
    deadline: t.deadline, remindAt: t.remind_at || null, priority: t.priority, status: t.status, source: t.source,
    createdAt: t.created_at, updatedAt: t.updated_at,
    email: t.email_id ? {
      id: t.email_id, subject: t.email_subject, fromName: t.email_from_name, fromEmail: t.email_from_email,
      date: t.email_date, snippet: t.email_snippet, accountEmail: t.email_account,
    } : null,
  };
}

const TASK_SELECT = `SELECT t.*, m.id AS email_id, m.subject AS email_subject, m.from_name AS email_from_name, m.from_email AS email_from_email,
  m.date AS email_date, m.snippet AS email_snippet, a.email AS email_account
  FROM tasks t LEFT JOIN messages m ON m.id = t.message_id LEFT JOIN accounts a ON a.id = m.account_id`;

organize.get('/tasks', (req, res) => {
  const rows = all<any>(`${TASK_SELECT} WHERE t.user_id = ? ORDER BY CASE WHEN t.status = 'done' THEN 1 ELSE 0 END, COALESCE(t.deadline, '9999') ASC, t.created_at DESC LIMIT 300`, req.user!.id);
  res.json({ tasks: rows.map(serializeTask) });
});

organize.post('/tasks', (req, res) => {
  const b = req.body || {};
  const title = str(b.title, 200).trim();
  if (!title) throw new HttpError(400, 'Task title is required.');
  const deadline = typeof b.deadline === 'string' && DATE_RE.test(b.deadline.slice(0, 10)) ? b.deadline.slice(0, 10) : null;
  const priority = ['high', 'normal', 'low'].includes(b.priority) ? b.priority : 'normal';
  const now = nowIso();
  const r = run(
    `INSERT INTO tasks (user_id, account_id, message_id, title, description, deadline, priority, status, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    req.user!.id, b.accountId ? Number(b.accountId) : null, b.messageId ? Number(b.messageId) : null, title, str(b.description, 1000), deadline, priority, 'confirmed', 'manual', now, now,
  );
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ task: serializeTask(get<any>(`${TASK_SELECT} WHERE t.id = ?`, r.lastInsertRowid)) });
});

organize.patch('/tasks/:id', (req, res) => {
  const t = get<any>('SELECT * FROM tasks WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  if (!t) throw new HttpError(404, 'Task not found.');
  const b = req.body || {};
  const sets: string[] = [];
  const args: any[] = [];
  if (typeof b.title === 'string' && b.title.trim()) { sets.push('title = ?'); args.push(str(b.title, 200).trim()); }
  if (typeof b.description === 'string') { sets.push('description = ?'); args.push(str(b.description, 1000)); }
  if (b.deadline === null || b.deadline === '') { sets.push('deadline = NULL'); }
  else if (typeof b.deadline === 'string' && DATE_RE.test(b.deadline.slice(0, 10))) { sets.push('deadline = ?'); args.push(b.deadline.slice(0, 10)); sets.push('notified_at = NULL'); }
  if (b.remindAt === null || b.remindAt === '') { sets.push('remind_at = NULL'); }
  else if (typeof b.remindAt === 'string' && !isNaN(new Date(b.remindAt).getTime())) {
    sets.push('remind_at = ?'); args.push(new Date(b.remindAt).toISOString());
    sets.push('notified_at = NULL');
  }
  if (['high', 'normal', 'low'].includes(b.priority)) { sets.push('priority = ?'); args.push(b.priority); }
  if (['suggested', 'confirmed', 'done', 'dismissed'].includes(b.status)) {
    sets.push('status = ?'); args.push(b.status);
    if (b.status === 'confirmed') sets.push('notified_at = NULL');
  }
  if (sets.length) {
    sets.push('updated_at = ?'); args.push(nowIso());
    run(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, ...args, t.id);
  }
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ task: serializeTask(get<any>(`${TASK_SELECT} WHERE t.id = ?`, t.id)) });
});

organize.delete('/tasks/:id', (req, res) => {
  run('DELETE FROM tasks WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------

function serializeMeeting(m: any, tz: string) {
  let participants: string[] = [];
  try { participants = JSON.parse(m.participants_json || '[]'); } catch { /* ignore */ }
  return {
    id: m.id, accountId: m.account_id, messageId: m.message_id, title: m.title, startsAt: m.starts_at, timeKnown: !!m.time_known,
    timezone: m.timezone, location: m.location, link: m.link, participants, purpose: m.purpose, status: m.status, source: m.source,
    createdAt: m.created_at, updatedAt: m.updated_at,
    displayTime: m.starts_at ? formatInTz(new Date(m.starts_at), m.timezone || tz, m.time_known ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' }) : '',
    email: m.email_id ? {
      id: m.email_id, subject: m.email_subject, fromName: m.email_from_name, fromEmail: m.email_from_email,
      date: m.email_date, snippet: m.email_snippet, accountEmail: m.email_account,
    } : null,
  };
}

const MEETING_SELECT = `SELECT mt.*, m.id AS email_id, m.subject AS email_subject, m.from_name AS email_from_name, m.from_email AS email_from_email,
  m.date AS email_date, m.snippet AS email_snippet, a.email AS email_account
  FROM meetings mt LEFT JOIN messages m ON m.id = mt.message_id LEFT JOIN accounts a ON a.id = m.account_id`;

organize.get('/meetings', (req, res) => {
  const tz = getSettings(req.user!.id).timezone || req.user!.timezone || 'UTC';
  const rows = all<any>(
    `${MEETING_SELECT} WHERE mt.user_id = ? AND mt.status <> 'dismissed' ORDER BY CASE WHEN mt.status = 'suggested' THEN 0 ELSE 1 END, COALESCE(mt.starts_at, '9999') ASC, mt.created_at DESC LIMIT 200`,
    req.user!.id,
  );
  res.json({ meetings: rows.map((m) => serializeMeeting(m, tz)) });
});

function meetingFieldsFromBody(b: any, existing?: any) {
  const out: Record<string, any> = {};
  if (typeof b.title === 'string' && b.title.trim()) out.title = str(b.title, 200).trim();
  if (typeof b.startsAt === 'string' && b.startsAt) {
    const d = new Date(b.startsAt);
    if (isNaN(d.getTime())) throw new HttpError(400, 'Invalid meeting date or time.');
    out.starts_at = d.toISOString();
  } else if (b.startsAt === null || b.startsAt === '') {
    out.starts_at = null;
  }
  if (b.timeKnown !== undefined) out.time_known = b.timeKnown ? 1 : 0;
  else if (typeof b.startsAt === 'string' && b.startsAt && !/T\d{2}:\d{2}/.test(b.startsAt)) out.time_known = 0;
  if (typeof b.timezone === 'string' && b.timezone) {
    if (!isValidTimeZone(b.timezone)) throw new HttpError(400, 'Unknown time zone.');
    out.timezone = b.timezone;
  }
  if (typeof b.location === 'string') out.location = str(b.location, 200);
  if (typeof b.link === 'string') {
    const link = str(b.link, 500).trim();
    if (link && !/^https?:\/\//i.test(link)) throw new HttpError(400, 'The meeting link must start with http:// or https://');
    out.link = link;
  }
  if (typeof b.purpose === 'string') out.purpose = str(b.purpose, 500);
  if (Array.isArray(b.participants)) out.participants_json = JSON.stringify(b.participants.map((p: any) => str(String(p), 200)).filter(Boolean).slice(0, 30));
  if (['suggested', 'confirmed', 'dismissed'].includes(b.status)) {
    out.status = b.status;
    if (b.status === 'confirmed') out.reminded_at = null;
  }
  if (!existing && !out.title) throw new HttpError(400, 'Meeting title is required.');
  return out;
}

organize.post('/meetings', (req, res) => {
  const f = meetingFieldsFromBody(req.body || {});
  const tz = getSettings(req.user!.id).timezone || req.user!.timezone || 'UTC';
  const now = nowIso();
  const r = run(
    `INSERT INTO meetings (user_id, account_id, title, starts_at, time_known, timezone, location, link, participants_json, purpose, status, source, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, 'manual', ?, ?)`,
    req.user!.id, req.body?.accountId ? Number(req.body.accountId) : null, f.title || 'Meeting', f.starts_at ?? null, f.time_known ?? (f.starts_at ? 1 : 0),
    f.timezone || tz, f.location || '', f.link || '', f.participants_json || '[]', f.purpose || '', f.status || 'confirmed', now, now,
  );
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ meeting: serializeMeeting(get<any>(`${MEETING_SELECT} WHERE mt.id = ?`, r.lastInsertRowid), tz) });
});

organize.patch('/meetings/:id', (req, res) => {
  const tz = getSettings(req.user!.id).timezone || req.user!.timezone || 'UTC';
  const m = get<any>('SELECT * FROM meetings WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  if (!m) throw new HttpError(404, 'Meeting not found.');
  const f = meetingFieldsFromBody(req.body || {}, m);
  const keys = Object.keys(f);
  if (keys.length) {
    const sets = keys.map((k) => `${k} = ?`);
    run(`UPDATE meetings SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => f[k]), nowIso(), m.id);
  }
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ meeting: serializeMeeting(get<any>(`${MEETING_SELECT} WHERE mt.id = ?`, m.id), tz) });
});

organize.delete('/meetings/:id', (req, res) => {
  run('DELETE FROM meetings WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Important hub
// ---------------------------------------------------------------------------

organize.get('/important', (req, res) => {
  const userId = req.user!.id;
  const now = nowIso();
  const tz = getSettings(userId).timezone || req.user!.timezone || 'UTC';
  const emails = all<any>(
    `SELECT m.id, m.account_id, m.folder_path, m.thread_id, m.subject, m.from_name, m.from_email, m.to_json, m.date, m.snippet, m.has_attachments,
            m.is_read, m.is_starred, m.is_important, m.otp_code, m.category, a.email AS account_email, a.color AS account_color, f.special_use AS folder_special
     FROM messages m JOIN accounts a ON a.id = m.account_id LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND m.is_important = 1 AND COALESCE(f.special_use,'') NOT IN ('trash','spam','drafts') AND (m.snoozed_until IS NULL OR m.snoozed_until <= ?)
     ORDER BY m.date DESC LIMIT 30`, userId, now,
  );
  const meetingRows = all<any>(`${MEETING_SELECT} WHERE mt.user_id = ? AND mt.status <> 'dismissed' ORDER BY COALESCE(mt.starts_at,'9999') ASC LIMIT 30`, userId);
  const meetings = meetingRows.map((m) => serializeMeeting(m, tz));
  const taskRows = all<any>(`${TASK_SELECT} WHERE t.user_id = ? AND t.status IN ('suggested','confirmed') ORDER BY COALESCE(t.deadline,'9999') ASC, t.created_at DESC LIMIT 40`, userId);
  const tasks = taskRows.map(serializeTask);
  // Follow-ups: emails you sent 3+ days ago that got no reply and have no other messages in the thread.
  const followUps = all<any>(
    `SELECT m.id, m.account_id, m.folder_path, m.thread_id, m.subject, m.to_json, m.date, m.snippet, a.email AS account_email
     FROM messages m JOIN accounts a ON a.id = m.account_id JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND f.special_use = 'sent' AND m.date <= ? AND m.date >= ? AND m.is_answered = 0
       AND (SELECT COUNT(*) FROM messages m2 WHERE m2.account_id = m.account_id AND m2.thread_id = m.thread_id) = 1
     ORDER BY m.date DESC LIMIT 8`,
    userId, new Date(Date.now() - 3 * 86400_000).toISOString(), new Date(Date.now() - 30 * 86400_000).toISOString(),
  ).map((r) => ({ ...r, to: JSON.parse(r.to_json || '[]') }));

  const explicitFollowUps = all<any>(
    `SELECT fu.id, fu.account_id, fu.message_id, fu.thread_id, fu.subject, fu.recipient, fu.remind_at AS remindAt, fu.status, a.email AS account_email
     FROM follow_ups fu LEFT JOIN accounts a ON a.id = fu.account_id
     WHERE fu.user_id = ? AND fu.status IN ('pending','replied')
     ORDER BY fu.remind_at ASC LIMIT 20`,
    userId,
  );

  res.json({ emails, meetings: meetings.filter((m) => m.status === 'suggested' || (m.startsAt && m.startsAt >= now) || m.status === 'confirmed').slice(0, 12), tasks, followUps, reminders: explicitFollowUps });
});

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

organize.get('/contacts', (req, res) => {
  const userId = req.user!.id;
  const q = str(req.query.q, 100).trim().toLowerCase();
  const like = `%${q}%`;
  const select = `SELECT c.*, (
      SELECT COUNT(*) FROM messages m JOIN accounts a ON a.id = m.account_id
      WHERE a.user_id = c.user_id AND (lower(m.from_email) = c.email OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?)
    ) AS message_count,
    (SELECT MAX(m.date) FROM messages m JOIN accounts a ON a.id = m.account_id WHERE a.user_id = c.user_id AND (lower(m.from_email) = c.email OR lower(m.to_json) LIKE ?)) AS last_message_at
    FROM contacts c WHERE c.user_id = ?`;
  const order = ` ORDER BY COALESCE(last_message_at, c.last_contacted_at, '') DESC LIMIT 500`;
  const rows = q
    ? all<any>(`${select} AND (lower(c.name) LIKE ? OR lower(c.email) LIKE ? OR lower(c.organization) LIKE ?)${order}`, `%${q}%`, `%${q}%`, `%${q}%`, userId, like, like, like)
    : all<any>(`${select}${order}`, '%', '%', '%', userId);
  res.json({
    contacts: rows.map((c) => ({
      id: c.id, email: c.email, name: c.name, organization: c.organization, notes: c.notes,
      lastContactedAt: c.last_message_at || c.last_contacted_at, messageCount: c.message_count, createdAt: c.created_at,
    })),
  });
});

organize.post('/contacts', (req, res) => {
  const b = req.body || {};
  const email = normEmail(str(b.email, 320));
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email address.');
  const name = str(b.name, 120).trim();
  const organization = str(b.organization, 160).trim();
  const notes = str(b.notes, 1000);
  const now = nowIso();
  run(
    `INSERT INTO contacts (user_id, email, name, organization, notes, created_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(user_id, email) DO UPDATE SET name = excluded.name, organization = excluded.organization, notes = excluded.notes`,
    req.user!.id, email, name || email.split('@')[0], organization, notes, now,
  );
  const c = get<any>('SELECT * FROM contacts WHERE user_id = ? AND email = ?', req.user!.id, email);
  audit(req.user!.id, 'contact.save', email, req);
  res.json({ contact: { id: c.id, email: c.email, name: c.name, organization: c.organization, notes: c.notes, lastContactedAt: c.last_contacted_at, messageCount: 0, createdAt: c.created_at } });
});

organize.patch('/contacts/:id', (req, res) => {
  const c = get<any>('SELECT * FROM contacts WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  if (!c) throw new HttpError(404, 'Contact not found.');
  const b = req.body || {};
  if (typeof b.name === 'string') run('UPDATE contacts SET name = ? WHERE id = ?', str(b.name, 120).trim(), c.id);
  if (typeof b.organization === 'string') run('UPDATE contacts SET organization = ? WHERE id = ?', str(b.organization, 160).trim(), c.id);
  if (typeof b.notes === 'string') run('UPDATE contacts SET notes = ? WHERE id = ?', str(b.notes, 1000), c.id);
  if (typeof b.email === 'string' && isEmail(normEmail(b.email))) {
    const email = normEmail(b.email);
    if (email !== c.email && !get('SELECT id FROM contacts WHERE user_id = ? AND email = ?', req.user!.id, email)) {
      run('UPDATE contacts SET email = ? WHERE id = ?', email, c.id);
    }
  }
  const row = get<any>('SELECT * FROM contacts WHERE id = ?', c.id);
  res.json({ contact: { id: row.id, email: row.email, name: row.name, organization: row.organization, notes: row.notes, lastContactedAt: row.last_contacted_at, messageCount: 0, createdAt: row.created_at } });
});

organize.delete('/contacts/:id', (req, res) => {
  run('DELETE FROM contacts WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  res.json({ ok: true });
});

organize.get('/contacts/:id/conversations', (req, res) => {
  const userId = req.user!.id;
  const c = get<any>('SELECT * FROM contacts WHERE id = ? AND user_id = ?', Number(req.params.id), userId);
  if (!c) throw new HttpError(404, 'Contact not found.');
  const email = String(c.email).toLowerCase();
  const like = `%${email}%`;
  const rows = all<any>(
    `SELECT m.id, m.account_id, m.thread_id, m.subject, m.from_name, m.from_email, m.date, m.snippet, m.is_read, a.email AS account_email, a.color AS account_color
     FROM messages m JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND COALESCE(f.special_use,'') NOT IN ('trash','spam')
       AND (lower(m.from_email) = ? OR lower(m.to_json) LIKE ? OR lower(m.cc_json) LIKE ?)
     ORDER BY m.date DESC LIMIT 12`,
    userId, email, like, like,
  );
  res.json({ conversations: rows });
});

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

organize.get('/labels', (req, res) => {
  const labels = all<any>(
    `SELECT l.id, l.name, l.color, (SELECT COUNT(*) FROM message_labels ml JOIN messages m ON m.id = ml.message_id JOIN accounts a ON a.id = m.account_id WHERE ml.label_id = l.id AND a.user_id = l.user_id) AS count
     FROM labels l WHERE l.user_id = ? ORDER BY l.name`, req.user!.id,
  );
  res.json({ labels });
});

organize.post('/labels', (req, res) => {
  const name = str(req.body?.name, 60).trim();
  if (!name) throw new HttpError(400, 'Label name is required.');
  const color = typeof req.body?.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(req.body.color) ? req.body.color : '#1f5eff';
  if (get('SELECT id FROM labels WHERE user_id = ? AND lower(name) = lower(?)', req.user!.id, name)) throw new HttpError(409, 'A label with this name already exists.');
  const r = run('INSERT INTO labels (user_id, name, color, created_at) VALUES (?,?,?,?)', req.user!.id, name, color, nowIso());
  res.json({ label: { id: r.lastInsertRowid, name, color, count: 0 } });
});

organize.delete('/labels/:id', (req, res) => {
  run('DELETE FROM labels WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  emitUser(req.user!.id, { type: 'refresh' });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// User-created folders are not supported on every provider; expose custom labels only.
// ---------------------------------------------------------------------------

organize.get('/search/suggestions', (req, res) => {
  const userId = req.user!.id;
  const q = str(req.query.q, 100).trim();
  if (!q) return res.json({ contacts: [], labels: [] });
  const contacts = all<any>('SELECT email, name FROM contacts WHERE user_id = ? AND (lower(email) LIKE ? OR lower(name) LIKE ?) ORDER BY COALESCE(last_contacted_at, \'\') DESC LIMIT 5', userId, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`);
  const labels = all<any>('SELECT id, name, color FROM labels WHERE user_id = ? AND lower(name) LIKE ? LIMIT 5', userId, `%${q.toLowerCase()}%`);
  res.json({ contacts, labels });
});
