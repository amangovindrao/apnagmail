import type { ImapFlow } from 'imapflow';
import { all, get, nowIso, run } from '../db.ts';
import { HttpError, audit, parseEmailList, str, isEmail } from '../util.ts';
import { emitUser } from '../bus.ts';
import { withImap, isNetworkError } from './imap.ts';
import { sendFromAccount, getAccountRow, findFolder, normalizeMessageId, withAccountLock } from './sync.ts';
import { compileDraft } from './smtp.ts';
import type { AccountRow, DraftInput, FolderRow, MailAddress, MessageRow } from './types.ts';

export type MailAction =
  | 'read' | 'unread' | 'star' | 'unstar' | 'important' | 'unimportant'
  | 'archive' | 'trash' | 'spam' | 'inbox' | 'delete' | 'snooze' | 'unsnooze' | 'move';

interface OwnedMessage extends MessageRow {
  account_user_id: number;
  account_email: string;
}

function loadOwnedMessages(userId: number, ids: number[]): OwnedMessage[] {
  const clean = Array.from(new Set(ids.filter((n) => Number.isInteger(n) && n > 0))).slice(0, 500);
  if (!clean.length) return [];
  return all<OwnedMessage>(
    `SELECT m.*, a.user_id AS account_user_id, a.email AS account_email FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND m.id IN (${clean.map(() => '?').join(',')})`,
    userId, ...clean,
  );
}

function isAuthFailure(err: any): boolean {
  if (!err) return false;
  if (err.authenticationFailed === true) return true;
  return /authenticationfailed|auth/i.test(String(err.serverResponseCode || err.code || '')) || /authentication failed/i.test(String(err.responseText || ''));
}

function queuePendingOp(accountId: number, messageIds: number[], action: MailAction, value?: string) {
  const now = nowIso();
  run(
    'INSERT INTO pending_ops (account_id, op, payload_json, status, created_at, updated_at) VALUES (?,?,?,?,?,?)',
    accountId, action, JSON.stringify({ messageIds, action, value: value ?? null }), 'pending', now, now,
  );
}

interface RemoteOutcome {
  moved: Map<number, { folder_path: string; uid: number }>;
  deleted: number[];
  fallbackLocal: MailAction[];
}

/** Runs the remote IMAP operation for a set of messages in one account. */
async function performRemote(account: AccountRow, msgs: OwnedMessage[], action: MailAction, value?: string): Promise<RemoteOutcome> {
  const outcome: RemoteOutcome = { moved: new Map(), deleted: [], fallbackLocal: [] };
  const byFolder = new Map<string, OwnedMessage[]>();
  for (const m of msgs) {
    if (m.uid <= 0) continue;
    const arr = byFolder.get(m.folder_path) || [];
    arr.push(m);
    byFolder.set(m.folder_path, arr);
  }
  if (!byFolder.size) return outcome;

  let destPath: string | null = null;
  let moveKind: 'move' | null = null;
  if (action === 'archive') {
    const f = await findFolder(account, 'archive');
    if (f) { destPath = f.path; moveKind = 'move'; }
    else { outcome.fallbackLocal.push('archive'); return outcome; }
  } else if (action === 'trash') {
    const f = await findFolder(account, 'trash');
    if (f) { destPath = f.path; moveKind = 'move'; }
    else { return outcome; } // no Trash folder: perform permanent delete below
  } else if (action === 'spam') {
    const f = await findFolder(account, 'spam');
    if (f) { destPath = f.path; moveKind = 'move'; } else { throw new HttpError(400, 'This account has no Spam folder.'); }
  } else if (action === 'inbox') {
    const f = await findFolder(account, 'inbox');
    if (f) { destPath = f.path; moveKind = 'move'; } else { throw new HttpError(400, 'This account has no Inbox folder.'); }
  } else if (action === 'move') {
    if (!value) throw new HttpError(400, 'No destination folder was given.');
    const f = get<FolderRow>('SELECT * FROM folders WHERE account_id = ? AND path = ?', account.id, value);
    if (!f) throw new HttpError(404, 'Destination folder not found.');
    destPath = value; moveKind = 'move';
  }

  const permanentDelete = action === 'delete' || (action === 'trash' && !destPath);

  await withImap(account, async (client: ImapFlow) => {
    for (const [folderPath, list] of byFolder) {
      const lock = await client.getMailboxLock(folderPath, { readOnly: false });
      try {
        const uids = list.map((m) => m.uid);
        const range = uids.join(',');
        if (action === 'read') await client.messageFlagsAdd(range, ['\\Seen'], { uid: true });
        else if (action === 'unread') await client.messageFlagsRemove(range, ['\\Seen'], { uid: true });
        else if (action === 'star') await client.messageFlagsAdd(range, ['\\Flagged'], { uid: true });
        else if (action === 'unstar') await client.messageFlagsRemove(range, ['\\Flagged'], { uid: true });
        else if (permanentDelete) {
          await client.messageDelete(range, { uid: true });
          for (const m of list) outcome.deleted.push(m.id);
        } else if (moveKind === 'move' && destPath) {
          if (destPath === folderPath) continue;
          const res: any = await client.messageMove(range, destPath, { uid: true });
          const uidMap: Map<number, number> | undefined = res?.uidMap;
          for (const m of list) {
            const newUid = uidMap?.get(m.uid);
            if (newUid) outcome.moved.set(m.id, { folder_path: destPath, uid: Number(newUid) });
            else outcome.deleted.push(m.id); // it will be re-fetched into the destination on the next sync
          }
        }
      } finally {
        lock.release();
      }
    }
  });
  return outcome;
}

