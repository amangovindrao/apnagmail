import type { Request, Response, NextFunction } from 'express';
import { nowIso, run } from './db.ts';

export function isEmail(value: string): boolean {
  return typeof value === 'string' && value.length <= 320 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(value.trim());
}

export function normEmail(value: string): string {
  return (value || '').trim().toLowerCase();
}

export function str(value: unknown, max = 2000): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

export function parseEmailList(input: unknown): { name: string; email: string }[] {
  let raw: any = input;
  if (typeof raw === 'string') {
    raw = raw.split(/[,;]+/);
  }
  if (!Array.isArray(raw)) return [];
  const out: { name: string; email: string }[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const s = item.trim();
      const m = s.match(/^(.*)<([^>]+)>$/);
      if (m) {
        const email = normEmail(m[2]);
        if (isEmail(email)) out.push({ name: m[1].trim().replace(/^"|"$/g, '').slice(0, 200), email });
      } else if (isEmail(s)) {
        out.push({ name: '', email: normEmail(s) });
      }
    } else if (item && typeof item === 'object' && typeof item.email === 'string') {
      const email = normEmail(item.email);
      if (isEmail(email)) out.push({ name: str(item.name, 200), email });
    }
  }
  const seen = new Set<string>();
  return out.filter((e) => (seen.has(e.email) ? false : (seen.add(e.email), true)));
}

// ---------- Rate limiting (in-memory sliding window) ----------
const buckets = new Map<string, number[]>();
export function rateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    buckets.set(key, arr);
    return false;
  }
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

export function clientIp(req: Request): string {
  return (req.ip || req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

export function audit(userId: number | null, action: string, detail: string, req?: Request) {
  try {
    run(
      'INSERT INTO audit_logs (user_id, action, detail, ip, created_at) VALUES (?,?,?,?,?)',
      userId, action, detail.slice(0, 500), req ? clientIp(req) : '', nowIso(),
    );
  } catch {
    /* audit must never break a request */
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => Promise<any>) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function toBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}
