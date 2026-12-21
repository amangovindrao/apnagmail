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
