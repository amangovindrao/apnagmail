import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { all, get, nowIso, run } from './db.ts';
import { hashPassword, randomToken, sha256, verifyPassword } from './crypto.ts';
import { audit, clientIp, HttpError, rateLimit, str } from './util.ts';

export interface UserRow {
  id: number;
  email: string;
  name: string;
  password_hash: string;
  timezone: string;
  created_at: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserRow;
      sessionId?: number;
    }
  }
}

const SESSION_COOKIE = 'apna_session';
const CSRF_COOKIE = 'apna_csrf';
const SESSION_DAYS = 30;

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

function isHttps(req: Request): boolean {
  return req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https';
}

function cookieOptions(req: Request, maxAgeMs: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isHttps(req) || process.env.COOKIE_SECURE === '1',
    maxAge: maxAgeMs,
    path: '/',
  };
}

export function createSession(req: Request, res: Response, userId: number, userAgent = '') {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  run(
    'INSERT INTO sessions (token_hash, user_id, user_agent, created_at, expires_at) VALUES (?,?,?,?,?)',
    sha256(token), userId, userAgent.slice(0, 300), nowIso(), expires.toISOString(),
  );
  res.cookie(SESSION_COOKIE, token, cookieOptions(req, SESSION_DAYS * 86400_000));
  // Rotate CSRF token on login.
  res.cookie(CSRF_COOKIE, randomToken(24), { ...cookieOptions(req, SESSION_DAYS * 86400_000), httpOnly: false });
}

export function destroySession(req: Request, res: Response) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) {
    run('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?', nowIso(), sha256(cookies[SESSION_COOKIE]));
  }
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.clearCookie(CSRF_COOKIE, { path: '/' });
}

