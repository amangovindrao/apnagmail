import * as chrono from 'chrono-node';
import { wallTimeToUtc, ymd, safeTimeZone } from '../tz.ts';

export interface ExtractedMeeting {
  title: string;
  startsAt: string | null;
  timeKnown: boolean;
  timezone: string;
  location: string;
  link: string;
  participants: string[];
  purpose: string;
  source: 'rule' | 'ai';
}

export interface ExtractedTask {
  title: string;
  description: string;
  deadline: string | null;
  priority: 'high' | 'normal' | 'low';
  source: 'rule' | 'ai';
}

export interface InsightInput {
  subject: string;
  text: string;
  fromEmail: string;
  fromName?: string;
  to: { name: string; email: string }[];
  cc: { name: string; email: string }[];
  date: Date;
  timezone: string;
  accountEmail: string;
}

const TZ_MAP: Record<string, string> = {
  UTC: 'UTC', GMT: 'Europe/London', IST: 'Asia/Kolkata', EST: 'America/New_York', EDT: 'America/New_York',
  CST: 'America/Chicago', CDT: 'America/Chicago', MST: 'America/Denver', MDT: 'America/Denver',
  PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles', CET: 'Europe/Berlin', CEST: 'Europe/Berlin',
  BST: 'Europe/London', GST: 'Asia/Dubai', SGT: 'Asia/Singapore', AEST: 'Australia/Sydney',
  AEDT: 'Australia/Sydney', JST: 'Asia/Tokyo', KST: 'Asia/Seoul', PKT: 'Asia/Karachi',
};
const TZ_NAMES: [RegExp, string][] = [
  [/india\s+standard\s+time/i, 'Asia/Kolkata'], [/\bpacific\s+(?:standard|daylight)?\s*time\b/i, 'America/Los_Angeles'],
  [/\beastern\s+(?:standard|daylight)?\s*time\b/i, 'America/New_York'], [/\bcentral\s+(?:standard|daylight)?\s*time\b/i, 'America/Chicago'],
  [/\bmountain\s+(?:standard|daylight)?\s*time\b/i, 'America/Denver'], [/\bcentral\s+european\s+(?:standard|summer)?\s*time\b/i, 'Europe/Berlin'],
  [/\bgulf\s+standard\s+time\b/i, 'Asia/Dubai'], [/\bgreenwich\s+mean\s+time\b/i, 'Europe/London'], [/\bsingapore\s+time\b/i, 'Asia/Singapore'],
  [/\bjapan\s+standard\s+time\b/i, 'Asia/Tokyo'], [/\baustralian\s+eastern\s+(?:standard|daylight)?\s*time\b/i, 'Australia/Sydney'],
];

export function detectTimezoneInText(text: string): string | null {
  for (const [re, tz] of TZ_NAMES) if (re.test(text)) return tz;
  const m = text.match(/\b(UTC|GMT|IST|EST|EDT|CST|CDT|MST|MDT|PST|PDT|CET|CEST|BST|GST|SGT|AEST|AEDT|JST|KST|PKT)\b/);
  if (m && TZ_MAP[m[1]]) return TZ_MAP[m[1]];
  return null;
}

export function stripQuoted(text: string): string {
  if (!text) return '';
  let out = text;
  const markers = [
    /\n\s*On .{4,200} wrote:\s*\n/i,
    /\n\s*-{2,}\s*Original Message\s*-{2,}/i,
    /\n\s*From:\s*.+\n\s*(?:Sent|Date):\s*.+\n/i,
    /\n\s*_{5,}\s*\n/,
  ];
  for (const re of markers) {
    const m = out.match(re);
    if (m && m.index !== undefined && m.index > 20) out = out.slice(0, m.index);
  }
  out = out.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  return out.slice(0, 8000);
}

function splitSentences(text: string): string[] {
  const cleaned = text
    .replace(/\r/g, '')
    .replace(/[•●▪◦]\s*/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
  const parts: string[] = [];
  for (const line of cleaned.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const segs = l.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/);
    for (const s of segs) {
      const t = s.trim();
      if (t.length >= 8 && t.length <= 700) parts.push(t);
    }
  }
  return parts;
}

