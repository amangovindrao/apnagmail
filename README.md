# Apna Gmail

A standalone, self-hosted professional email client inspired by Gmail's usability — built for **Hostinger Business Email** and other IMAP/SMTP mailboxes.

Connect your business mailboxes with just an email address and password, manage multiple custom domains, read and send real email over encrypted server-side IMAP/SMTP connections, automatically detect OTPs, meetings, and tasks, and install it as a PWA on desktop, Android, and iOS.

> **Production target:** `https://apnagmail.yashit.it`

---

## UI Screenshots

### Sign In
![Apna Gmail Sign In Screen](assets/screenshots/01-auth.png)

### Unified Inbox — List View
![Apna Gmail Unified Inbox List View](assets/screenshots/02-inbox-list.png)

### Conversation Reader — OTP Banner & External Image Privacy Control
![Apna Gmail Conversation Reader](assets/screenshots/03-reader.png)

### Unified Inbox — Grid View
![Apna Gmail Grid View](assets/screenshots/04-inbox-grid.png)

### Important Hub — Emails, Tasks, Deadlines, Meetings & Follow-ups
![Apna Gmail Important Hub](assets/screenshots/05-important.png)

### Settings — Websites & Domains Management
![Apna Gmail Websites and Domains Settings](assets/screenshots/06-domains.png)

### Add Professional Email Account — Smart Domain Prefix Generator
![Apna Gmail Connect Account Modal](assets/screenshots/07-connect-account.png)

---

## How It Works

Apna Gmail keeps **all** mail server connections, encryption keys, and database access strictly on the Node.js backend. The browser never talks to Hostinger directly and never sees mailbox passwords.

```mermaid
flowchart LR
    U["Browser / Installed PWA"] -->|"HTTPS · HttpOnly Session + CSRF"| N["Nginx Reverse Proxy"]
    N --> E["Express 5 API + SSE"]
    E --> DB[("SQLite (WAL)\nEncrypted Credentials")]
    E --> W["Background Engine\nIdleWorker · Scheduler · Reminders"]
    W -->|"IMAP IDLE + 2m poll\nimap.hostinger.com:993 (SSL)"| H["Hostinger / IMAP Server"]
    E -->|"SMTP 465 SSL\n(587 STARTTLS fallback)"| S["Hostinger / SMTP Server"]
    W --> P["Extraction Pipeline\nOTP · Meetings · Tasks · Categories"]
    P --> WP["Web Push (VAPID) + SSE"]
    WP --> U
```

### 1. Automatic Hostinger Connection
1. You enter your email address (or pick a saved domain and type only the prefix, e.g., `verify` + `@repzos.in`) and mailbox password.
2. The server tests real **IMAP** (`imap.hostinger.com:993`, SSL/TLS) and **SMTP** (`smtp.hostinger.com:465`, SSL/TLS with automatic fallback to `587` STARTTLS) and streams live progress steps back to the modal over Server-Sent Events (SSE).
3. On success, the password is encrypted at rest with **AES-256-GCM** using `MASTER_KEY` and saved to SQLite. The plaintext password is never returned to the browser or stored in `localStorage`/`sessionStorage`.

### 2. Websites, Domains & Smart Prefix Generation
- Manage domains like `repzos.in`, `thescaleon.com`, and `yashit.it` under **Settings → Websites & Domains**.
- Adding a domain performs an **informational** MX check for Hostinger (`mx1/mx2.hostinger.com`), without falsely claiming ownership.
- **Ownership verification** is strictly separate: add the generated `TXT` record (`_apna-verify` or `@`) in your DNS zone and click **Verify DNS** to validate it against live DNS via `node:dns/promises`.
- When adding a mailbox, pick any saved domain from the dropdown (or add a new website inline) and type only the prefix: `[ verify ] [ @repzos.in ]`. Note: the mailbox must already exist in Hostinger hPanel.

### 3. Real-Time Sync Engine (`server/mail/engine.ts` & `server/mail/sync.ts`)
- Each connected mailbox gets a single dedicated `IdleWorker` (no duplicate workers).
- Maintains a persistent **IMAP IDLE** connection to receive new-mail notifications instantly, backed by a **2-minute polling fallback** and exponential-backoff reconnection.
- Handles incremental UID syncing, `UIDVALIDITY` resets inside SQLite transactions, flag/deletion reconciliation, inbox body backfill after transient network drops, and offline action queueing (`pending_ops`).
- Scheduled sends (`scheduled_emails`) and task/meeting reminders run automatically in background timers.