export function attachUser(req: Request, res: Response, next: NextFunction) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (token) {
    const row = get<UserRow & { session_id: number; expires_at: string; revoked_at: string | null }>(
      `SELECT u.*, s.id AS session_id, s.expires_at, s.revoked_at FROM sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      sha256(token),
    );
    if (row && !row.revoked_at) {
      const expMs = new Date(row.expires_at).getTime();
      if (expMs > Date.now()) {
        req.user = row;
        req.sessionId = row.session_id;
        // Sliding renewal: extend session when less than half its lifetime remains.
        if (expMs - Date.now() < (SESSION_DAYS / 2) * 86400_000) {
          const nextExp = new Date(Date.now() + SESSION_DAYS * 86400_000);
          run('UPDATE sessions SET expires_at = ? WHERE id = ?', nextExp.toISOString(), row.session_id);
          res.cookie(SESSION_COOKIE, token, cookieOptions(req, SESSION_DAYS * 86400_000));
        }
      }
    }
  }
  next();
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) return next(new HttpError(401, 'Please sign in.'));
  next();
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function allowedOrigins(): string[] {
  const raw = [process.env.PUBLIC_APP_URL || '', process.env.ALLOWED_ORIGINS || ''].join(',');
  return raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
}

/** CSRF guard for state-changing requests: constant-time double-submit cookie + Origin check. */
export function csrfGuard(req: Request, _res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const cookies = parseCookies(req);
  const header = req.headers['x-apna-csrf'];
  if (!cookies[CSRF_COOKIE] || typeof header !== 'string' || !safeEqual(header, cookies[CSRF_COOKIE])) {
    return next(new HttpError(403, 'Invalid security token. Reload the page and try again.'));
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const allow = allowedOrigins();
      const originNorm = o.origin.toLowerCase();
      if (o.host !== host && !allow.includes(originNorm)) {
        return next(new HttpError(403, 'Cross-origin request blocked.'));
      }
    } catch {
      return next(new HttpError(403, 'Bad origin.'));
    }
  }
  next();
}

export function registerUser(req: Request, res: Response) {
  const ip = clientIp(req);
  if (!rateLimit(`register:${ip}`, 10, 10 * 60_000)) throw new HttpError(429, 'Too many attempts. Try again later.');
  const email = str(req.body?.email, 320).trim().toLowerCase();
  const name = str(req.body?.name, 120).trim();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const timezone = str(req.body?.timezone, 80) || 'UTC';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'Enter a valid email address.');
  if (password.length < 8) throw new HttpError(400, 'Password must have at least 8 characters.');
  if (get('SELECT id FROM users WHERE email = ?', email)) throw new HttpError(409, 'An account with this email already exists.');
  const r = run(
    'INSERT INTO users (email, name, password_hash, timezone, created_at) VALUES (?,?,?,?,?)',
    email, name || email.split('@')[0], hashPassword(password), timezone, nowIso(),
  );
  audit(r.lastInsertRowid, 'auth.register', email, req);
  createSession(req, res, r.lastInsertRowid, String(req.headers['user-agent'] || ''));
  res.json({ user: publicUser(get('SELECT * FROM users WHERE id = ?', r.lastInsertRowid)!) });
}

export function loginUser(req: Request, res: Response) {
  const ip = clientIp(req);
  const email = str(req.body?.email, 320).trim().toLowerCase();
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!rateLimit(`login:${ip}:${email}`, 10, 10 * 60_000)) throw new HttpError(429, 'Too many sign-in attempts. Wait 10 minutes.');
  const user = get<UserRow>('SELECT * FROM users WHERE email = ?', email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    audit(user?.id ?? null, 'auth.login_failed', email, req);
    throw new HttpError(401, 'Wrong email or password.');
  }
  createSession(req, res, user.id, String(req.headers['user-agent'] || ''));
  audit(user.id, 'auth.login', email, req);
  res.json({ user: publicUser(user) });
}

export function changePassword(req: Request, res: Response) {
  const user = req.user!;
  if (!rateLimit(`pwchange:${user.id}`, 8, 10 * 60_000)) throw new HttpError(429, 'Too many attempts. Wait a few minutes.');
  const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const nextPw = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (!verifyPassword(current, user.password_hash)) {
    audit(user.id, 'auth.password_change_failed', 'wrong current password', req);
    throw new HttpError(400, 'Current password is incorrect.');
  }
  if (nextPw.length < 8) throw new HttpError(400, 'New password must have at least 8 characters.');
  run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(nextPw), user.id);
  // Revoke all other sessions on password change.
  if (req.sessionId) run('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', nowIso(), user.id, req.sessionId);
  audit(user.id, 'auth.password_changed', 'other sessions revoked', req);
  res.json({ ok: true });
}

export function publicUser(u: UserRow) {
  return { id: u.id, email: u.email, name: u.name, timezone: u.timezone, createdAt: u.created_at };
}

export function getSettings(userId: number): Record<string, any> {
  const defaults: Record<string, any> = {
    theme: 'system',
    viewMode: 'list',
    pageSize: 50,
    signatureHtml: '',
    otpPreviews: true,
    otpInNotifications: false,
    notifyNewMail: true,
    notifyImportant: true,
    notifyOtp: true,
    notifyMeetings: true,
    notifyTasks: true,
    notifyFailures: true,
    loadRemoteImages: false,
    undoSeconds: 8,
  };
  for (const row of all<{ key: string; value: string }>('SELECT key, value FROM settings WHERE user_id = ?', userId)) {
    try { defaults[row.key] = JSON.parse(row.value); } catch { /* ignore */ }
  }
  return defaults;
}

export function setSetting(userId: number, key: string, value: any) {
  run(
    'INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value',
    userId, key, JSON.stringify(value),
  );
}

export function listSessions(userId: number) {
  return all(
    'SELECT id, user_agent, created_at, expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC',
    userId, nowIso(),
  );
}

export function revokeSession(userId: number, sessionId: number) {
  run('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ?', nowIso(), sessionId, userId);
}
