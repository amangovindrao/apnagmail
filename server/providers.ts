import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';

export interface MailServerConfig {
  provider: string;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpStarttls: boolean;
  username: string;
}

export class MailAuthError extends Error {
  code = 'AUTH';
}
export class MailNetError extends Error {
  code = 'NETWORK';
}

const KNOWN: Record<string, Partial<MailServerConfig>> = {
  'gmail.com': { provider: 'gmail', imapHost: 'imap.gmail.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true },
  'googlemail.com': { provider: 'gmail', imapHost: 'imap.gmail.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.gmail.com', smtpPort: 465, smtpSecure: true },
  'outlook.com': { provider: 'outlook', imapHost: 'outlook.office365.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecure: false, smtpStarttls: true },
  'hotmail.com': { provider: 'outlook', imapHost: 'outlook.office365.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecure: false, smtpStarttls: true },
  'live.com': { provider: 'outlook', imapHost: 'outlook.office365.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecure: false, smtpStarttls: true },
  'yahoo.com': { provider: 'yahoo', imapHost: 'imap.mail.yahoo.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465, smtpSecure: true },
  'icloud.com': { provider: 'icloud', imapHost: 'imap.mail.me.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.mail.me.com', smtpPort: 587, smtpSecure: false, smtpStarttls: true },
  'me.com': { provider: 'icloud', imapHost: 'imap.mail.me.com', imapPort: 993, imapSecure: true, smtpHost: 'smtp.mail.me.com', smtpPort: 587, smtpSecure: false, smtpStarttls: true },
};

const HOSTINGER: Partial<MailServerConfig> = {
  provider: 'hostinger',
  imapHost: 'imap.hostinger.com', imapPort: 993, imapSecure: true,
  smtpHost: 'smtp.hostinger.com', smtpPort: 465, smtpSecure: true,
};

export function hostingerConfig(email: string): MailServerConfig {
  return { ...(HOSTINGER as MailServerConfig), username: email };
}

/** Builds the ordered list of server configurations to try for an email address. */
export function buildCandidates(email: string, hint?: Partial<MailServerConfig>, preferHostinger = false): MailServerConfig[] {
  const domain = email.split('@')[1]?.toLowerCase() || '';
  const list: MailServerConfig[] = [];
  if (hint?.imapHost && hint?.smtpHost) {
    list.push({
      provider: hint.provider || 'custom',
      imapHost: hint.imapHost,
      imapPort: Number(hint.imapPort) || 993,
      imapSecure: hint.imapSecure !== false,
      smtpHost: hint.smtpHost,
      smtpPort: Number(hint.smtpPort) || 465,
      smtpSecure: hint.smtpSecure !== false,
      smtpStarttls: !!hint.smtpStarttls,
      username: email,
    });
  }
  if (preferHostinger) list.push(hostingerConfig(email));
  const known = KNOWN[domain];
  if (known) list.push({ ...(known as MailServerConfig), username: email });
  list.push(hostingerConfig(email));
  list.push({
    provider: 'custom',
    imapHost: `imap.${domain}`, imapPort: 993, imapSecure: true,
    smtpHost: `smtp.${domain}`, smtpPort: 465, smtpSecure: true, smtpStarttls: false,
    username: email,
  });
  list.push({
    provider: 'custom',
    imapHost: `mail.${domain}`, imapPort: 993, imapSecure: true,
    smtpHost: `mail.${domain}`, smtpPort: 465, smtpSecure: true, smtpStarttls: false,
    username: email,
  });
  list.push({
    provider: 'custom',
    imapHost: `imap.${domain}`, imapPort: 993, imapSecure: true,
    smtpHost: `smtp.${domain}`, smtpPort: 587, smtpSecure: false, smtpStarttls: true,
    username: email,
  });
  // De-duplicate by host/port.
  const seen = new Set<string>();
  return list.filter((c) => {
    const k = `${c.imapHost}:${c.imapPort}|${c.smtpHost}:${c.smtpPort}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function isAuthError(err: any): boolean {
  if (!err) return false;
  if (err.authenticationFailed === true) return true;
  const code = String(err.code || err.serverResponseCode || '').toUpperCase();
  const msg = String(err.responseText || err.message || '');
  if (['EAUTH', 'AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED'].includes(code)) return true;
  if (/AUTHENTICATIONFAILED|LOGIN FAILED|INVALID CREDENTIALS|AUTHENTICATION FAILED/i.test(msg)) return true;
  return false;
}

export function friendlyAuthError(email: string, err: any): string {
  const msg = String(err?.responseText || err?.message || '');
  if (/app.?password|application.?specific/i.test(msg)) {
    return 'This provider needs an app password instead of your normal password. Create one in the provider account settings and try again.';
  }
  if (/two.?factor|2fa|multi.?factor/i.test(msg)) {
    return 'This mailbox requires two-step verification or an app password. Enable it and use the app password.';
  }
  if (/imap.*(disabled|not enabled)|mailbox.*not.*(allowed|enabled)/i.test(msg)) {
    return 'IMAP access is turned off for this mailbox. Enable IMAP in the mail provider settings.';
  }
  if (/too many|rate limit|throttl/i.test(msg)) {
    return 'The mail server refused too many attempts. Wait a few minutes and try again.';
  }
  return `The mail server did not accept the login for ${email}. Check the email address and password. For Hostinger, make sure the mailbox exists in hPanel and that IMAP access is enabled.`;
}

export async function verifyImap(cfg: MailServerConfig, password: string, timeoutMs = 20000): Promise<void> {
  const client = new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: cfg.imapSecure,
    auth: { user: cfg.username, pass: password },
    logger: false,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs + 5000,
    tls: { rejectUnauthorized: true, servername: cfg.imapHost },
  });
  // ImapFlow emits 'error' on late socket failures; without a listener this crashes the process.
  client.on('error', () => { /* handled through connect()/logout() */ });
  try {
    await client.connect();
  } catch (err: any) {
    try { client.close(); } catch { /* ignore */ }
    if (isAuthError(err)) throw new MailAuthError(friendlyAuthError(cfg.username, err));
    throw new MailNetError(`Could not reach ${cfg.imapHost}:${cfg.imapPort}.`);
  }
  try {
    await client.logout();
  } catch { /* ignore logout errors */ }
  try { client.close(); } catch { /* ignore */ }
}

export async function verifySmtp(cfg: MailServerConfig, password: string, timeoutMs = 20000): Promise<{ port: number; secure: boolean; starttls: boolean }> {
  const attempts: { port: number; secure: boolean; starttls: boolean }[] = [{ port: cfg.smtpPort, secure: cfg.smtpSecure, starttls: cfg.smtpStarttls }];
  if (cfg.smtpPort === 465) attempts.push({ port: 587, secure: false, starttls: true });
  let lastErr: any = null;
  for (const a of attempts) {
    const transport = nodemailer.createTransport({
      host: cfg.smtpHost,
      port: a.port,
      secure: a.secure,
      requireTLS: a.starttls,
      auth: { user: cfg.username, pass: password },
      disableFileAccess: true,
      disableUrlAccess: true,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs + 5000,
      tls: { rejectUnauthorized: true, servername: cfg.smtpHost },
    });
    try {
      await transport.verify();
      transport.close();
      return a;
    } catch (err: any) {
      transport.close();
      lastErr = err;
      if (isAuthError(err)) throw new MailAuthError(friendlyAuthError(cfg.username, err));
      // Connection error: try the next port.
    }
  }
  throw new MailNetError(`Could not reach the outgoing server ${cfg.smtpHost}. ${String(lastErr?.message || '')}`.trim());
}

export type ProgressFn = (step: string, detail?: string) => void;

/**
 * Finds a working IMAP + SMTP configuration and verifies the credentials.
 * Tries the provider hint, known provider presets, Hostinger, then domain-based guesses.
 */
export async function resolveAndVerify(
  email: string,
  password: string,
  hint: Partial<MailServerConfig> | undefined,
  onProgress: ProgressFn,
  opts?: { preferHostinger?: boolean },
): Promise<MailServerConfig> {
  const candidates = buildCandidates(email, hint, !!opts?.preferHostinger);
  let lastError: any = null;
  for (let i = 0; i < candidates.length; i++) {
    const cfg = candidates[i];
    onProgress('imap', `Checking incoming mail server ${cfg.imapHost}:${cfg.imapPort} (${i + 1} of ${candidates.length})`);
    try {
      await verifyImap(cfg, password);
    } catch (err: any) {
      if (err instanceof MailAuthError) throw err;
      lastError = err;
      continue;
    }
    onProgress('smtp', `Incoming server OK (${cfg.imapHost}:${cfg.imapPort}). Checking outgoing mail server ${cfg.smtpHost}`);
    try {
      const smtp = await verifySmtp(cfg, password);
      const finalCfg: MailServerConfig = { ...cfg, smtpPort: smtp.port, smtpSecure: smtp.secure, smtpStarttls: smtp.starttls };
      const proto = smtp.secure ? 'SSL/TLS' : 'STARTTLS';
      onProgress('smtp_ok', `Outgoing server OK (${cfg.smtpHost}:${smtp.port} ${proto})`);
      onProgress('done', `Connected with ${cfg.imapHost} (IMAP) and ${cfg.smtpHost}:${smtp.port} (SMTP)`);
      return finalCfg;
    } catch (err: any) {
      if (err instanceof MailAuthError) throw err;
      lastError = err;
    }
  }
  throw new MailNetError(
    `Could not find a working mail server for ${email}. ${lastError?.message || 'Check your internet connection and try again.'}`,
  );
}
