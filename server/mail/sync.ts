import { simpleParser, type AddressObject } from 'mailparser';
import type { ImapFlow, FetchMessageObject } from 'imapflow';
import { all, get, nowIso, run, tx } from '../db.ts';
import { withImap, inferSpecialUse, SPECIAL_ORDER, isNetworkError } from './imap.ts';
import { processMessage } from '../pipeline.ts';
import { makeSnippet, sanitizeEmailHtml, htmlToText, sanitizeComposeHtml } from '../sanitize.ts';
import { emitUser } from '../bus.ts';
import { notifyUser } from '../notify.ts';
import { categorizeEmail } from '../extract/categorize.ts';
import { sendMail } from './smtp.ts';
import { audit } from '../util.ts';
import type { AccountRow, FolderRow, MessageRow, DraftInput, MailAddress } from './types.ts';

const MAX_NEW_PER_SYNC = 150;
const MAX_AUTO_BODY_SIZE = 8 * 1024 * 1024;
const MAX_FETCH_BODY_PER_RUN = 60;

const accountLocks = new Map<number, Promise<any>>();

export function withAccountLock<T>(accountId: number, fn: () => Promise<T>): Promise<T> {
  const prev = accountLocks.get(accountId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  accountLocks.set(accountId, next);
  next.finally(() => { if (accountLocks.get(accountId) === next) accountLocks.delete(accountId); }).catch(() => {});
  return next;
}

export function normalizeMessageId(s: string | undefined | null): string {
  return String(s || '').trim().replace(/^<+|>+$/g, '').toLowerCase();
}

export function getAccountRow(accountId: number): AccountRow | undefined {
  return get<AccountRow>('SELECT * FROM accounts WHERE id = ?', accountId);
}

function addresses(list: AddressObject | AddressObject[] | undefined): MailAddress[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: MailAddress[] = [];
  for (const a of arr) {
    for (const v of a.value || []) {
      if (v.address) out.push({ name: v.name || '', email: v.address.toLowerCase() });
    }
  }
  return out;
}

function normalizeRefs(refs: string[] | string | undefined): string[] {
  if (!refs) return [];
  const arr = Array.isArray(refs) ? refs : String(refs).split(/\s+/);
  return arr.map(normalizeMessageId).filter(Boolean);
}

function structureHasAttachment(node: any): boolean {
  if (!node) return false;
  if (node.disposition === 'attachment') return true;
  if (node.filename && node.disposition !== 'inline') return true;
  if (Array.isArray(node.childNodes)) return node.childNodes.some(structureHasAttachment);
  return false;
}

/** Upserts the folder list from the IMAP server. */
export async function refreshFolders(client: ImapFlow, account: AccountRow): Promise<FolderRow[]> {
  const list = await client.list();
  for (const box of list) {
    if (!box.path) continue;
    const flags = new Set<string>(Array.from(box.flags || []).map((f) => String(f)));
    const selectable = !flags.has('\\Noselect') && !flags.has('\\NonExistent');
    const special = inferSpecialUse(box.path, box.name || box.path, flags, box.specialUse);
    const sortOrder = SPECIAL_ORDER[special] ?? (special ? 40 : 50);
    run(
      `INSERT INTO folders (account_id, path, name, special_use, delimiter, selectable, sort_order)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(account_id, path) DO UPDATE SET name=excluded.name, special_use=excluded.special_use, delimiter=excluded.delimiter, selectable=excluded.selectable, sort_order=excluded.sort_order`,
      account.id, box.path, box.name || box.path, special, box.delimiter || '/', selectable ? 1 : 0, sortOrder,
    );
  }
  return all<FolderRow>('SELECT * FROM folders WHERE account_id = ? ORDER BY sort_order, name', account.id);
}

function insertMetaMessage(account: AccountRow, folder: FolderRow, m: FetchMessageObject): number | null {
  const uid = Number(m.uid);
  if (!uid) return null;
  const env: any = m.envelope || {};
  const from = env.from?.[0] || {};
  const flags: Set<string> = (m.flags as any) || new Set();
  const rawMid = normalizeMessageId(env.messageId);
  const messageId = rawMid || `meta-${account.id}-${folder.id}-${uid}@local`;
  let date = env.date ? new Date(env.date) : m.internalDate ? new Date(m.internalDate as any) : new Date();
  if (isNaN(date.getTime())) date = new Date();
  const isDraft = folder.special_use === 'drafts' || flags.has('\\Draft');
  const r = run(
    `INSERT OR IGNORE INTO messages
      (account_id, folder_path, uid, message_id, thread_id, subject, from_name, from_email, date, size, has_attachments, is_read, is_starred, is_answered, is_draft, category, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    account.id, folder.path, uid, messageId, messageId, String(env.subject || '(no subject)').slice(0, 500),
    String(from.name || '').slice(0, 200), String(from.address || '').toLowerCase(), date.toISOString(),
    Number(m.size || 0), structureHasAttachment(m.bodyStructure) ? 1 : 0, flags.has('\\Seen') ? 1 : 0,
    flags.has('\\Flagged') ? 1 : 0, flags.has('\\Answered') ? 1 : 0, isDraft ? 1 : 0, 'primary', nowIso(), nowIso(),
  );
  if (!r.changes) return null;
  return r.lastInsertRowid;
}

/** Parses a raw RFC 5322 source and stores body + attachments on the message row. */
async function storeParsedMessage(account: AccountRow, row: MessageRow, source: Buffer): Promise<boolean> {
  let parsed;
  try {
    parsed = await simpleParser(source);
  } catch {
    return false;
  }
  const from = addresses(parsed.from)[0] || { name: row.from_name, email: row.from_email };
  const to = addresses(parsed.to);
  const cc = addresses(parsed.cc);
  const bcc = addresses(parsed.bcc);
  const messageId = normalizeMessageId(parsed.messageId) || row.message_id;
  const inReplyTo = normalizeMessageId(parsed.inReplyTo);
  const references = normalizeRefs(parsed.references as any);
  const atts = parsed.attachments || [];

  let html = typeof parsed.html === 'string' ? sanitizeEmailHtml(parsed.html) : '';
  const text = (parsed.text || (html ? htmlToText(html) : '') || '').slice(0, 400_000);

  let replyTo = '';
  const rt = addresses((parsed as any).replyTo)[0];
  if (rt) replyTo = rt.email;

  // Thread resolution: prefer the thread of a referenced message.
  const refIds = [inReplyTo, ...references].filter(Boolean);
  let threadId = '';
  for (const rid of refIds) {
    const t = get<{ thread_id: string }>('SELECT thread_id FROM messages WHERE account_id = ? AND message_id = ? AND thread_id <> \'\' LIMIT 1', account.id, rid);
    if (t?.thread_id) { threadId = t.thread_id; break; }
  }
  if (!threadId) threadId = refIds[0] || normalizeMessageId(messageId) || row.thread_id || `local-${account.id}-${row.id}`;
  if (row.thread_id && row.thread_id === row.message_id && threadId !== row.thread_id) {
    // row was the root of its own thread; re-point it when we learn the real thread
  }

  const dateObj = parsed.date && !isNaN(parsed.date.getTime()) ? parsed.date : new Date(row.date);
  const dateIso = dateObj.toISOString();

  let listUnsubscribe = !!parsed.headers.get('list-unsubscribe');

  tx(() => {
    run('DELETE FROM attachments WHERE message_id = ?', row.id);
    for (const a of atts) {
      const content: Buffer = (a.content as Buffer) || Buffer.alloc(0);
      const isInline = a.contentDisposition === 'inline' || !!a.contentId;
      const cid = String(a.contentId || '').replace(/^<|>$/g, '').toLowerCase();
      run(
        'INSERT INTO attachments (message_id, filename, content_type, size, content_id, is_inline, content) VALUES (?,?,?,?,?,?,?)',
        row.id, String(a.filename || (isInline ? 'inline-image' : 'attachment')).slice(0, 255), a.contentType || 'application/octet-stream',
        content.length || a.size || 0, cid, isInline ? 1 : 0, content,
      );
    }
    if (html && atts.length) {
      const cids = getCidsForMessage(row.id);
      html = html.replace(/cid:([^"'\s)>]+)/gi, (m, cidRaw) => {
        let key = String(cidRaw);
        try { key = decodeURIComponent(key); } catch { /* keep raw */ }
        key = key.replace(/^<|>$/g, '').toLowerCase();
        const id = cids.get(key);
        return id ? `/api/attachments/${id}` : m;
      });
    }
    const draftFlag = row.is_draft ? 1 : 0;
    run(
      `UPDATE messages SET message_id=?, thread_id=?, subject=?, from_name=?, from_email=?, to_json=?, cc_json=?, bcc_json=?, reply_to=?, in_reply_to=?, references_json=?, date=?, snippet=?, body_text=?, body_html=?, has_attachments=?, is_draft=?, list_unsubscribe=?, body_loaded=1, updated_at=? WHERE id=?`,
      messageId, threadId, String(parsed.subject || row.subject || '(no subject)').slice(0, 500), String(from.name || '').slice(0, 200), String(from.email || row.from_email).toLowerCase(),
      JSON.stringify(to), JSON.stringify(cc), JSON.stringify(bcc), replyTo, inReplyTo, JSON.stringify(references), dateIso,
      makeSnippet(text), text, html, atts.length ? 1 : 0, draftFlag, listUnsubscribe ? 1 : 0, nowIso(), row.id,
    );
  });
  return true;
}

function getCidsForMessage(messageId: number): Map<string, number> {
  const map = new Map<string, number>();
  for (const a of all<{ id: number; content_id: string }>('SELECT id, content_id FROM attachments WHERE message_id = ? AND content_id <> \'\'', messageId)) {
    map.set(a.content_id.toLowerCase(), a.id);
  }
  return map;
}

/** Fetches full bodies for the given UIDs (newest first) and stores them. */
async function loadBodies(client: ImapFlow, account: AccountRow, folder: FolderRow, uids: number[], limit: number, already?: { id: number; uid: number }[]): Promise<number> {
  let rows: { id: number; uid: number }[] = [];
  if (already && already.length) {
    rows = already.slice().sort((a, b) => b.uid - a.uid);
  } else if (uids.length) {
    rows = all<{ id: number; uid: number }>(
      `SELECT id, uid FROM messages WHERE account_id = ? AND folder_path = ? AND body_loaded = 0 AND size <= ? AND uid IN (${uids.map(() => '?').join(',')}) ORDER BY date DESC`,
      account.id, folder.path, MAX_AUTO_BODY_SIZE, ...uids,
    );
  }
  let loaded = 0;
  for (const r of rows) {
    if (loaded >= limit) break;
    const row = get<MessageRow>('SELECT * FROM messages WHERE id = ?', r.id);
    if (!row || row.body_loaded) { if (row?.body_loaded) loaded++; continue; }
    if (row.size > MAX_AUTO_BODY_SIZE) continue;
    try {
      const fetched: any = await client.fetchOne(String(r.uid), { uid: true, source: true }, { uid: true });
      if (!fetched?.source) continue;
      const ok = await storeParsedMessage(account, row, fetched.source as Buffer);
      if (ok) loaded++;
    } catch (err) {
      if (isNetworkError(err)) throw err;
      // Skip a single broken message, keep going.
    }
  }
  return loaded;
}

/** Loads the body of one message on demand (when the user opens it). */
export async function ensureBodyLoaded(messageId: number): Promise<MessageRow | undefined> {
  const row = get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
  if (!row || row.body_loaded) return row;
  const account = getAccountRow(row.account_id);
  if (!account || row.uid <= 0) return row;
  try {
    await withImap(account, async (client) => {
      const lock = await client.getMailboxLock(row.folder_path, { readOnly: true });
      try {
        const fetched: any = await client.fetchOne(String(row.uid), { uid: true, source: true }, { uid: true });
        if (fetched?.source) await storeParsedMessage(account, row, fetched.source as Buffer);
      } finally {
        lock.release();
      }
    });
  } catch {
    return get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
  }
  const updated = get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
  if (updated?.body_loaded) {
    const folder = get<{ special_use: string }>('SELECT special_use FROM folders WHERE account_id = ? AND path = ?', updated.account_id, updated.folder_path);
    try { await processMessage(updated.id, { special: folder?.special_use || '', isNew: true, notify: false }); } catch { /* analysis is best-effort */ }
  }
  return get<MessageRow>('SELECT * FROM messages WHERE id = ?', messageId);
}

async function syncFolder(client: ImapFlow, account: AccountRow, folder: FolderRow, opts: { bodyLimit: number; notify: boolean }): Promise<number> {
  if (!folder.selectable) return 0;
  const lock = await client.getMailboxLock(folder.path, { readOnly: false });
  let insertedCount = 0;
  try {
    const box: any = client.mailbox;
    const uidValidity = Number(box.uidValidity || 0);
    const uidNext = Number(box.uidNext || 1);
    const exists = Number(box.exists || 0);
    if (folder.uidvalidity && uidValidity && folder.uidvalidity !== uidValidity) {
      tx(() => {
        run('DELETE FROM messages WHERE account_id = ? AND folder_path = ?', account.id, folder.path);
        run('UPDATE folders SET uidvalidity = ?, uidnext = ?, last_uid = 0, total_count = ?, unread_count = 0 WHERE id = ?', uidValidity, uidNext, exists, folder.id);
      });
      folder.last_uid = 0;
      folder.uidvalidity = uidValidity;
    } else {
      if (uidValidity) folder.uidvalidity = uidValidity;
      run('UPDATE folders SET uidvalidity = ?, uidnext = ?, total_count = ?, unread_count = CASE WHEN ? = 0 THEN 0 ELSE unread_count END WHERE id = ?', uidValidity || folder.uidvalidity, uidNext, exists, exists, folder.id);
    }
    if (exists === 0) {
      run('DELETE FROM messages WHERE account_id = ? AND folder_path = ?', account.id, folder.path);
      return 0;
    }

    // 1) New messages since the last UID watermark.
    const from = Math.max(1, folder.last_uid + 1);
    const hasUidNext = uidNext > 0;
    let newUids: number[] = [];
    for await (const m of client.fetch(`${from}:*`, { uid: true }, { uid: true })) {
      const uid = Number(m.uid);
      if (uid > folder.last_uid && (!hasUidNext || uid < uidNext)) newUids.push(uid);
    }
    newUids = Array.from(new Set(newUids)).sort((a, b) => a - b);
    let maxUid = folder.last_uid;
    if (newUids.length) {
      maxUid = newUids[newUids.length - 1];
      const batch = newUids.length > MAX_NEW_PER_SYNC ? newUids.slice(-MAX_NEW_PER_SYNC) : newUids;
      const inserted: { id: number; uid: number }[] = [];
      for await (const m of client.fetch(batch.join(','), { uid: true, flags: true, internalDate: true, size: true, envelope: true, bodyStructure: true }, { uid: true })) {
        const id = insertMetaMessage(account, folder, m);
        if (id) inserted.push({ id, uid: Number(m.uid) });
      }
      insertedCount = inserted.length;
      if (inserted.length) {
        run('UPDATE folders SET last_uid = ? WHERE id = ?', maxUid, folder.id);
        await loadBodies(client, account, folder, batch, opts.bodyLimit, inserted);
        if (folder.special_use === 'drafts') {
          for (const ins of inserted) run('UPDATE messages SET is_draft = 1 WHERE id = ?', ins.id);
        } else {
          for (const ins of inserted) {
            try {
              await processMessage(ins.id, { special: folder.special_use, isNew: true, notify: opts.notify });
            } catch (err) {
              console.error('[pipeline] processMessage failed', ins.id, (err as Error).message);
            }
          }
        }
      }
    }
    run('UPDATE folders SET last_uid = ? WHERE id = ?', Math.max(maxUid, folder.last_uid), folder.id);

    // 1b) Backfill a small batch of unloaded inbox & sent bodies (recovers cleanly after initial limit or transient drops).
    if (!newUids.length && (folder.special_use === 'inbox' || folder.special_use === 'sent')) {
      const pending = all<{ id: number; uid: number }>(
        'SELECT id, uid FROM messages WHERE account_id = ? AND folder_path = ? AND body_loaded = 0 AND uid > 0 AND size <= ? ORDER BY date DESC LIMIT 20',
        account.id, folder.path, MAX_AUTO_BODY_SIZE,
      );
      if (pending.length) {
        await loadBodies(client, account, folder, [], Math.min(Math.max(opts.bodyLimit, 15), pending.length), pending);
        for (const p of pending) {
          try { await processMessage(p.id, { special: folder.special_use, isNew: folder.special_use === 'inbox', notify: false }); } catch { /* best-effort */ }
        }
      }
    }

    // 2) Refresh flags and reconcile deletions inside a recent window.
    const low = Math.max(1, uidNext - 400);
    const present = new Set<number>();
    for await (const m of client.fetch(`${low}:*`, { uid: true, flags: true }, { uid: true })) {
      const uid = Number(m.uid);
      if (uid < low || (hasUidNext && uid >= uidNext)) continue;
      present.add(uid);
      const flags: Set<string> = (m.flags as any) || new Set();
      const seen = flags.has('\\Seen') ? 1 : 0;
      const flagged = flags.has('\\Flagged') ? 1 : 0;
      const answered = flags.has('\\Answered') ? 1 : 0;
      run(
        'UPDATE messages SET is_read = ?, is_starred = ?, is_answered = ? WHERE account_id = ? AND folder_path = ? AND uid = ? AND (is_read <> ? OR is_starred <> ? OR is_answered <> ?)',
        seen, flagged, answered, account.id, folder.path, uid, seen, flagged, answered,
      );
    }
    for (const local of all<{ id: number; uid: number }>('SELECT id, uid FROM messages WHERE account_id = ? AND folder_path = ? AND uid >= ?', account.id, folder.path, low)) {
      if (!present.has(local.uid)) run('DELETE FROM messages WHERE id = ?', local.id);
    }

    // 3) Unread count straight from the server.
    try {
      const unseen = await client.search({ seen: false }, { uid: true });
      run('UPDATE folders SET unread_count = ? WHERE id = ?', Array.isArray(unseen) ? unseen.length : 0, folder.id);
    } catch { /* non-fatal */ }
  } finally {
    lock.release();
  }
  return insertedCount;
}

export interface SyncOptions {
  initial?: boolean;
  notify?: boolean;
  folder?: string;
}

export function syncAccount(accountId: number, opts: SyncOptions = {}): Promise<void> {
  return withAccountLock(accountId, () => doSyncAccount(accountId, opts));
}

async function doSyncAccount(accountId: number, opts: SyncOptions) {
  const account = getAccountRow(accountId);
  if (!account || account.status === 'disabled') return;
  const initial = !!opts.initial;
  try {
    let totalNew = 0;
    await withImap(account, async (client) => {
      const folders = await refreshFolders(client, account);
      emitUser(account.user_id, { type: 'folders-updated', accountId });
      for (const folder of folders) {
        if (!folder.selectable) continue;
        if (opts.folder && folder.path !== opts.folder) continue;
        const special = folder.special_use;
        const bodyLimit = initial ? (special === 'inbox' ? 60 : 25) : (special === 'inbox' ? 30 : 8);
        try {
          const n = await syncFolder(client, account, folder, { bodyLimit, notify: opts.notify !== false });
          totalNew += n;
        } catch (err) {
          if (isNetworkError(err)) throw err;
          console.error(`[sync] folder ${folder.path} failed:`, (err as Error).message);
        }
      }
    });
    const prevStatus = account.status;
    run("UPDATE accounts SET status = 'connected', status_message = '', last_sync_at = ?, last_imap_sync_at = ? WHERE id = ?", nowIso(), nowIso(), accountId);
    emitUser(account.user_id, { type: 'sync', accountId, ok: true, newMessages: totalNew });
    emitUser(account.user_id, { type: 'refresh' });
    if (prevStatus !== 'connected') emitUser(account.user_id, { type: 'accounts-updated' });
  } catch (err: any) {
    const message = String(err?.responseText || err?.message || 'Synchronization failed');
    const network = isNetworkError(err);
    run('UPDATE accounts SET status = ?, status_message = ? WHERE id = ?', network ? 'offline' : 'error', message.slice(0, 300), accountId);
    emitUser(account.user_id, { type: 'sync', accountId, ok: false, error: message });
    emitUser(account.user_id, { type: 'accounts-updated' });
    if (!network) {
      notifyUser(account.user_id, {
        key: `syncfail:${accountId}:${new Date().toISOString().slice(0, 13)}`,
        type: 'sync',
        title: `Sync failed for ${account.email}`,
        body: message.slice(0, 160),
        link: '/?view=settings&tab=accounts',
      });
    }
  }
}

/** Loads a batch of older messages from the server (for "Load more" / infinite scroll). */
export async function fetchOlderMessages(userId: number, accountId: number, folderPath: string, limit = 50): Promise<number> {
  const account = get<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', accountId, userId);
  if (!account) throw new Error('Account not found');
  const folder = get<FolderRow>('SELECT * FROM folders WHERE account_id = ? AND path = ?', accountId, folderPath);
  if (!folder) throw new Error('Folder not found');
  return withAccountLock(accountId, async () => {
    let insertedCount = 0;
    await withImap(account, async (client) => {
      const lock = await client.getMailboxLock(folder.path, { readOnly: false });
      try {
        const min = get<{ minUid: number | null }>('SELECT MIN(uid) AS minUid FROM messages WHERE account_id = ? AND folder_path = ? AND uid > 0', accountId, folder.path);
        let low = 1;
        let high = min?.minUid ? min.minUid - 1 : 0;
        if (!high) {
          const box: any = client.mailbox;
          high = Number(box.uidNext || 1) - 1;
          low = Math.max(1, high - 2000);
        }
        if (high < low) return;
        const candidates: number[] = [];
        for await (const m of client.fetch(`${low}:${high}`, { uid: true }, { uid: true })) {
          const uid = Number(m.uid);
          if (uid >= low && uid <= high) candidates.push(uid);
        }
        const batch = candidates.sort((a, b) => b - a).slice(0, limit);
        if (!batch.length) return;
        const inserted: { id: number; uid: number }[] = [];
        for await (const m of client.fetch(batch.join(','), { uid: true, flags: true, internalDate: true, size: true, envelope: true, bodyStructure: true }, { uid: true })) {
          const id = insertMetaMessage(account, folder, m);
          if (id) inserted.push({ id, uid: Number(m.uid) });
        }
        insertedCount = inserted.length;
        await loadBodies(client, account, folder, batch, 30, inserted);
        for (const ins of inserted) {
          await processMessage(ins.id, { special: folder.special_use, isNew: true, notify: false });
        }
      } finally {
        lock.release();
      }
    });
    emitUser(userId, { type: 'refresh' });
    return insertedCount;
  });
}

/** Ensures a folder's Special-Use is known, loading folders if needed. */
export async function findFolder(account: AccountRow, special: string): Promise<FolderRow | undefined> {
  let folder = get<FolderRow>('SELECT * FROM folders WHERE account_id = ? AND special_use = ? ORDER BY id LIMIT 1', account.id, special);
  if (folder) return folder;
  try {
    const rows = await withImap(account, async (client) => refreshFolders(client, account));
    folder = rows.find((f) => f.special_use === special);
  } catch { /* offline: no remote folder */ }
  return folder;
}

export interface SendOutcome {
  messageId: string;
  localId: number;
  accepted: string[];
  rejected: string[];
}

/** Sends a draft through SMTP, appends it to Sent on the server, and stores a local copy. */
export async function sendFromAccount(account: AccountRow, draft: DraftInput): Promise<SendOutcome> {
  const result = await sendMail(account, draft);
  const messageId = normalizeMessageId(result.messageId);

  // Append the raw message to the Sent folder (best effort; sending already succeeded).
  let sentFolder: FolderRow | undefined;
  let sentUid = -Date.now();
  try {
    sentFolder = await findFolder(account, 'sent');
    if (sentFolder) {
      const appended: any = await withImap(account, async (client) => client.append(sentFolder!.path, result.raw, ['\\Seen']));
      if (appended && appended.uid) sentUid = Number(appended.uid);
    }
  } catch { /* local copy is still stored below */ }

  let html = sanitizeComposeHtml(draft.html || '');
  const text = draft.text || htmlToText(html);
  const refIds = [normalizeMessageId(draft.inReplyTo), ...(draft.references || []).map(normalizeMessageId)].filter(Boolean);
  let threadId = '';
  for (const rid of refIds) {
    const t = get<{ thread_id: string }>('SELECT thread_id FROM messages WHERE account_id = ? AND message_id = ? ORDER BY id DESC LIMIT 1', account.id, rid);
    if (t?.thread_id) { threadId = t.thread_id; break; }
  }
  if (!threadId) threadId = refIds[0] || messageId;
  const now = nowIso();
  const fromName = draft.fromName || account.display_name || account.email.split('@')[0];
  const folderPath = sentFolder?.path || 'Sent';
  const category = categorizeEmail({ subject: draft.subject || '', text, fromEmail: account.email });
  const id = tx(() => {
    const r = run(
      `INSERT INTO messages (account_id, folder_path, uid, message_id, thread_id, subject, from_name, from_email, to_json, cc_json, bcc_json, in_reply_to, references_json, date, snippet, body_text, body_html, has_attachments, size, is_read, is_answered, body_loaded, category, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,1,?,?,?)`,
      account.id, folderPath, sentUid, messageId, threadId, draft.subject || '(no subject)', fromName, account.email.toLowerCase(),
      JSON.stringify(draft.to), JSON.stringify(draft.cc || []), JSON.stringify(draft.bcc || []), normalizeMessageId(draft.inReplyTo), JSON.stringify(draft.references || []),
      now, makeSnippet(text), text, html, draft.attachments?.length ? 1 : 0, result.raw.length, category, now, now,
    );
    const mid = r.lastInsertRowid;
    for (const a of draft.attachments || []) {
      const buf = Buffer.from(a.content || '', 'base64');
      const cid = a.contentId ? String(a.contentId).replace(/^<|>$/g, '') : '';
      const ar = run('INSERT INTO attachments (message_id, filename, content_type, size, content_id, is_inline, content) VALUES (?,?,?,?,?,?,?)',
        mid, (a.filename || 'attachment').slice(0, 255), a.contentType || 'application/octet-stream', buf.length, cid, cid ? 1 : 0, buf);
      if (cid) {
        const attId = Number(ar.lastInsertRowid);
        const esc = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        html = html.replace(new RegExp(`cid:${esc}`, 'gi'), `/api/attachments/${attId}`);
      }
    }
    if (html !== sanitizeComposeHtml(draft.html || '')) {
      run('UPDATE messages SET body_html = ? WHERE id = ?', html, mid);
    }
    return mid;
  });

  if (draft.inReplyTo) {
    run('UPDATE messages SET is_answered = 1 WHERE account_id = ? AND message_id = ?', account.id, normalizeMessageId(draft.inReplyTo));
  }
  try {
    await processMessage(id, { special: 'sent', isNew: false, notify: false });
  } catch { /* non-fatal */ }
  audit(account.user_id, 'mail.send', `${account.email} -> ${draft.to.map((t) => t.email).join(', ')}`, undefined);
  emitUser(account.user_id, { type: 'refresh' });
  return { messageId, localId: id, accepted: result.accepted, rejected: result.rejected };
}
