/* Apna Gmail service worker: safe offline shell + strictly limited mail cache + Web Share Target + Web Push.
 * NEVER caches passwords, auth tokens, sessions, OTPs, accounts, domains, settings, or attachments.
 */
const SHELL_CACHE = 'apna-gmail-shell-v3';
const MAIL_CACHE = 'apna-gmail-mail-v3';
const SHARE_CACHE = 'apna-gmail-share-v1';
const SHELL = ['/', '/manifest.webmanifest', '/logo.svg', '/icons/icon-192.png', '/icons/icon-512.png'];
const NEVER_CACHE_API = [
  /^\/api\/auth\//,
  /^\/api\/sessions/,
  /^\/api\/accounts/,
  /^\/api\/domains/,
  /^\/api\/settings/,
  /^\/api\/otp/,
  /^\/api\/attachments\//,
  /^\/api\/push\//,
  /^\/api\/events/,
  /^\/api\/drafts/,
];
const OFFLINE_MAIL_API = [/^\/api\/mail\?/, /^\/api\/mail\/thread\//, /^\/api\/mail\/message\//];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('apna-gmail-') && k !== SHELL_CACHE && k !== MAIL_CACHE && k !== SHARE_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'CLEAR_PRIVATE_CACHE') {
    event.waitUntil(Promise.all([caches.delete(MAIL_CACHE), caches.delete(SHARE_CACHE)]));
  }
});

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const title = String(formData.get('title') || '').slice(0, 500);
    const text = String(formData.get('text') || '').slice(0, 50000);
    const url = String(formData.get('url') || '').slice(0, 2000);
    const rawFiles = formData.getAll('files').filter((f) => f && typeof f === 'object' && 'arrayBuffer' in f);
    const files = [];
    let totalBytes = 0;
    for (const f of rawFiles.slice(0, 10)) {
      if (f.size > 15 * 1024 * 1024 || totalBytes + f.size > 20 * 1024 * 1024) continue;
      totalBytes += f.size;
      const buf = await f.arrayBuffer();
      files.push({
        filename: String(f.name || 'shared-file').slice(0, 200),
        contentType: String(f.type || 'application/octet-stream'),
        content: arrayBufferToBase64(buf),
      });
    }
    const cache = await caches.open(SHARE_CACHE);
    await cache.put(
      new Request('/__apna_shared__'),
      new Response(JSON.stringify({ title, text, url, files, createdAt: Date.now() }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  } catch {
    /* ignore malformed share payloads */
  }
  return Response.redirect('/?share=1', 303);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // OS Web Share Target (Android / compatible desktop apps sharing text, links, or files into Apna Gmail).
  if (req.method === 'POST' && url.pathname === '/share-target') {
    event.respondWith(handleShareTarget(req));
    return;
  }

  if (req.method !== 'GET') return;

  // App shell: network first, fall back to cached shell.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('/', copy));
          }
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }

  const pathWithQuery = url.pathname + url.search;

  // Sensitive API endpoints: always go straight to network, never cache.
  if (NEVER_CACHE_API.some((re) => re.test(pathWithQuery))) {
    return;
  }

  // Explicitly authorized offline mail content only (network first, cleared on logout).
  if (OFFLINE_MAIL_API.some((re) => re.test(pathWithQuery))) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(MAIL_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.open(MAIL_CACHE).then((c) =>
            c.match(req).then(
              (cached) =>
                cached ||
                new Response(JSON.stringify({ error: 'You are offline.' }), {
                  status: 503,
                  headers: { 'Content-Type': 'application/json' },
                }),
            ),
          ),
        ),
    );
    return;
  }

  if (url.pathname.startsWith('/api/')) return;

  // Static public assets: cache first, refresh in background.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || network;
    }),
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Apna Gmail', body: event.data ? event.data.text() : '' }; }
  const title = data.title || 'Apna Gmail';
  const options = {
    body: data.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/favicon-32.png',
    tag: data.tag || undefined,
    renotify: !!data.tag,
    timestamp: data.timestamp || Date.now(),
    data: { url: data.url || data.link || '/', type: data.type || '' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          try { client.postMessage({ type: 'navigate', url: target }); } catch { /* ignore */ }
          return;
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
