import { Router } from 'express';
import { all, get, nowIso, run } from '../db.ts';
import { requireAuth } from '../auth.ts';
import { emitUser } from '../bus.ts';
import { asyncRoute, HttpError, str } from '../util.ts';
import { ensureBodyLoaded } from '../mail/sync.ts';
import { summarizeEmail } from '../ai.ts';
import { htmlToText } from '../sanitize.ts';

export const power = Router();
power.use(requireAuth);

// ---------------------------------------------------------------------------
// 1. Attachments Hub (search & filter across ALL connected mailboxes)
// ---------------------------------------------------------------------------

function classifyAttachment(mime: string, name: string): 'pdf' | 'image' | 'doc' | 'sheet' | 'other' {
  const m = (mime || '').toLowerCase();
  const n = (name || '').toLowerCase();
  if (m.includes('pdf') || n.endsWith('.pdf')) return 'pdf';
  if (m.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/.test(n)) return 'image';
  if (m.includes('spreadsheet') || m.includes('excel') || m.includes('csv') || /\.(xlsx?|csv|ods)$/.test(n)) return 'sheet';
  if (m.includes('word') || m.includes('document') || m.includes('text/') || m.includes('presentation') || /\.(docx?|rtf|txt|pptx?|odt)$/.test(n)) return 'doc';
  return 'other';
}

power.get('/attachments-hub', (req, res) => {
  const userId = req.user!.id;
  const type = str(req.query.type, 20).toLowerCase() || 'all';
  const q = str(req.query.q, 120).trim().toLowerCase();
  const rows = all<any>(
    `SELECT att.id, att.filename, att.content_type AS contentType, att.size, att.message_id AS messageId,
            m.subject, m.from_name AS fromName, m.from_email AS fromEmail, m.date, m.account_id AS accountId,
            m.thread_id AS threadId, a.email AS accountEmail, a.color AS accountColor
     FROM attachments att
     JOIN messages m ON m.id = att.message_id
     JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND att.is_inline = 0
     ORDER BY m.date DESC, att.id DESC
     LIMIT 400`,
    userId,
  );
  let items = rows.map((r) => ({ ...r, kind: classifyAttachment(r.contentType, r.filename) }));
  if (type !== 'all') items = items.filter((i) => i.kind === type);
  if (q) {
    items = items.filter((i) =>
      `${i.filename} ${i.subject} ${i.fromName} ${i.fromEmail} ${i.accountEmail}`.toLowerCase().includes(q),
    );
  }
  const counts = {
    all: rows.length,
    pdf: rows.filter((r) => classifyAttachment(r.contentType, r.filename) === 'pdf').length,
    image: rows.filter((r) => classifyAttachment(r.contentType, r.filename) === 'image').length,
    doc: rows.filter((r) => classifyAttachment(r.contentType, r.filename) === 'doc').length,
    sheet: rows.filter((r) => classifyAttachment(r.contentType, r.filename) === 'sheet').length,
  };
  res.json({ attachments: items.slice(0, 200), counts });
});

// ---------------------------------------------------------------------------
// 2. Smart Sweep / Sender Cleanup & Auto-Clean Old OTPs
// ---------------------------------------------------------------------------

