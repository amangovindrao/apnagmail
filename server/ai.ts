import { wallTimeToUtc, safeTimeZone } from './tz.ts';
import type { ExtractedMeeting, ExtractedTask, InsightInput } from './extract/insights.ts';
import { isAutomatedSender } from './extract/insights.ts';

export function aiConfigured(): boolean {
  return !!process.env.AI_API_KEY;
}

/**
 * Optional AI extraction using any OpenAI-compatible chat completions endpoint.
 * Returns null when not configured or on any error, so the rule-based result stays in use.
 */
export async function aiExtract(input: InsightInput): Promise<{ meetings: ExtractedMeeting[]; tasks: ExtractedTask[] } | null> {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) return null;
  const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';
  const tz = safeTimeZone(input.timezone, 'UTC');
  const body = (input.text || '').slice(0, 5000);
  const prompt = `You extract meeting suggestions and task suggestions from one business email.
Return strict JSON: {"meetings":[{"title","date":"YYYY-MM-DD"|null,"time":"HH:MM"|null,"timezone":IANA|null,"location","link","purpose","participants":[emails]}],"tasks":[{"title","deadline":"YYYY-MM-DD"|null,"priority":"high"|"normal"|"low","description"}]}
Rules:
- Only include a meeting if the email text gives a calendar date for it. Never invent dates or times. If the time is missing, set time to null.
- Resolve relative dates (tomorrow, next Monday) against the email date ${input.date.toISOString()} in timezone ${tz}.
- Only include tasks the sender explicitly asks the recipient to do. deadline is null if no date is stated.
- Keep titles short and imperative. Return empty arrays if nothing is found.

Email date: ${input.date.toISOString()}
From: ${input.fromName || ''} <${input.fromEmail}>
To: ${input.to.map((t) => t.email).join(', ')}
Subject: ${input.subject}
Body:
${body}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You are a precise email analysis engine. Output JSON only.' },
          { role: 'user', content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return null;
    const jsonText = content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(jsonText);
    const meetings: ExtractedMeeting[] = [];
    for (const m of Array.isArray(parsed.meetings) ? parsed.meetings.slice(0, 3) : []) {
      const date = typeof m?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(m.date) ? m.date : null;
      if (!date) continue; // never invent a date
      const timeOk = typeof m?.time === 'string' && /^\d{2}:\d{2}/.test(m.time);
      const [y, mo, d] = date.split('-').map(Number);
      const [hh, mm] = timeOk ? m.time.split(':').map(Number) : [0, 0];
      const timezone = safeTimeZone(typeof m?.timezone === 'string' ? m.timezone : tz, tz);
      meetings.push({
        title: String(m?.title || input.subject || 'Meeting').slice(0, 120),
        startsAt: wallTimeToUtc(y, mo, d, hh || 0, mm || 0, timezone).toISOString(),
        timeKnown: timeOk,
        timezone,
        location: String(m?.location || '').slice(0, 200),
        link: typeof m?.link === 'string' && /^https?:\/\//.test(m.link) ? m.link.slice(0, 500) : '',
        participants: Array.isArray(m?.participants) ? m.participants.filter((p: any) => typeof p === 'string' && /@/.test(p)).slice(0, 15) : [],
        purpose: String(m?.purpose || '').slice(0, 300),
        source: 'ai',
      });
    }
    const tasks: ExtractedTask[] = [];
    for (const t of Array.isArray(parsed.tasks) ? parsed.tasks.slice(0, 4) : []) {
      if (!t?.title) continue;
      const deadline = typeof t.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.deadline) ? t.deadline : null;
      tasks.push({
        title: String(t.title).slice(0, 140),
        description: String(t.description || '').slice(0, 500),
        deadline,
        priority: t.priority === 'high' || t.priority === 'low' ? t.priority : 'normal',
        source: 'ai',
      });
    }
    return { meetings, tasks };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function shouldAnalyzeAutomated(fromEmail: string): boolean {
  return !isAutomatedSender(fromEmail);
}

export interface EmailSummary {
  tldr: string;
  bullets: string[];
  tone: 'action' | 'meeting' | 'otp' | 'finance' | 'update' | 'promo' | 'info';
  readingTime: string;
  source: 'ai' | 'local';
  generatedAt: string;
}

export interface SummarizeInput {
  subject: string;
  fromName: string;
  fromEmail: string;
  date: string;
  text: string;
  otpCode?: string | null;
  category?: string;
}

function cleanEmailForSummary(raw: string): string {
  let s = String(raw || '').replace(/\r\n?/g, '\n');
  // Strip quoted reply blocks ("On Mon, ... wrote:" or lines starting with ">")
  const cutReply = s.search(/\n\s*(?:On\s.{5,120}\swrote:|From:\s.+?\nSent:|-----Original Message-----|___{6,})/i);
  if (cutReply > 80) s = s.slice(0, cutReply);
  // Strip common sign-off blocks when there's plenty of text before them
  const lines = s.split('\n').map((l) => l.trim()).filter((l) => !l.startsWith('>'));
  const kept: string[] = [];
  for (const line of lines) {
    if (/^(?:https?:\/\/\S+|\[https?:\/\/[^\]]*\]|unsubscribe.*|view in browser.*|this email was sent to.*|you(?:'re| are) receiving this email.*|manage (?:your )?(?:email )?preferences.*|privacy policy.*|terms of service.*)$/i.test(line)) {
      continue;
    }
    // Stop at signature delimiters after we already have useful body text
    if (kept.join(' ').length > 120 && /^(--+|best regards,?|warm regards,?|kind regards,?|regards,?|thanks(?: & regards| and regards)?,?|sincerely,?|cheers,?|sent from my (?:iphone|android|ipad|mobile).*)$/i.test(line)) {
      break;
    }
    // Clean inline bracketed URLs and bare URLs
    const cleaned = line
      .replace(/(?:\b(?:image|logo|icon|banner|avatar)\s*)?\[https?:\/\/[^\]]*\]/gi, ' ')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (cleaned.length >= 3) kept.push(cleaned);
  }
  return kept.join('\n');
}

function splitSentences(text: string): string[] {
  const flat = text.replace(/\n+/g, '. ').replace(/\s{2,}/g, ' ').replace(/\.{2,}/g, '.');
  return flat
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/^[•\-*·▪►]+\s*/, '').replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 18 && s.length <= 260);
}

function detectTone(input: SummarizeInput, clean: string): EmailSummary['tone'] {
  const blob = `${input.subject}\n${clean}`.toLowerCase();
  if (input.otpCode || /\b(verification code|one[- ]time password|otp|2fa|security code|login code)\b/.test(blob)) return 'otp';
  if (/\b(invoice|receipt|payment|charged|refund|statement|amount due|paid|rs\.?|inr|\$|usd|billing|subscription|order #)\b/.test(blob)) return 'finance';
  if (/\b(meeting|call|zoom|google meet|teams|schedule|invite|calendar|reschedule|catch up|sync at)\b/.test(blob)) return 'meeting';
  if (/\b(action required|please (?:send|submit|review|share|approve|confirm|reply|complete|sign|update)|deadline|asap|urgent|due by|by tomorrow)\b/.test(blob)) return 'action';
  if (input.category === 'promotions' || /\b(% off|discount|sale|offer|limited time|promo|deal|save now)\b/.test(blob)) return 'promo';
  if (input.category === 'updates' || /\b(newsletter|digest|notification|new login|alert|applied to|candidate|status update)\b/.test(blob)) return 'update';
  return 'info';
}

function localSummarize(input: SummarizeInput): EmailSummary {
  const clean = cleanEmailForSummary(input.text);
  const words = clean.split(/\s+/).filter(Boolean).length;
  const readingTime = words <= 180 ? '< 1 min read' : `${Math.max(1, Math.round(words / 220))} min read`;
  const tone = detectTone(input, clean);
  const sentences = splitSentences(clean);
  const subject = (input.subject || '(no subject)').trim();

  // Score sentences by information density (action words, dates, numbers, amounts, names)
  const rawLines = clean.split('\n').map((l) => l.trim()).filter((l) => l.length >= 16 && l.length <= 220);
  const explicitBullets = rawLines.filter((l) => /^[•\-*·▪►]\s+|\d+[.)]\s+/.test(l)).map((l) => l.replace(/^(?:[•\-*·▪►]\s+|\d+[.)]\s+)/, '').trim());

  const seen = new Set<string>();
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 48);

  const scoreSentence = (s: string, idx: number): number => {
    let sc = 0;
    const lower = s.toLowerCase();
    if (idx === 0) sc += 2.2;
    if (idx === 1) sc += 1.0;
    if (/\b(please|action required|need|required|deadline|due|submit|review|approve|confirm|send|share|attach|schedule|meeting|call|interview|urgent|asap)\b/.test(lower)) sc += 3.5;
    if (/\b(\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}:\d{2}|\d{1,2}\s?(?:am|pm))\b/i.test(lower)) sc += 3.0;
    if (/(?:₹|rs\.?|inr|\$|€|£|usd)\s?\d|\b\d{1,3}(?:,\d{3})*(?:\.\d{2})?\b|\border\s*#?\w+|\binvoice\s*#?\w+/i.test(s)) sc += 2.8;
    if (/\b(otp|code|verify|login|password|device|security|applied|candidate|application|approved|rejected|hidden|listing)\b/.test(lower)) sc += 2.5;
    if (lower.startsWith('hi ') || lower.startsWith('hello ') || lower.startsWith('dear ')) sc -= 1.2;
    if (/\b(thank you for|thanks for|hope you are|feel free to|let me know if you have any questions)\b/.test(lower)) sc -= 1.5;
    return sc;
  };

  const candidates = (explicitBullets.length >= 2 ? explicitBullets : sentences)
    .map((text, idx) => ({ text, score: scoreSentence(text, idx), idx }))
    .sort((a, b) => b.score - a.score);

  const bullets: string[] = [];
  if (input.otpCode) {
    bullets.push(`Verification code detected: ${input.otpCode} — keep it private and do not share it.`);
    seen.add(norm(`otp ${input.otpCode}`));
  }

  for (const c of candidates) {
    if (bullets.length >= 4) break;
    const cleaned = c.text.replace(/^(?:hi|hello|dear)\s+[^,!.]{1,35}[,!.]\s*/i, '').trim();
    if (cleaned.length < 16) continue;
    const k = norm(cleaned);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    bullets.push(cleaned.length > 170 ? `${cleaned.slice(0, 167).trimEnd()}…` : cleaned);
  }

  // Build crisp 1-2 sentence TL;DR
  let tldr = '';
  const senderLabel = input.fromName || input.fromEmail.split('@')[0] || 'Sender';
  if (input.otpCode) {
    tldr = `${senderLabel} sent a verification code (${input.otpCode}) related to "${subject}".`;
  } else if (sentences.length > 0) {
    const first = sentences[0].replace(/^(?:hi|hello|dear)\s+[^,!.]{1,35}[,!.]\s*/i, '').trim();
    tldr = first.length >= 22 ? first : `${senderLabel} wrote regarding "${subject}".`;
    if (tldr.length > 210) tldr = `${tldr.slice(0, 207).trimEnd()}…`;
  } else if (clean.trim()) {
    const snippet = clean.replace(/\n+/g, ' ').trim();
    tldr = snippet.length > 200 ? `${snippet.slice(0, 197).trimEnd()}…` : snippet;
  } else {
    tldr = `${senderLabel} sent an email with subject "${subject}".`;
  }

  if (bullets.length === 0) {
    bullets.push(`From ${senderLabel}: ${tldr}`);
  }

  return {
    tldr,
    bullets: bullets.slice(0, 5),
    tone,
    readingTime,
    source: 'local',
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Summarizes one email into a short TL;DR + concise bullet points.
 * Uses the configured OpenAI-compatible AI endpoint if AI_API_KEY is set,
 * otherwise falls back instantly to the local rule-based summarizer.
 */
export async function summarizeEmail(input: SummarizeInput): Promise<EmailSummary> {
  const local = localSummarize(input);
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey) return local;

  const baseUrl = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';
  const clean = cleanEmailForSummary(input.text).slice(0, 6000);
  if (clean.length < 20) return local;

  const prompt = `Summarize this email crisply and accurately. Never invent facts, dates, or numbers.
