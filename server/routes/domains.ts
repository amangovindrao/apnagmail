import { Router } from 'express';
import dns from 'node:dns/promises';
import { all, get, nowIso, run } from '../db.ts';
import { requireAuth } from '../auth.ts';
import { randomToken } from '../crypto.ts';
import { asyncRoute, audit, HttpError, str } from '../util.ts';
import { emitUser } from '../bus.ts';

export const domains = Router();
domains.use(requireAuth);

export interface DomainRow {
  id: number;
  user_id: number;
  domain: string;
  display_name: string;
  verification_token: string;
  verification_status: 'unverified' | 'pending' | 'verified' | 'failed';
  verification_method: string;
  verification_error: string;
  verified_at: string | null;
  last_checked_at: string | null;
  mx_hostinger: number;
  created_at: string;
  updated_at: string;
}

/** Strips scheme, www., path, query, fragment, trailing dots and lowercases a domain string. */
export function normalizeDomain(input: string): string {
  let d = (input || '').trim().toLowerCase();
  d = d.replace(/^https?:\/\//, '');
  d = d.split(/[/?#]/)[0] || '';
  d = d.replace(/:\d+$/, '');
  d = d.replace(/^www\./, '');
  d = d.replace(/^\.+|\.+$/g, '');
  return d;
}

/** Validates a DNS domain name (e.g. repzos.in, mail.example.com). Rejects IPs, localhost, and invalid labels. */
export function isValidDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain) || domain.includes(':')) return false;
  if (!domain.includes('.')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(tld)) return false;
  for (const label of labels) {
    if (!label || label.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
  }
  return true;
}

export function normalizePrefix(input: string): string {
  let p = (input || '').trim().toLowerCase();
  if (p.includes('@')) p = p.split('@')[0] || '';
  return p.trim();
}

export function isValidEmailPrefix(prefix: string): boolean {
  if (!prefix || prefix.length > 64) return false;
  if (prefix.startsWith('.') || prefix.endsWith('.') || prefix.includes('..')) return false;
  return /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(prefix);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' })), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** Informational MX check — never marks domain ownership as verified. */
export async function checkMxHostinger(domain: string): Promise<{ hostinger: boolean; records: string[] }> {
  try {
    const mx = await withTimeout(dns.resolveMx(domain), 4500);
    const records = mx
      .sort((a, b) => a.priority - b.priority)
      .map((r) => `${r.exchange.toLowerCase()} (${r.priority})`);
    const hostinger = mx.some((r) => /hostinger\.(com|in|net)$/i.test(r.exchange.replace(/\.$/, '')));
    return { hostinger, records };
  } catch {
    return { hostinger: false, records: [] };
  }
}

/** Checks live DNS TXT records on <domain> and _apna-verify.<domain> for the expected ownership token. */
async function verifyDomainTxt(domain: string, expectedToken: string): Promise<{ verified: boolean; error: string; foundHost: string }> {
  const hosts = [`_apna-verify.${domain}`, domain];
  const expectedValues = [expectedToken, `apna-verify=${expectedToken}`];
  let sawAnyRecords = false;
  let lastCode = '';

  for (const host of hosts) {
    try {
      const records = await withTimeout(dns.resolveTxt(host), 6000);
      sawAnyRecords = true;
      for (const chunks of records) {
        const value = chunks.join('').trim();
        if (expectedValues.includes(value) || value === expectedToken || value.includes(expectedToken)) {
          return { verified: true, error: '', foundHost: host };
        }
      }
    } catch (err: any) {
      lastCode = String(err?.code || 'ERR');
    }
  }

  if (!sawAnyRecords) {
    const detail = lastCode === 'ENOTFOUND'
      ? `No DNS records found for ${domain} or _apna-verify.${domain}.`
      : lastCode === 'ENODATA'
        ? `No TXT records found yet for ${domain} or _apna-verify.${domain}.`
        : lastCode === 'ETIMEOUT'
          ? `DNS lookup timed out for ${domain}. Try again in a minute.`
          : `Could not query DNS TXT records (${lastCode || 'error'}).`;
    return { verified: false, error: `${detail} Add the TXT record below and wait for DNS propagation, then verify again.`, foundHost: '' };
  }
  return {
    verified: false,
    error: `TXT records were found on ${domain}, but none matched "${expectedToken}". Double-check the exact record value and wait for DNS propagation.`,
    foundHost: '',
  };
}

function getAssociatedMailboxes(userId: number, domainRow: DomainRow) {
  const suffix = `%@${domainRow.domain}`;
  return all<any>(
    `SELECT id, email, display_name AS displayName, provider, color, status, status_message AS statusMessage, last_sync_at AS lastSyncAt, domain_id
     FROM accounts
     WHERE user_id = ? AND (domain_id = ? OR lower(email) LIKE ?)
     ORDER BY id`,
    userId, domainRow.id, suffix,
  ).filter((a) => String(a.email).toLowerCase().split('@')[1] === domainRow.domain || a.domain_id === domainRow.id);
}

function serializeDomain(d: DomainRow, mailboxes: any[]) {
  return {
    id: d.id,
    domain: d.domain,
    displayName: d.display_name,
    verificationToken: d.verification_token,
    verificationStatus: d.verification_status,
    verificationMethod: d.verification_method,
    verificationError: d.verification_error,
    verifiedAt: d.verified_at,
    lastCheckedAt: d.last_checked_at,
    mxHostinger: !!d.mx_hostinger,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
    mailboxCount: mailboxes.length,
    mailboxes: mailboxes.map((m) => ({
      id: m.id,
      email: m.email,
      displayName: m.displayName,
      provider: m.provider,
      color: m.color,
      status: m.status,
      statusMessage: m.statusMessage,
      lastSyncAt: m.lastSyncAt,
    })),
    txtRecord: {
      host: '_apna-verify',
      fullHost: `_apna-verify.${d.domain}`,
      altHost: '@',
      type: 'TXT',
      value: d.verification_token,
    },
  };
}

function ownedDomain(userId: number, id: number): DomainRow {
  const row = get<DomainRow>('SELECT * FROM domains WHERE id = ? AND user_id = ?', id, userId);
  if (!row) throw new HttpError(404, 'Website / domain not found.');
  return row;
}

domains.get('/domains', (req, res) => {
  const userId = req.user!.id;
  const rows = all<DomainRow>('SELECT * FROM domains WHERE user_id = ? ORDER BY domain ASC', userId);
  const result = rows.map((d) => serializeDomain(d, getAssociatedMailboxes(userId, d)));
  res.json({ domains: result });
});

domains.post('/domains', asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const rawDomain = str(req.body?.domain, 255);
  const domain = normalizeDomain(rawDomain);
  const displayName = str(req.body?.displayName, 120).trim();
  if (!isValidDomain(domain)) {
    throw new HttpError(400, 'Enter a valid domain name, for example repzos.in or thescaleon.com.');
  }
  const existing = get<DomainRow>('SELECT * FROM domains WHERE user_id = ? AND domain = ?', userId, domain);
  if (existing) {
    throw new HttpError(409, `${domain} is already in your websites list.`);
  }
  const token = `apna-verify=${randomToken(12)}`;
  const now = nowIso();
  const mx = await checkMxHostinger(domain);
  const r = run(
    `INSERT INTO domains (user_id, domain, display_name, verification_token, verification_status, verification_method, mx_hostinger, created_at, updated_at)
     VALUES (?,?,?,?, 'unverified', 'dns_txt', ?,?,?)`,
    userId, domain, displayName || domain, token, mx.hostinger ? 1 : 0, now, now,
  );
  // Link any existing mailboxes matching this domain suffix (does NOT imply ownership verification).
  run('UPDATE accounts SET domain_id = ? WHERE user_id = ? AND lower(email) LIKE ?', r.lastInsertRowid, userId, `%@${domain}`);
  audit(userId, 'domain.add', domain, req);
  emitUser(userId, { type: 'domains-updated' });
  const row = get<DomainRow>('SELECT * FROM domains WHERE id = ?', r.lastInsertRowid)!;
  res.json({ domain: serializeDomain(row, getAssociatedMailboxes(userId, row)), mxRecords: mx.records });
}));