function applyLocal(msgs: OwnedMessage[], action: MailAction, value: string | undefined, outcome?: RemoteOutcome) {
  const now = nowIso();
  for (const m of msgs) {
    switch (action) {
      case 'read': run('UPDATE messages SET is_read = 1, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'unread': run('UPDATE messages SET is_read = 0, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'star': run('UPDATE messages SET is_starred = 1, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'unstar': run('UPDATE messages SET is_starred = 0, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'important': run('UPDATE messages SET is_important = 1, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'unimportant': run('UPDATE messages SET is_important = 0, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'snooze': run('UPDATE messages SET snoozed_until = ?, updated_at = ? WHERE id = ?', value || now, now, m.id); break;
      case 'unsnooze': run('UPDATE messages SET snoozed_until = NULL, updated_at = ? WHERE id = ?', now, m.id); break;
      case 'delete': run('DELETE FROM messages WHERE id = ?', m.id); break;
      case 'archive': {
        const moved = outcome?.moved.get(m.id);
        if (moved) run('UPDATE messages SET folder_path = ?, uid = ?, is_archived = 1, snoozed_until = NULL, updated_at = ? WHERE id = ?', moved.folder_path, moved.uid, now, m.id);
        else run('UPDATE messages SET is_archived = 1, snoozed_until = NULL, updated_at = ? WHERE id = ?', now, m.id);
        break;
      }
      case 'trash':
      case 'spam':
      case 'inbox':
      case 'move': {
        const moved = outcome?.moved.get(m.id);
        if (outcome?.deleted.includes(m.id)) {
          run('DELETE FROM messages WHERE id = ?', m.id);
        } else if (moved) {
          try {
            run('UPDATE messages SET folder_path = ?, uid = ?, is_archived = ?, snoozed_until = NULL, updated_at = ? WHERE id = ?',
              moved.folder_path, moved.uid, action === 'inbox' ? 0 : m.is_archived, now, m.id);
          } catch {
            run('DELETE FROM messages WHERE id = ?', m.id);
          }
        }
        break;
      }
    }
  }
}

/** Applies an action to messages. Updates the real mail server; queues the op when offline. */
export async function applyMessageAction(userId: number, ids: number[], action: MailAction, value?: string, opts: { queueOnFailure?: boolean } = {}): Promise<{ ok: boolean; queued?: boolean }> {
  const valid: MailAction[] = ['read', 'unread', 'star', 'unstar', 'important', 'unimportant', 'archive', 'trash', 'spam', 'inbox', 'delete', 'snooze', 'unsnooze', 'move'];
  if (!valid.includes(action)) throw new HttpError(400, 'Unknown action.');
  if (action === 'snooze') {
    if (!value || isNaN(new Date(value).getTime())) throw new HttpError(400, 'Pick a valid snooze time.');
    value = new Date(value).toISOString();
  }
  const msgs = loadOwnedMessages(userId, ids);
  if (!msgs.length) throw new HttpError(404, 'Messages not found.');

  // Local-only actions.
  if (['important', 'unimportant', 'snooze', 'unsnooze'].includes(action)) {
    applyLocal(msgs, action, value);
    emitUser(userId, { type: 'refresh' });
    return { ok: true };
  }

  const byAccount = new Map<number, OwnedMessage[]>();
  for (const m of msgs) {
    const arr = byAccount.get(m.account_id) || [];
    arr.push(m);
    byAccount.set(m.account_id, arr);
  }

  let queued = false;
  for (const [accountId, list] of byAccount) {
    const account = getAccountRow(accountId);
    if (!account) continue;
    try {
      const outcome = await performRemote(account, list, action, value);
      applyLocal(list, action, value, outcome);
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      if (isAuthFailure(err)) {
        run("UPDATE accounts SET status = 'error', status_message = ? WHERE id = ?", 'Authentication failed. Reconnect the account.', accountId);
        emitUser(userId, { type: 'accounts-updated' });
        throw new HttpError(502, 'The mail server rejected the login. Reconnect this account in Settings.');
      }
      if (isNetworkError(err)) {
        if (opts.queueOnFailure === false) throw err;
        queuePendingOp(accountId, list.map((m) => m.id), action, value);
        applyLocal(list, action, value, action === 'delete' || action === 'trash' ? { moved: new Map(), deleted: list.map((m) => m.id), fallbackLocal: [] } : undefined);
        queued = true;
      } else {
        throw new HttpError(502, `The mail server refused the action: ${String(err?.responseText || err?.message || 'unknown error')}`);
      }
    }
  }
  if (action === 'delete' || action === 'trash' || action === 'move') audit(userId, `mail.${action}`, `${msgs.length} message(s)`, undefined);
  emitUser(userId, { type: 'refresh' });
  return { ok: true, queued };
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export interface DraftPayload {
  id?: number;
  accountId: number;
  mode?: 'new' | 'reply' | 'reply_all' | 'forward';
  messageId?: number | null;
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  subject?: string;
  bodyHtml?: string;
  attachments?: { filename: string; contentType: string; content: string }[];
  inReplyTo?: string;
  references?: string[];
}

export function getOwnedAccount(userId: number, accountId: number): AccountRow {
  const account = get<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', accountId, userId);
  if (!account) throw new HttpError(404, 'Account not found.');
  return account;
}

export function serializeDraft(row: any) {
  const parse = (s: string) => { try { return JSON.parse(s || '[]'); } catch { return []; } };
  return {
    id: row.id, accountId: row.account_id, mode: row.mode, to: parse(row.to_json), cc: parse(row.cc_json), bcc: parse(row.bcc_json),
    subject: row.subject, bodyHtml: row.body_html, attachments: parse(row.attachments_json), updatedAt: row.updated_at, messageId: row.message_id,
  };
}

/** Removes the remote copy of a draft, if one was stored on the IMAP server. */
async function removeRemoteDraft(account: AccountRow, folderPath: string, uid: number) {
  if (!uid || !folderPath) return;
  try {
    await withImap(account, async (client) => {
      const lock = await client.getMailboxLock(folderPath, { readOnly: false });
      try { await client.messageDelete(String(uid), { uid: true }); } finally { lock.release(); }
    }, { timeout: 12000 });
  } catch { /* best effort */ }
}

export async function saveDraft(userId: number, payload: DraftPayload) {
  const account = getOwnedAccount(userId, Number(payload.accountId));
  const to = parseEmailList(payload.to);
  const cc = parseEmailList(payload.cc);
  const bcc = parseEmailList(payload.bcc);
  const subject = str(payload.subject, 500);
  const bodyHtml = str(payload.bodyHtml, 800_000);
  const attachments = Array.isArray(payload.attachments)
    ? payload.attachments.filter((a) => a && typeof a.filename === 'string' && typeof a.content === 'string').slice(0, 20).map((a) => ({ filename: str(a.filename, 200), contentType: str(a.contentType, 120) || 'application/octet-stream', content: a.content.slice(0, 22_000_000) }))
    : [];
  const now = nowIso();
  let draftId = payload.id ? Number(payload.id) : 0;
  let existing = draftId ? get<any>('SELECT * FROM local_drafts WHERE id = ? AND user_id = ?', draftId, userId) : undefined;
  if (existing && existing.account_id !== account.id) { existing = undefined; draftId = 0; }
  const isEmpty = !to.length && !cc.length && !bcc.length && !subject && !bodyHtml.replace(/<[^>]*>/g, '').trim() && !attachments.length;
  if (existing && isEmpty) {
    run('DELETE FROM local_drafts WHERE id = ?', existing.id);
    await removeRemoteDraft(account, existing.remote_folder, existing.remote_uid || 0);
    return { draft: null, deleted: true };
  }
  const mode = payload.mode || existing?.mode || 'new';
  const mid = payload.messageId ?? existing?.message_id ?? null;
  const inReplyTo = str(payload.inReplyTo, 300);
  const references = Array.isArray(payload.references) ? payload.references.map((r) => str(r, 300)).slice(0, 30) : [];
  // Keep the reply/forward metadata in the subject-independent columns.
  let savedId: number;
  if (existing) {
    run(
      `UPDATE local_drafts SET mode=?, to_json=?, cc_json=?, bcc_json=?, subject=?, body_html=?, attachments_json=?, updated_at=? WHERE id=?`,
      mode, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, bodyHtml, JSON.stringify(attachments), now, existing.id,
    );
    savedId = existing.id;
  } else {
    const r = run(
      `INSERT INTO local_drafts (user_id, account_id, message_id, mode, to_json, cc_json, bcc_json, subject, body_html, attachments_json, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      userId, account.id, mid, mode, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), subject, bodyHtml, JSON.stringify(attachments), now,
    );
    savedId = r.lastInsertRowid;
  }
  // Sync a copy into the remote Drafts folder (best effort; never blocks autosave on failure).
  try {
    const prev = get<any>('SELECT remote_uid, remote_folder FROM local_drafts WHERE id = ?', savedId);
    const draftsFolder = await findFolder(account, 'drafts');
    if (draftsFolder) {
      if (prev?.remote_uid) await removeRemoteDraft(account, prev.remote_folder, prev.remote_uid);
      const draftInput: DraftInput = { to, cc, bcc, subject, html: bodyHtml, text: '', attachments: attachments.map((a) => ({ ...a })), inReplyTo: inReplyTo || undefined, references: references.length ? references : undefined };
      const compiled = await compileDraft(account, draftInput);
      const appended: any = await withImap(account, async (client) => client.append(draftsFolder.path, compiled.raw, ['\\Draft', '\\Seen']), { timeout: 12000 });
      if (appended?.uid) run('UPDATE local_drafts SET remote_uid = ?, remote_folder = ? WHERE id = ?', Number(appended.uid), draftsFolder.path, savedId);
    }
  } catch { /* local draft is still saved */ }
  const row = get('SELECT * FROM local_drafts WHERE id = ?', savedId);
  return { draft: serializeDraft(row), deleted: false };
}

export async function deleteDraft(userId: number, draftId: number) {
  const existing = get<any>('SELECT * FROM local_drafts WHERE id = ? AND user_id = ?', draftId, userId);
  if (!existing) return;
  run('DELETE FROM local_drafts WHERE id = ?', existing.id);
  const account = getAccountRow(existing.account_id);
  if (account) await removeRemoteDraft(account, existing.remote_folder, existing.remote_uid || 0);
}

// ---------------------------------------------------------------------------
// Compose / send / schedule
// ---------------------------------------------------------------------------

export interface ComposePayload {
  accountId: number;
  to?: unknown;
  cc?: unknown;
  bcc?: unknown;
  subject?: string;
  html?: string;
  attachments?: { filename: string; contentType: string; content: string; contentId?: string }[];
  inReplyTo?: string;
  references?: string[];
  draftId?: number;
  scheduledAt?: string;
  fromName?: string;
}

export async function submitCompose(userId: number, payload: ComposePayload) {
  const account = getOwnedAccount(userId, Number(payload.accountId));
  const to = parseEmailList(payload.to);
  const cc = parseEmailList(payload.cc);
  const bcc = parseEmailList(payload.bcc);
  if (!to.length && !cc.length && !bcc.length) throw new HttpError(400, 'Add at least one recipient.');
  const badAddress = [...to, ...cc, ...bcc].find((a) => !isEmail(a.email));
  if (badAddress) throw new HttpError(400, `Invalid email address: ${badAddress.email}`);
  const attachments = Array.isArray(payload.attachments)
    ? payload.attachments.filter((a) => a && typeof a.content === 'string').slice(0, 20).map((a) => ({ filename: str(a.filename, 200) || 'attachment', contentType: str(a.contentType, 120) || 'application/octet-stream', content: a.content, contentId: a.contentId ? str(a.contentId, 120) : undefined }))
    : [];
  const totalSize = attachments.reduce((s, a) => s + Math.floor((a.content.length * 3) / 4), 0);
  if (totalSize > 25 * 1024 * 1024) throw new HttpError(413, 'Attachments are too large. The total limit is 25 MB.');

  const draft: DraftInput = {
    to, cc, bcc,
    subject: str(payload.subject, 500),
    html: str(payload.html, 800_000),
    attachments,
    inReplyTo: payload.inReplyTo ? str(payload.inReplyTo, 300) : undefined,
    references: Array.isArray(payload.references) ? payload.references.map((r) => str(r, 300)).slice(0, 30) : undefined,
    fromName: payload.fromName ? str(payload.fromName, 120) : undefined,
  };

  // Scheduled send
  if (payload.scheduledAt) {
    const when = new Date(payload.scheduledAt);
    if (isNaN(when.getTime())) throw new HttpError(400, 'Invalid schedule time.');
    if (when.getTime() < Date.now() + 20_000) throw new HttpError(400, 'The schedule time must be at least a few seconds in the future.');
    const r = run(
      'INSERT INTO scheduled_emails (user_id, account_id, payload_json, send_at, status, created_at) VALUES (?,?,?,?,?,?)',
      userId, account.id, JSON.stringify(draft), when.toISOString(), 'scheduled', nowIso(),
    );
    if (payload.draftId) await deleteDraft(userId, Number(payload.draftId));
    emitUser(userId, { type: 'refresh' });
    return { scheduled: true, scheduledId: r.lastInsertRowid, sendAt: when.toISOString() };
  }

  const outcome = await withAccountLock(account.id, () => sendFromAccount(account, draft));
  if (payload.draftId) {
    try { await deleteDraft(userId, Number(payload.draftId)); } catch { /* ignore */ }
  }
  return { scheduled: false, ...outcome };
}

/** Sends a scheduled email that is due. Called by the background engine. */
export async function deliverScheduled(scheduledId: number): Promise<boolean> {
  const row = get<any>("SELECT * FROM scheduled_emails WHERE id = ? AND status IN ('scheduled','sending')", scheduledId);
  if (!row) return false;
  const account = getAccountRow(row.account_id);
  if (!account) { run("UPDATE scheduled_emails SET status = 'failed', error = 'Account removed' WHERE id = ?", scheduledId); return false; }
  run("UPDATE scheduled_emails SET status = 'sending' WHERE id = ?", scheduledId);
  try {
    const draft = JSON.parse(row.payload_json) as DraftInput;
    await withAccountLock(account.id, () => sendFromAccount(account, draft));
    run("UPDATE scheduled_emails SET status = 'sent', sent_at = ?, error = '' WHERE id = ?", nowIso(), scheduledId);
    emitUser(row.user_id, { type: 'refresh' });
    return true;
  } catch (err: any) {
    const msg = String(err?.response || err?.message || 'Send failed');
    run("UPDATE scheduled_emails SET status = 'failed', error = ? WHERE id = ?", msg.slice(0, 300), scheduledId);
    const { notifyUser } = await import('../notify.ts');
    notifyUser(row.user_id, {
      key: `schedfail:${scheduledId}`,
      type: 'failure',
      title: 'Scheduled email could not be sent',
      body: msg.slice(0, 160),
      link: '/?view=scheduled',
    });
    return false;
  }
}

export function toAddressList(input: unknown): MailAddress[] {
  return parseEmailList(input);
}

export { normalizeMessageId };