Return strict JSON: {"tldr":"1 short sentence summary","bullets":["short bullet 1","short bullet 2","..."],"tone":"action"|"meeting"|"otp"|"finance"|"update"|"promo"|"info"}
Keep bullets to 2-5 concise points (max 18 words each). Highlight key dates, amounts, deadlines, or requested actions.

From: ${input.fromName || ''} <${input.fromEmail}>
Date: ${input.date}
Subject: ${input.subject}
Body:
${clean}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'You are a concise executive email assistant. Output strict JSON only.' },
          { role: 'user', content: prompt },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return local;
    const data: any = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') return local;
    const parsed = JSON.parse(content.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim());
    const tldr = typeof parsed?.tldr === 'string' && parsed.tldr.trim() ? parsed.tldr.trim().slice(0, 300) : local.tldr;
    const bullets = Array.isArray(parsed?.bullets)
      ? parsed.bullets.map((b: any) => String(b || '').trim()).filter(Boolean).slice(0, 5).map((b: string) => b.slice(0, 220))
      : local.bullets;
    const validTones = new Set(['action', 'meeting', 'otp', 'finance', 'update', 'promo', 'info']);
    const tone = validTones.has(parsed?.tone) ? parsed.tone : local.tone;
    return {
      tldr,
      bullets: bullets.length ? bullets : local.bullets,
      tone,
      readingTime: local.readingTime,
      source: 'ai',
      generatedAt: new Date().toISOString(),
    };
  } catch {
    return local;
  } finally {
    clearTimeout(timer);
  }
}
