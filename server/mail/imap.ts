import { ImapFlow } from 'imapflow';
import type { AccountRow } from './types.ts';
import { decryptSecret } from '../crypto.ts';

export function accountPassword(account: AccountRow): string {
  return decryptSecret(account.password_enc);
}

export function createImapClient(account: AccountRow, opts: { timeout?: number; socketTimeout?: number } = {}): ImapFlow {
  const timeout = opts.timeout ?? 30000;
  const socketTimeout = opts.socketTimeout ?? 120000;
  return new ImapFlow({
    host: account.imap_host,
    port: account.imap_port,
    secure: !!account.imap_secure,
    auth: { user: account.username, pass: decryptSecret(account.password_enc) },
    logger: false,
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout,
    tls: { rejectUnauthorized: true, servername: account.imap_host },
  });
}

/** Opens a short-lived IMAP connection, runs fn, and always logs out. */
export async function withImap<T>(account: AccountRow, fn: (client: ImapFlow) => Promise<T>, opts: { timeout?: number } = {}): Promise<T> {
  const client = createImapClient(account, opts);
  // ImapFlow emits 'error' on late socket failures; without a listener this crashes the process.
  client.on('error', () => { /* errors surface through connect()/fn()/logout() */ });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    return await fn(client);
  } finally {
    if (connected) {
      try { await client.logout(); } catch { try { client.close(); } catch { /* ignore */ } }
    } else {
      try { client.close(); } catch { /* ignore */ }
    }
  }
}

/** Maps IMAP special-use flags and folder names to our canonical special keys. */
export function inferSpecialUse(path: string, name: string, flags: Set<string> | string[], specialUse?: string): string {
  const flagList = Array.from(flags || []).map((f) => String(f).toLowerCase());
  const su = (specialUse || '').toLowerCase();
  const has = (f: string) => flagList.includes(f);
  if (su === '\\inbox' || has('\\inbox')) return 'inbox';
  if (su === '\\sent' || has('\\sent')) return 'sent';
  if (su === '\\drafts' || has('\\drafts')) return 'drafts';
  if (su === '\\trash' || has('\\trash')) return 'trash';
  if (su === '\\junk' || has('\\junk')) return 'spam';
  if (su === '\\archive' || has('\\archive') || has('\\all')) return 'archive';
  if (su === '\\flagged' || has('\\flagged')) return 'flagged';
  const lower = `${path} ${name}`.toLowerCase();
  if (lower === 'inbox') return 'inbox';
  if (/\b(sent|sent items|sent mail|sent messages)\b/.test(lower)) return 'sent';
  if (/\b(draft|drafts)\b/.test(lower)) return 'drafts';
  if (/\b(trash|deleted|deleted items|deleted messages|bin)\b/.test(lower)) return 'trash';
  if (/\b(junk|spam|junk e-?mail|bulk)\b/.test(lower)) return 'spam';
  if (/\b(archive|archives|all mail)\b/.test(lower)) return 'archive';
  return '';
}

export const SPECIAL_ORDER: Record<string, number> = {
  inbox: 0, flagged: 1, sent: 2, drafts: 3, archive: 4, spam: 5, trash: 6,
};

export function isNetworkError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || '');
  if (['ECONNECTION', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'NoConnection', 'EAI_AGAIN'].includes(code)) return true;
  const msg = String(err.message || '');
  return /connection not available|connection closed|socket|timed? ?out|ECONNRESET|EPIPE|not connected/i.test(msg) && !/auth/i.test(msg);
}