### 4. Intelligent Email Pipeline (`server/pipeline.ts`)
Whenever a new email arrives in Inbox (bodies fetched via `mailparser` and sanitized with `sanitize-html`):
- **OTP Detection** (`server/extract/otp.ts`): Scans subject and text with strict verification-keyword proximity to avoid false positives from invoice numbers or years. Shows a one-click **Copy OTP** chip directly in the inbox row and hides the code text from notification previews by default.
- **Smart Categories** (`server/extract/categorize.ts`): Classifies into Primary, Work, Finance, Updates, Promotions, Social, or OTP.
- **Meeting & Task Extraction** (`server/extract/insights.ts` + optional `server/ai.ts`): Uses `chrono-node` (plus optional OpenAI-compatible AI via `AI_API_KEY`) to extract dates, times, timezones, links, locations, participants, deadlines, and priority without inventing missing dates or times. Suggestions are never auto-confirmed and invitations are never sent automatically.
- **Contacts**: Automatically captures sender/recipient contacts and links their recent conversations.

### 5. Security & Privacy
- **Server-only secrets:** Zero private environment variables exposed in frontend bundles; `sourcemap: false` in production builds.
- **Encrypted credentials:** AES-256-GCM at rest (`server/crypto.ts`), decrypted only inside authorized server IMAP/SMTP operations.
- **Auth & Sessions:** `scrypt` password hashing (`N=16384, r=8, p=1`), 30-day HTTP-only `SameSite=Lax` cookies with sliding renewal, constant-time double-submit CSRF + Origin allowlisting, rate limiting, password change with other-session revocation, and per-user data isolation on every route.
- **Email & Attachment Safety:** Server-side HTML sanitization (`sanitize-html`), external image blocking by default (per-message **Show images** toggle), sandboxed inline previews (images, PDF, plain text), `nosniff`, and hardened print popups.
- **HTTP Headers:** `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`, `COOP`, `CORP`, and `Cache-Control: no-store` on private API responses.
- **Safe PWA Caching:** Service worker (`public/sw.js`) never caches auth, sessions, OTPs, accounts, domains, settings, or attachments, and wipes cached offline mail on logout.

---

## Features