power.get('/sweep', (req, res) => {
  const userId = req.user!.id;
  const rows = all<any>(
    `SELECT lower(m.from_email) AS email,
            MAX(m.from_name) AS name,
            COUNT(*) AS count,
            SUM(COALESCE(m.size, 0)) AS totalSize,
            SUM(CASE WHEN m.is_read = 0 THEN 1 ELSE 0 END) AS unreadCount,
            MAX(m.date) AS lastDate,
            MAX(m.list_unsubscribe) AS hasUnsubscribe
     FROM messages m
     JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND COALESCE(f.special_use, '') NOT IN ('trash', 'spam', 'sent', 'drafts')
       AND m.is_archived = 0 AND m.from_email != ''
     GROUP BY lower(m.from_email)
     ORDER BY COUNT(*) DESC, totalSize DESC
     LIMIT 40`,
    userId,
  );
  const oldOtpCount = get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM messages m JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND m.otp_code IS NOT NULL AND m.date < ?
       AND COALESCE(f.special_use, '') NOT IN ('trash', 'spam')`,
    userId, new Date(Date.now() - 7 * 86400_000).toISOString(),
  )?.c || 0;
  res.json({ senders: rows, oldOtpCount });
});

power.post('/sweep/action', (req, res) => {
  const userId = req.user!.id;
  const email = str(req.body?.email, 250).trim().toLowerCase();
  const action = str(req.body?.action, 30);
  if (!email) throw new HttpError(400, 'Missing sender email.');
  if (!['archive', 'trash', 'keep_latest'].includes(action)) throw new HttpError(400, 'Invalid action.');
  const rows = all<{ id: number; date: string }>(
    `SELECT m.id, m.date FROM messages m
     JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND lower(m.from_email) = ?
       AND COALESCE(f.special_use, '') NOT IN ('trash', 'spam', 'sent', 'drafts') AND m.is_archived = 0
     ORDER BY m.date DESC`,
    userId, email,
  );
  const targetIds = action === 'keep_latest' ? rows.slice(1).map((r) => r.id) : rows.map((r) => r.id);
  if (!targetIds.length) { res.json({ ok: true, affected: 0 }); return; }
  const ph = targetIds.map(() => '?').join(',');
  if (action === 'archive' || action === 'keep_latest') {
    run(`UPDATE messages SET is_archived = 1, is_read = 1, updated_at = ? WHERE id IN (${ph})`, nowIso(), ...targetIds);
  } else if (action === 'trash') {
    // Move to account's Trash folder locally (falls back to archiving if no trash folder exists)
    for (const id of targetIds) {
      const m = get<{ account_id: number }>('SELECT account_id FROM messages WHERE id = ?', id);
      const tf = m ? get<{ path: string }>("SELECT path FROM folders WHERE account_id = ? AND special_use = 'trash' LIMIT 1", m.account_id) : undefined;
      if (tf) {
        run('UPDATE OR IGNORE messages SET folder_path = ?, updated_at = ? WHERE id = ?', tf.path, nowIso(), id);
      } else {
        run('UPDATE messages SET is_archived = 1, updated_at = ? WHERE id = ?', nowIso(), id);
      }
    }
  }
  emitUser(userId, { type: 'refresh' });
  res.json({ ok: true, affected: targetIds.length });
});

power.post('/sweep/auto-clean-otp', (req, res) => {
  const userId = req.user!.id;
  const days = Math.max(1, Math.min(90, Number(req.body?.days) || 7));
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = all<{ id: number; account_id: number }>(
    `SELECT m.id, m.account_id FROM messages m JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND m.otp_code IS NOT NULL AND m.date < ?
       AND COALESCE(f.special_use, '') NOT IN ('trash', 'spam')`,
    userId, cutoff,
  );
  for (const r of rows) {
    const tf = get<{ path: string }>("SELECT path FROM folders WHERE account_id = ? AND special_use = 'trash' LIMIT 1", r.account_id);
    if (tf) run('UPDATE OR IGNORE messages SET folder_path = ?, updated_at = ? WHERE id = ?', tf.path, nowIso(), r.id);
    else run('UPDATE messages SET is_archived = 1, updated_at = ? WHERE id = ?', nowIso(), r.id);
  }
  emitUser(userId, { type: 'refresh' });
  res.json({ ok: true, cleaned: rows.length });
});

// ---------------------------------------------------------------------------
// 3. Invoices & Receipts Vault (+ CSV Export)
// ---------------------------------------------------------------------------

function extractInvoiceMeta(subject: string, snippet: string) {
  const text = `${subject} ${snippet}`;
  const amtMatch = text.match(/(?:₹|Rs\.?\s?|INR\s?|USD\s?|\$|€|£)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)/i);
  const invMatch = text.match(/\b(?:INV(?:OICE)?|BILL|REC(?:EIPT)?|ORDER)[-#:\s]*([A-Z0-9-]{3,18})\b/i);
  const symbol = amtMatch ? (amtMatch[0].match(/₹|Rs|INR|\$|USD|€|£/i)?.[0] || '') : '';
  const currency = /₹|rs|inr/i.test(symbol) ? 'INR' : /\$|usd/i.test(symbol) ? 'USD' : /€/.test(symbol) ? 'EUR' : /£/.test(symbol) ? 'GBP' : '';
  const amount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : null;
  return {
    amount: amount && isFinite(amount) ? amount : null,
    currency,
    invoiceNo: invMatch ? invMatch[1] : null,
  };
}

function queryInvoices(userId: number) {
  const rows = all<any>(
    `SELECT m.id, m.account_id AS accountId, m.thread_id AS threadId, m.subject, m.from_name AS fromName,
            m.from_email AS fromEmail, m.date, m.snippet, m.has_attachments AS hasAttachments,
            a.email AS accountEmail, a.color AS accountColor
     FROM messages m
     JOIN accounts a ON a.id = m.account_id
     LEFT JOIN folders f ON f.account_id = m.account_id AND f.path = m.folder_path
     WHERE a.user_id = ? AND COALESCE(f.special_use, '') NOT IN ('trash', 'spam', 'drafts')
       AND (m.category = 'finance'
            OR lower(m.subject) LIKE '%invoice%' OR lower(m.subject) LIKE '%receipt%'
            OR lower(m.subject) LIKE '%payment%' OR lower(m.subject) LIKE '%billing%'
            OR lower(m.subject) LIKE '%statement%' OR lower(m.subject) LIKE '%order #%')
     ORDER BY m.date DESC LIMIT 150`,
    userId,
  );
  return rows.map((r) => ({ ...r, ...extractInvoiceMeta(r.subject || '', r.snippet || '') }));
}

power.get('/invoices', (req, res) => {
  const invoices = queryInvoices(req.user!.id);
  const totals: Record<string, number> = {};
  for (const inv of invoices) {
    if (inv.amount && inv.currency) {
      totals[inv.currency] = Math.round(((totals[inv.currency] || 0) + inv.amount) * 100) / 100;
    }
  }
  res.json({ invoices, totals });
});

power.get('/invoices/csv', (req, res) => {
  const invoices = queryInvoices(req.user!.id);
  const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [
    ['Date', 'Sender', 'Email', 'Subject', 'Invoice #', 'Currency', 'Amount', 'Mailbox'].join(','),
    ...invoices.map((i) => [i.date.slice(0, 10), i.fromName, i.fromEmail, i.subject, i.invoiceNo || '', i.currency, i.amount ?? '', i.accountEmail].map(esc).join(',')),
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="apnagmail-invoices.csv"');
  res.send(lines.join('\r\n'));
});

// ---------------------------------------------------------------------------
// 4. Auto-Rules (Simple 1-Tap Gmail-style Filters)
// ---------------------------------------------------------------------------

power.get('/rules', (req, res) => {
  const rules = all<any>(
    'SELECT id, match_type AS matchType, match_value AS matchValue, action_type AS actionType, action_value AS actionValue, created_at AS createdAt FROM auto_rules WHERE user_id = ? ORDER BY id DESC',
    req.user!.id,
  );
  res.json({ rules });
});

power.post('/rules', (req, res) => {
  const b = req.body || {};
  const matchType = ['from', 'domain', 'subject'].includes(b.matchType) ? b.matchType : 'from';
  const matchValue = str(b.matchValue, 200).trim().toLowerCase();
  const actionType = ['archive', 'important', 'star', 'read', 'label', 'trash', 'task'].includes(b.actionType) ? b.actionType : 'archive';
  const actionValue = str(b.actionValue, 100).trim();
  if (!matchValue) throw new HttpError(400, 'Match value is required.');
  const now = nowIso();
  const r = run(
    'INSERT INTO auto_rules (user_id, match_type, match_value, action_type, action_value, created_at) VALUES (?,?,?,?,?,?)',
    req.user!.id, matchType, matchValue, actionType, actionValue, now,
  );
  res.json({ rule: { id: r.lastInsertRowid, matchType, matchValue, actionType, actionValue, createdAt: now } });
});

power.delete('/rules/:id', (req, res) => {
  run('DELETE FROM auto_rules WHERE id = ? AND user_id = ?', Number(req.params.id), req.user!.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 5. Private Notes & Status Tags (Internal — Never Sent Externally)
// ---------------------------------------------------------------------------

power.get('/mail/note/:threadId', (req, res) => {
  const threadId = str(req.params.threadId, 400);
  const row = get<any>(
    'SELECT thread_id AS threadId, status, note, updated_at AS updatedAt FROM email_notes WHERE user_id = ? AND thread_id = ?',
    req.user!.id, threadId,
  );
  res.json({ note: row || { threadId, status: 'none', note: '', updatedAt: null } });
});

power.put('/mail/note/:threadId', (req, res) => {
  const threadId = str(req.params.threadId, 400);
  if (!threadId) throw new HttpError(400, 'Missing threadId.');
  const status = ['none', 'needs_reply', 'waiting', 'done'].includes(req.body?.status) ? req.body.status : 'none';
  const note = str(req.body?.note, 2000).trim();
  const now = nowIso();
  run(
    `INSERT INTO email_notes (user_id, thread_id, status, note, updated_at) VALUES (?,?,?,?,?)
     ON CONFLICT(user_id, thread_id) DO UPDATE SET status = excluded.status, note = excluded.note, updated_at = excluded.updated_at`,
    req.user!.id, threadId, status, note, now,
  );
  res.json({ note: { threadId, status, note, updatedAt: now } });
});

// ---------------------------------------------------------------------------
// 6. Full Thread Catch-Up Summary
// ---------------------------------------------------------------------------

power.post('/mail/thread-summary', asyncRoute(async (req, res) => {
  const userId = req.user!.id;
  const threadId = str(req.body?.threadId, 400);
  if (!threadId) throw new HttpError(400, 'Missing threadId.');
  const rows = all<any>(
    `SELECT m.id, m.subject, m.from_name, m.from_email, m.date, m.body_text, m.body_html, m.snippet, m.otp_code, m.category
     FROM messages m JOIN accounts a ON a.id = m.account_id
     WHERE a.user_id = ? AND m.thread_id = ?
     ORDER BY m.date ASC LIMIT 25`,
    userId, threadId,
  );
  if (!rows.length) throw new HttpError(404, 'Conversation not found.');
  const participants = Array.from(new Set(rows.map((r) => r.from_name || r.from_email).filter(Boolean)));
  const combined = rows.map((r, i) => {
    const body = (r.body_text && r.body_text.trim()) || (r.body_html ? htmlToText(r.body_html) : r.snippet || '');
    return `Message ${i + 1} (${r.from_name || r.from_email}): ${body.slice(0, 800)}`;
  }).join('\n\n');
  const last = rows[rows.length - 1];
  const summary = await summarizeEmail({
    subject: last.subject || '',
    fromName: participants.join(', '),
    fromEmail: last.from_email || '',
    date: last.date || nowIso(),
    text: combined,
    category: last.category || 'primary',
  });
  res.json({ summary, messageCount: rows.length, participants });
}));

// ---------------------------------------------------------------------------
// 7. Quick Translate (Honest AI when configured, safe external fallback otherwise)
// ---------------------------------------------------------------------------

power.post('/mail/translate', asyncRoute(async (req, res) => {
  const messageId = Number(req.body?.messageId);
  const targetLang = str(req.body?.targetLang, 40).trim() || 'English';
  if (!messageId) throw new HttpError(400, 'Missing messageId.');
  const owned = get<{ id: number }>(
    'SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND a.user_id = ?',
    messageId, req.user!.id,
  );
  if (!owned) throw new HttpError(404, 'Message not found.');
  const msg = await ensureBodyLoaded(messageId);
  if (!msg) throw new HttpError(404, 'Message not found.');
  const text = ((msg.body_text && msg.body_text.trim()) || (msg.body_html ? htmlToText(msg.body_html) : msg.snippet || '')).slice(0, 4500);
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) {
    const langCode = /^hi/i.test(targetLang) ? 'hi' : /^es/i.test(targetLang) ? 'es' : /^fr/i.test(targetLang) ? 'fr' : 'en';
    res.json({
      translated: null,
      fallbackUrl: `https://translate.google.com/?sl=auto&tl=${langCode}&text=${encodeURIComponent(text.slice(0, 1800))}`,
      mode: 'external',
    });
    return;
  }
  const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';
  try {
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: `Translate the user's email accurately into ${targetLang}. Preserve formatting and tone. Output only the translation.` },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!r.ok) throw new Error('AI failed');
    const data: any = await r.json();
    res.json({ translated: data?.choices?.[0]?.message?.content || null, mode: 'ai' });
  } catch {
    res.json({
      translated: null,
      fallbackUrl: `https://translate.google.com/?sl=auto&tl=en&text=${encodeURIComponent(text.slice(0, 1800))}`,
      mode: 'external',
    });
  }
}));

