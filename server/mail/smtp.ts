import nodemailer from 'nodemailer';
import { randomToken } from '../crypto.ts';
import { htmlToText, sanitizeComposeHtml } from '../sanitize.ts';
import type { AccountRow, DraftInput, SendResult } from './types.ts';
import { accountPassword } from './imap.ts';

function buildMailOptions(account: AccountRow, draft: DraftInput) {
  const domain = account.email.split('@')[1] || 'localhost';
  const messageId = `<${Date.now().toString(36)}.${randomToken(8)}@${domain}>`;
  const html = sanitizeComposeHtml(draft.html || '');
  const text = draft.text || htmlToText(html);
  const refs = (draft.references || []).filter(Boolean);
  const fromName = draft.fromName || account.display_name || account.email.split('@')[0];
  const attachments = (draft.attachments || []).slice(0, 20).map((a) => ({
    filename: (a.filename || 'attachment').replace(/[\r\n"\\/]/g, '_').slice(0, 200),
    contentType: a.contentType || 'application/octet-stream',
    content: Buffer.from(a.content || '', 'base64'),
    ...(a.contentId ? { cid: a.contentId, contentDisposition: 'inline' as const } : {}),
  }));
  const mailOptions: any = {
    from: { name: fromName, address: account.email },
    to: draft.to.map((t) => ({ name: t.name || '', address: t.email })),
    cc: draft.cc?.length ? draft.cc.map((t) => ({ name: t.name || '', address: t.email })) : undefined,
    bcc: draft.bcc?.length ? draft.bcc.map((t) => ({ name: t.name || '', address: t.email })) : undefined,
    subject: draft.subject || '(no subject)',
    html: html || undefined,
    text,
    attachments,
    messageId,
    inReplyTo: draft.inReplyTo || undefined,
    references: refs.length ? refs.join(' ') : undefined,
    date: new Date(),
  };
  return { mailOptions, messageId };
}

/** Compiles a draft to raw RFC 5322 MIME and recipient envelope without sending. */
export async function compileDraft(account: AccountRow, draft: DraftInput): Promise<{ raw: Buffer; messageId: string; envelope: { from: string; to: string[] } }> {
  const { mailOptions, messageId } = buildMailOptions(account, draft);
  const compiler = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix', disableFileAccess: true, disableUrlAccess: true });
  const compiled: any = await compiler.sendMail(mailOptions);
  const raw: Buffer = Buffer.isBuffer(compiled.message) ? compiled.message : Buffer.from(compiled.message);
  const recipients = [...draft.to, ...(draft.cc || []), ...(draft.bcc || [])].map((r) => r.email);
  return { raw, messageId, envelope: { from: account.email, to: Array.from(new Set(recipients)) } };
}

function makeTransport(account: AccountRow, port: number, secure: boolean, starttls: boolean) {
  return nodemailer.createTransport({
    host: account.smtp_host,
    port,
    secure,
    requireTLS: starttls,
    auth: { user: account.username, pass: accountPassword(account) },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 60000,
    tls: { rejectUnauthorized: true, servername: account.smtp_host },
  });
}

function isConnectionFailure(err: any): boolean {
  const code = String(err?.code || '');
  return ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'EHOSTUNREACH'].includes(code) || /connect|timeout|socket|closed/i.test(String(err?.message || ''));
}

export class SmtpAuthError extends Error {}

/** Sends a draft through SMTP. Falls back from 465 (SSL) to 587 (STARTTLS) when the port is unreachable. */
export async function sendMail(account: AccountRow, draft: DraftInput): Promise<SendResult> {
  const { raw, messageId, envelope } = await compileDraft(account, draft);
  const attempts: { port: number; secure: boolean; starttls: boolean }[] = [
    { port: account.smtp_port, secure: !!account.smtp_secure, starttls: !!account.smtp_starttls },
  ];
  if (account.smtp_port === 465) attempts.push({ port: 587, secure: false, starttls: true });
  let lastErr: any = null;
  for (const a of attempts) {
    const transport = makeTransport(account, a.port, a.secure, a.starttls);
    try {
      const info: any = await transport.sendMail({ envelope, raw });
      transport.close();
      return {
        messageId,
        raw,
        envelope,
        accepted: (info.accepted || []).map((x: any) => (typeof x === 'string' ? x : x.address)),
        rejected: (info.rejected || []).map((x: any) => (typeof x === 'string' ? x : x.address)),
        response: String(info.response || ''),
      };
    } catch (err: any) {
      transport.close();
      lastErr = err;
      const authFail = err?.code === 'EAUTH' || /auth/i.test(String(err?.message || ''));
      if (authFail) throw new SmtpAuthError(`The outgoing server rejected the login: ${String(err?.response || err?.message || 'authentication failed')}`);
      if (!isConnectionFailure(err)) break;
    }
  }
  throw new Error(`Could not send the email: ${String(lastErr?.response || lastErr?.message || 'SMTP error')}`);
}