domains.get('/domains/:id/mailboxes', (req, res) => {
  const userId = req.user!.id;
  const row = ownedDomain(userId, Number(req.params.id));
  const mailboxes = getAssociatedMailboxes(userId, row);
  res.json({ domain: row.domain, mailboxes });
});

domains.patch('/domains/:id', asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const existing = ownedDomain(userId, Number(req.params.id));
  const b = req.body || {};
  const now = nowIso();
  let nextDomain = existing.domain;
  let domainChanged = false;

  if (typeof b.domain === 'string') {
    const candidate = normalizeDomain(str(b.domain, 255));
    if (!isValidDomain(candidate)) throw new HttpError(400, 'Enter a valid domain name, for example repzos.in.');
    if (candidate !== existing.domain) {
      const dup = get('SELECT id FROM domains WHERE user_id = ? AND domain = ? AND id <> ?', userId, candidate, existing.id);
      if (dup) throw new HttpError(409, `${candidate} is already in your websites list.`);
      nextDomain = candidate;
      domainChanged = true;
    }
  }

  const nextDisplay = typeof b.displayName === 'string'
    ? (str(b.displayName, 120).trim() || nextDomain)
    : existing.display_name;

  if (domainChanged) {
    const token = `apna-verify=${randomToken(12)}`;
    const mx = await checkMxHostinger(nextDomain);
    run('UPDATE accounts SET domain_id = NULL WHERE user_id = ? AND domain_id = ?', userId, existing.id);
    run(
      `UPDATE domains SET domain=?, display_name=?, verification_token=?, verification_status='unverified', verification_error='', verified_at=NULL, last_checked_at=NULL, mx_hostinger=?, updated_at=? WHERE id=?`,
      nextDomain, nextDisplay, token, mx.hostinger ? 1 : 0, now, existing.id,
    );
    run('UPDATE accounts SET domain_id = ? WHERE user_id = ? AND lower(email) LIKE ?', existing.id, userId, `%@${nextDomain}`);
    audit(userId, 'domain.rename', `${existing.domain} -> ${nextDomain}`, req);
  } else {
    run('UPDATE domains SET display_name=?, updated_at=? WHERE id=?', nextDisplay, now, existing.id);
    audit(userId, 'domain.update', `${existing.domain}`, req);
  }

  emitUser(userId, { type: 'domains-updated' });
  const row = get<DomainRow>('SELECT * FROM domains WHERE id = ?', existing.id)!;
  res.json({ domain: serializeDomain(row, getAssociatedMailboxes(userId, row)) });
}));