// ---------------------------------------------------------------------------
// 8. Compose Tone & Grammar Polish (AI if configured, crisp local cleanup fallback)
// ---------------------------------------------------------------------------

function localPolish(text: string, tone: string): string {
  let s = String(text || '').replace(/\r\n?/g, '\n');
  s = s.replace(/[ \t]{2,}/g, ' ');
  s = s.replace(/\bi\b/g, 'I');
  s = s.replace(/\bpls\b/gi, 'please').replace(/\bthx\b|\bty\b/gi, 'thanks').replace(/\bu\b/gi, 'you').replace(/\bur\b/gi, 'your').replace(/\basap\b/gi, 'as soon as possible');
  s = s.replace(/(^|[.!?]\s+|\n)([a-z])/g, (_m, p, c) => `${p}${c.toUpperCase()}`);
  s = s.trim();
  if (s && !/[.!?]$/.test(s)) s += '.';
  if (tone === 'formal' && !/^(dear|hi|hello|greetings)/i.test(s)) s = `Hello,\n\n${s}\n\nBest regards,`;
  else if (tone === 'friendly' && !/^(hi|hello|hey)/i.test(s)) s = `Hi!\n\n${s}\n\nThanks!`;
  else if (tone === 'concise') s = s.replace(/\b(?:just wanted to|i am writing to|please let me know if you have any questions)\b[.,]?\s*/gi, '').replace(/\s{2,}/g, ' ').trim();
  return s;
}

power.post('/compose/polish', asyncRoute(async (req, res) => {
  const text = str(req.body?.text, 8000).trim();
  const tone = ['formal', 'concise', 'friendly'].includes(req.body?.tone) ? req.body.tone : 'formal';
  if (!text) throw new HttpError(400, 'Write a message first.');
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) {
    res.json({ polished: localPolish(text, tone), source: 'local' });
    return;
  }
  const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';
  try {
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        messages: [
          { role: 'system', content: `Rewrite the email draft in a clear, ${tone} business tone with fixed grammar. Preserve all facts, names, dates, and numbers. Output only the rewritten email text.` },
          { role: 'user', content: text },
        ],
      }),
    });
    if (!r.ok) throw new Error('AI failed');
    const data: any = await r.json();
    const out = data?.choices?.[0]?.message?.content?.trim();
    res.json({ polished: out || localPolish(text, tone), source: out ? 'ai' : 'local' });
  } catch {
    res.json({ polished: localPolish(text, tone), source: 'local' });
  }
}));