function cleanSubject(subject: string): string {
  return (subject || '').replace(/^((re|fwd?|fw)\s*:\s*)+/i, '').trim();
}

function capFirst(s: string): string {
  const t = s.trim();
  if (!t) return t;
  return t[0].toUpperCase() + t.slice(1);
}

function tidyTitle(s: string, max = 90): string {
  let t = s.replace(/\s+/g, ' ').replace(/^[\s\-–—:,;]+|[\s\-–—:,;.]+$/g, '').trim();
  if (t.length > max) t = `${t.slice(0, max - 1).trimEnd()}…`;
  return t;
}

function participantsFrom(input: InsightInput): string[] {
  const set = new Set<string>();
  const own = (input.accountEmail || '').toLowerCase();
  const add = (e: { email: string } | string) => {
    const email = (typeof e === 'string' ? e : e.email || '').toLowerCase().trim();
    if (email && email !== own && /@/.test(email)) set.add(email);
  };
  add({ email: input.fromEmail });
  input.to.forEach(add);
  input.cc.forEach(add);
  return Array.from(set).slice(0, 15);
}

const MEETING_CUE = /\b(meeting|meet|call|zoom|google\s*meet|teams|webinar|appointment|interview|demo|presentation|catch[\s-]?up|conference|discussion|discuss|sync[\s-]?up|schedule)\b/i;
const LOCATION_CUE = /\b(conference\s+room|meeting\s+room|board\s+room|office|venue|location|address|hall|floor|cabin|cafe|restaurant|hotel|campus|building)\b/i;