- Gmail-inspired desktop & mobile layout with **List View** and **Grid View** (persisted preference)
- Unified inbox + individual mailbox views with account switcher & per-account signatures
- Compose, Reply, Reply all, Forward, CC/BCC, rich-text formatting, links, multiple attachments, inline images (`cid:`), draft autosave (local + IMAP Drafts), undo send countdown, scheduled send
- Archive, Delete, Spam, Star, Important, Read/Unread, Snooze, Custom Labels, Folder move, Bulk actions, Threading, Print
- Advanced search (`from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `before:`, `after:`, `larger:`, `smaller:`) + filter panel (including Starred and Account filters)
- Dedicated **Verification codes (OTP)**, **Tasks** (snooze, priority, custom reminders), **Meetings** (Accept/Edit/Dismiss + `.ics` calendar export), **Important hub** (filters & sorting), and **Contacts** (recent conversations)
- Per-mailbox notification preferences, in-app notification center, and VAPID Web Push
- Light & dark themes, keyboard shortcuts (`?` to view), skeleton loading, and installable PWA (desktop, Android, iOS Add to Home Screen)

---

## Quick Start (Local)

Requires **Node.js 22.5+** (built-in `node:sqlite`).

```bash
npm install
npm run build
npm start        # production server at http://127.0.0.1:8787
```

For development:

```bash
npm run dev
```

Typecheck and build:

```bash
npm run typecheck
npm run build
```

---

## Production Deployment

> **Important:** Do **not** deploy this repo directly to **Vercel**. Vercel serverless functions have no persistent filesystem (for SQLite + encryption keys) and cannot keep long-running **IMAP IDLE** connections, scheduled-send timers, reminder timers, or in-memory SSE streams alive.

### Easiest Option: Railway or Render (5 Minutes, Zero Rewrite)

Both platforms deploy directly from this GitHub repo using the included [`Dockerfile`](Dockerfile), keeping **every** feature working (SQLite on a persistent volume, real Hostinger IMAP IDLE, SMTP 465/587, SSE, scheduled sends, reminders, and Web Push).

**Railway (`railway.json` included):**
1. Go to [railway.app](https://railway.app) → **New Project** → **Deploy from GitHub Repo** → select `amangovindrao/apnagmail`.
2. Add a **Volume** mounted at `/var/data` (stores `apna.sqlite` and `vapid.json`).
3. Set these **Variables**:
   - `PUBLIC_APP_URL` = `https://apnagmail.yashit.it`
   - `MASTER_KEY` = 64-char hex string from `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
4. Under **Settings → Networking → Custom Domain**, add `apnagmail.yashit.it` and create the `CNAME` record Railway shows in your DNS manager.
   *(Keep replicas at `1` so only one IMAP IDLE worker runs per mailbox.)*

**Render (`render.yaml` included):**
1. Go to [render.com](https://render.com) → **New → Blueprint** → connect `amangovindrao/apnagmail`.
2. Fill in `PUBLIC_APP_URL` (`https://apnagmail.yashit.it`) and `MASTER_KEY` (64-char hex string).
3. Add your custom domain `apnagmail.yashit.it` under **Settings → Custom Domains** and point your DNS record to Render.

### Alternative: Hostinger VPS

Because Apna Gmail maintains persistent **IMAP IDLE** connections, background reminder/scheduler timers, and a SQLite database (`node:sqlite`), a VPS (or compatible Node.js host supporting persistent processes and outbound ports `993`, `465`, `587`) is required instead of ordinary static/shared hosting.

Ready-to-use configs are provided in `deploy/`:
- `deploy/nginx.apnagmail.yashit.it.conf` — Nginx reverse proxy with HTTPS redirect, TLS 1.2/1.3, HSTS, dotfile/DB blocking, and unbuffered SSE proxy.
- `deploy/apna-gmail.service` — Hardened systemd service unit.
- `deploy/ecosystem.config.cjs` — Single-instance PM2 config (`instances: 1`, `exec_mode: 'fork'` to avoid duplicate workers).

### Environment Variables

Copy `.env.example` to your server-side env file (e.g., `/etc/apna-gmail/apna-gmail.env`, outside the web root). **Never commit `.env` files.**

| Variable | Purpose |
|---|---|
| `NODE_ENV` | Set to `production` |
| `HOST` | Bind address (default `127.0.0.1` behind Nginx) |
| `PORT` | Server port (default `8787`) |
| `PUBLIC_APP_URL` | Public URL (e.g. `https://apnagmail.yashit.it`) |
| `ALLOWED_ORIGINS` | Optional comma-separated extra allowed origins |
| `COOKIE_SECURE` | Set to `1` behind HTTPS |
| `APNA_DATA_DIR` | Persistent data directory outside public web root (e.g. `/var/lib/apna-gmail`) |
| `MASTER_KEY` | **Required in production:** 64-char hex key for AES-256-GCM encryption (back up separately from the DB) |
| `AI_BASE_URL` | Optional OpenAI-compatible API base URL |
| `AI_API_KEY` | Optional API key for AI meeting/task extraction |
| `AI_MODEL` | Optional model name |
| `VAPID_SUBJECT` | Optional contact `mailto:` for Web Push |
| `VAPID_PUBLIC_KEY` | Optional VAPID public key |
| `VAPID_PRIVATE_KEY` | Optional VAPID private key (server-side only) |

---

## Project Structure

```text
├── assets/screenshots/   # Real UI screenshots used in README
├── deploy/               # Nginx, systemd, and PM2 configs for Hostinger VPS
├── public/               # PWA manifest, service worker, logo, icons
├── scripts/              # Icon generation script
├── server/               # Express 5 API, auth, crypto, IMAP/SMTP engine, extractors
│   ├── extract/          # OTP, category, meeting & task detection
│   ├── mail/             # IMAP, SMTP, sync engine, IDLE workers, mail actions
│   └── routes/           # REST & SSE API routes (api, domains, organize)
└── src/                  # React 19 + TypeScript frontend
    ├── components/       # Auth, Compose, ConnectAccount, MailPanel, Reader
    ├── lib/              # Formatting, Web Push, .ics calendar export
    └── views/            # Tasks, Meetings, Important, OTP, Contacts, Settings, Domains
```

---

## Known Notes

- **Dependency audit:** `nodemailer` is currently on `^7.0.0` (with `disableFileAccess: true`, `disableUrlAccess: true`, and strict address validation enabled). `npm audit` flags an advisory affecting `nodemailer <= 10.1.3` with a breaking upgrade to `10.x` — plan a tested major upgrade before heavy public traffic.
- **Screenshots:** Generated from a temporary isolated local database for demonstration; no real credentials or private emails are included in this repository.