domains.delete('/domains/:id', (req, res) => {
  const userId = req.user!.id;
  const existing = ownedDomain(userId, Number(req.params.id));
  run('UPDATE accounts SET domain_id = NULL WHERE user_id = ? AND domain_id = ?', userId, existing.id);
  run('DELETE FROM domains WHERE id = ? AND user_id = ?', existing.id, userId);
  audit(userId, 'domain.delete', existing.domain, req);
  emitUser(userId, { type: 'domains-updated' });
  res.json({ ok: true });
});

domains.post('/domains/:id/verify', asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const existing = ownedDomain(userId, Number(req.params.id));
  const now = nowIso();
  const [txt, mx] = await Promise.all([
    verifyDomainTxt(existing.domain, existing.verification_token),
    checkMxHostinger(existing.domain),
  ]);
  const status = txt.verified ? 'verified' : 'failed';
  run(
    `UPDATE domains SET verification_status=?, verification_error=?, verified_at=?, last_checked_at=?, mx_hostinger=?, updated_at=? WHERE id=?`,
    status, txt.error, txt.verified ? now : existing.verified_at, now, mx.hostinger ? 1 : 0, now, existing.id,
  );
  audit(userId, txt.verified ? 'domain.verified' : 'domain.verify_failed', existing.domain, req);
  emitUser(userId, { type: 'domains-updated' });
  const row = get<DomainRow>('SELECT * FROM domains WHERE id = ?', existing.id)!;
  res.json({
    verified: txt.verified,
    foundHost: txt.foundHost,
    mxRecords: mx.records,
    domain: serializeDomain(row, getAssociatedMailboxes(userId, row)),
  });
}));