const LINK_RE = /https?:\/\/[^\s<>"')\]]+/gi;

function findMeetingLink(text: string): string {
  const urls = text.match(LINK_RE) || [];
  const preferred = urls.find((u) => /(meet\.google|zoom\.(us|com)|teams\.(microsoft|live)|whereby|webex|jitsi|skype|calendly|cal\.com)/i.test(u));
  return (preferred || '').replace(/[.,;:]+$/, '');
}

function findLocation(sentence: string): string {
  const labelled = sentence.match(/\b(?:venue|location|address|place)\s*[:\-]\s*([^.;\n]{3,80})/i);
  if (labelled) return labelled[1].trim();
  const m = sentence.match(
    /\b(?:at|in)\s+(?:the\s+)?((?:[A-Z][\w'&.-]*\s+){0,4}(?:conference\s+room|meeting\s+room|board\s+room|room|hall|office|building|floor|cafe|restaurant|hotel|centre|center|lab|block|tower|campus)(?:\s+[A-Z0-9][\w'&.-]*){0,2})\b/,
  );
  if (m) return m[1].trim();
  const office = sentence.match(/\b(at|in)\s+(?:the\s+)?(office|our office|my office|your office)\b/i);
  if (office) return capFirst(office[2].toLowerCase());
  return '';
}

function extractPurpose(sentence: string, withoutDate: string): string {
  const m = withoutDate.match(/\b(?:to|about|regarding|for)\s+(?:discuss(?:ing)?|talk(?:ing)?\s+about|review(?:ing)?|plan(?:ning)?|finali[sz]e|go\s+over|catch\s+up\s+on|align\s+on|share|understand|explore|decide(?:\s+on)?)?\s*([^.!?;]{3,100})/i);
  if (!m) return '';
  const raw = m[1].trim().replace(/\s+(?:on|at|by|in)\s+.*$/i, '').trim();
  return raw.length >= 3 ? capFirst(raw) : '';
}

interface ParsedWhen {
  dateCertain: boolean;
  timeCertain: boolean;
  year: number; month: number; day: number; hour: number; minute: number;
  text: string;
}

function parseWhen(sentence: string, refDate: Date): ParsedWhen | null {
  let results: chrono.ParsedResult[];
  try {
    results = chrono.parse(sentence, refDate, { forwardDate: true });
  } catch {
    return null;
  }
  // Prefer the first result that pins a calendar date.
  const pick = results.find((r) => r.start.isCertain('day') || r.start.isCertain('weekday') || r.start.isCertain('month')) || results[0];
  if (!pick) return null;
  const dateCertain = pick.start.isCertain('day') || pick.start.isCertain('weekday') || pick.start.isCertain('month');
  if (!dateCertain) return null;
  const timeCertain = pick.start.isCertain('hour');
  return {
    dateCertain,
    timeCertain,
    year: pick.start.get('year') ?? refDate.getUTCFullYear(),
    month: pick.start.get('month') ?? 1,
    day: pick.start.get('day') ?? 1,
    hour: timeCertain ? (pick.start.get('hour') ?? 0) : 0,
    minute: timeCertain ? (pick.start.get('minute') ?? 0) : 0,
    text: pick.text,
  };
}

export function extractRuleBased(input: InsightInput): { meetings: ExtractedMeeting[]; tasks: ExtractedTask[] } {
  const tz = safeTimeZone(input.timezone, 'UTC');
  const subject = cleanSubject(input.subject);
  const body = stripQuoted(input.text || '');
  const sentences = splitSentences(body);
  const wholeText = `${input.subject}\n${body}`;
  const meetingTz = detectTimezoneInText(wholeText) || tz;
  const meetingLink = findMeetingLink(body);
  const participants = participantsFrom(input);

  const meetings: ExtractedMeeting[] = [];
  const tasks: ExtractedTask[] = [];
  const meetingKeys = new Set<string>();
  const taskKeys = new Set<string>();

  for (const sentence of sentences) {
    if (meetings.length >= 2 && tasks.length >= 3) break;
    const isMeetingCue = MEETING_CUE.test(sentence);
    const when = parseWhen(sentence, input.date);

    if (isMeetingCue && when && meetings.length < 2) {
      // A meeting needs a calendar date. A time is optional; we never invent one.
      const startsAt = wallTimeToUtc(when.year, when.month, when.day, when.hour, when.minute, meetingTz).toISOString();
      const withoutDate = sentence.replace(when.text, ' ').replace(/\s+/g, ' ').trim();
      const purpose = extractPurpose(sentence, withoutDate);
      let title = purpose || subject || tidyTitle(sentence, 80);
      // If the derived purpose is too generic, combine with the subject.
      if (purpose && subject && /^(discuss|talk|meeting|call|sync|catch up)$/i.test(purpose)) title = `${purpose}: ${subject}`;
      title = tidyTitle(capFirst(title), 90);
      const key = `${title.toLowerCase()}|${startsAt}`;
      if (!meetingKeys.has(key) && title.length >= 2) {
        meetingKeys.add(key);
        const sentenceLink = findMeetingLink(sentence) || (LOCATION_CUE.test(sentence) || /zoom|meet|teams|call/i.test(sentence) ? '' : '');
        meetings.push({
          title,
          startsAt,
          timeKnown: when.timeCertain,
          timezone: meetingTz,
          location: findLocation(sentence),
          link: sentenceLink || meetingLink || '',
          participants,
          purpose: purpose || tidyTitle(sentence, 200),
          source: 'rule',
        });
      }
      continue; // The same sentence is not treated as a task too.
    }

    if (tasks.length < 3) {
      const requestCue = /\b(please|kindly|pls|can you|could you|would you|will you|need (?:you )?to|needs? to be|have to|has to|must|don'?t forget to|remember to|make sure (?:to|you)|request(?:ing)? you to|i request you to|you are requested to|required to|action required|action item|follow[\s-]?up)\b/i.test(sentence);
      const actionWithDeadline = /\b(send|submit|share|review|approve|complete|finish|prepare|update|confirm|reply|sign|pay|upload|provide|check|fix|call|schedule|book|finali[sz]e|deliver|return|post|arrange|create|verify)\b/i.test(sentence) &&
        /\b(by|before|until|till|due|no later than|asap|as soon as possible|today|tomorrow|tonight|this week|next week|eod|cob|end of day|end of the day|immediately)\b/i.test(sentence);
      if (!(requestCue || actionWithDeadline)) continue;
      if (/^(thank|thanks|regards|warm regards|best regards)/i.test(sentence)) continue;

      let title = sentence
        .replace(/^(hi|hello|hey|dear)\b[^,]{0,40},\s*/i, '')
        .replace(/^(good (?:morning|afternoon|evening))[^.!,]{0,30}[,.!]\s*/i, '');
      let prev = '';
      while (prev !== title) {
        prev = title;
        title = title.replace(/^(please|kindly|pls|can you(?:\s+please)?|could you(?:\s+please)?|would you(?:\s+please)?|will you(?:\s+please)?|i need you to|i want you to|we need you to|you need to|you must|you have to|you should|make sure (?:to|you)|don'?t forget to|remember to|requesting you to|i request you to|it is requested that you|it is requested to|kindly)\s+/i, '');
      }
      title = title.replace(when ? when.text : /\u0000/, ' ').replace(/\s{2,}/g, ' ');
      title = tidyTitle(capFirst(title.replace(/^(to\s+)?(send|submit|share|review|approve|complete|finish|prepare|update|confirm|reply|sign|pay|upload|provide|check|fix|call|schedule|book|finali[sz]e|deliver|return)\b/i, (m) => m)), 110);
      title = title.replace(/\s+(?:by|before|on)\s*$/i, '').trim();
      if (title.length < 4) title = subject || tidyTitle(sentence, 100);
      let deadline: string | null = null;
      if (when) deadline = ymd(when.year, when.month, when.day);
      const urgencyRe = /\b(urgent(?:ly)?|asap|as soon as possible|immediately|right away|critical|high priority|at the earliest|important|today|eod|cob|end of day)\b/i;
      const priority: ExtractedTask['priority'] = urgencyRe.test(sentence) || /\b(urgent(?:ly)?|asap|critical|high priority)\b/i.test(wholeText) ? 'high' : 'normal';
      const key = `${title.toLowerCase()}|${deadline || ''}`;
      if (!taskKeys.has(key) && title.length >= 3) {
        taskKeys.add(key);
        tasks.push({
          title,
          description: `${tidyTitle(sentence, 400)}${subject ? ` (Email: ${subject})` : ''}`,
          deadline,
          priority,
          source: 'rule',
        });
      }
    }
  }

  return { meetings, tasks };
}

export function isAutomatedSender(email: string): boolean {
  return /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce|bounces|notifications?@|alerts?@|news(?:letter)?@|marketing@|promo(?:tions)?@|support@(?:facebook|instagram|linkedin|twitter|x|google|youtube|tiktok))/i.test(email || '');
}

function norm(s: string): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function mergeInsights(
  a: { meetings: ExtractedMeeting[]; tasks: ExtractedTask[] },
  b: { meetings: ExtractedMeeting[]; tasks: ExtractedTask[] },
): { meetings: ExtractedMeeting[]; tasks: ExtractedTask[] } {
  const meetings = [...a.meetings];
  for (const m of b.meetings) {
    const dup = meetings.some((x) => norm(x.title) === norm(m.title) || (x.startsAt && m.startsAt && x.startsAt.slice(0, 10) === m.startsAt.slice(0, 10) && norm(x.title).slice(0, 18) === norm(m.title).slice(0, 18)));
    if (!dup) meetings.push(m);
  }
  const tasks = [...a.tasks];
  for (const t of b.tasks) {
    const dup = tasks.some((x) => norm(x.title) === norm(t.title) || (x.deadline && x.deadline === t.deadline && norm(x.title).slice(0, 20) === norm(t.title).slice(0, 20)));
    if (!dup) tasks.push(t);
  }
  return { meetings: meetings.slice(0, 3), tasks: tasks.slice(0, 4) };
}
