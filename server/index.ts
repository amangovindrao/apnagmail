import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api } from './routes/api.ts';
import { organize } from './routes/organize.ts';
import { domains } from './routes/domains.ts';
import { extras } from './routes/extras.ts';
import { power } from './routes/power.ts';
import { bootEngine, shutdownEngine } from './mail/engine.ts';
import { allowedOrigins } from './auth.ts';
import { db } from './db.ts';
import { HttpError } from './util.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const PROD = process.argv.includes('--prod') || process.env.NODE_ENV === 'production';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : 'loopback');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (PROD) {
    if (req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === '1') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
    );
  }
  // Strict CORS allowlist (same-origin by default, optional ALLOWED_ORIGINS / PUBLIC_APP_URL).
  const origin = req.headers.origin;
  if (origin) {
    const allow = allowedOrigins();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    try {
      const o = new URL(origin);
      if (o.host === host || allow.includes(o.origin.toLowerCase())) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-apna-csrf');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      }
    } catch { /* ignore malformed origin */ }
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  // Block direct access to dotfiles, env files, databases, and keys.
  if (/(^|\/)(\.|data(\/|$)|.*\.sqlite|.*\.key$)/i.test(req.path) && !req.path.startsWith('/.well-known/')) {
    return res.status(404).end();
  }
  next();
});
app.use(express.json({ limit: '35mb' }));

app.get('/healthz', (_req, res) => res.json({ ok: true, name: 'Apna Gmail' }));
app.use('/api', api);
app.use('/api', domains);
app.use('/api', organize);
app.use('/api', extras);
app.use('/api', power);

// API 404 (never fall through to the SPA for unknown API routes).
app.use('/api', (_req, res) => { res.status(404).json({ error: 'Not found' }); });

// Error handler.
app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) {
    try { res.end(); } catch { /* ignore */ }
    return;
  }
  const status = err instanceof HttpError ? err.status : typeof err?.status === 'number' ? err.status : 500;
  const message = err instanceof HttpError ? err.message : status === 400 && err?.type === 'entity.parse.failed' ? 'Invalid request body.' : status === 413 ? 'Request is too large.' : 'Something went wrong. Try again.';
  if (status >= 500) console.error('[api]', req.method, req.path, err?.message || err);
  res.status(status).json({ error: message });
});

async function start() {
  if (PROD) {
    const dist = path.join(ROOT, 'dist');
    if (!fs.existsSync(path.join(dist, 'index.html'))) {
      console.error('dist/ not found. Run "npm run build" first.');
      process.exit(1);
    }
    app.use(express.static(dist, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
        if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(dist, 'index.html'));
    });
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({ root: ROOT, server: { middlewareMode: true, host: HOST, allowedHosts: true }, appType: 'spa' });
    app.use(vite.middlewares);
  }

  bootEngine();
  const server = app.listen(PORT, HOST, () => {
    console.log(`Apna Gmail is running at http://${HOST}:${PORT} (${PROD ? 'production' : 'development'})`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down cleanly…`);
    try { shutdownEngine(); } catch { /* ignore */ }
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// Keep background sync failures from stopping the server.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

start().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});
