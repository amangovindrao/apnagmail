import type { MeetingItem } from '../types';

function escapeIcs(text: string): string {
  return (text || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

function toIcsUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
}

function toIcsDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
}

/** Generates and downloads a standards-compliant RFC 5545 .ics calendar invite file. */
export function downloadMeetingIcs(m: MeetingItem): boolean {
  if (!m.startsAt) return false;
  const start = new Date(m.startsAt);
  if (isNaN(start.getTime())) return false;
  const uid = `apna-meeting-${m.id}@apnagmail.local`;
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Apna Gmail//Meetings//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${toIcsUtc(new Date())}`,
  ];
  if (m.timeKnown) {
    const end = new Date(start.getTime() + 60 * 60_000);
    lines.push(`DTSTART:${toIcsUtc(start)}`);
    lines.push(`DTEND:${toIcsUtc(end)}`);
  } else {
    const nextDay = new Date(start.getTime() + 24 * 60 * 60_000);
    lines.push(`DTSTART;VALUE=DATE:${toIcsDate(start)}`);
    lines.push(`DTEND;VALUE=DATE:${toIcsDate(nextDay)}`);
  }
  lines.push(`SUMMARY:${escapeIcs(m.title)}`);
  const descParts: string[] = [];
  if (m.purpose) descParts.push(m.purpose);
  if (m.link) descParts.push(`Meeting link: ${m.link}`);
  if (m.email?.subject) descParts.push(`Email: ${m.email.subject}`);
  if (descParts.length) lines.push(`DESCRIPTION:${escapeIcs(descParts.join('\n'))}`);
  if (m.location) lines.push(`LOCATION:${escapeIcs(m.location)}`);
  else if (m.link) lines.push(`LOCATION:${escapeIcs(m.link)}`);
  if (m.link && /^https?:\/\//i.test(m.link)) lines.push(`URL:${m.link}`);
  for (const p of m.participants || []) {
    if (p && /@/.test(p)) lines.push(`ATTENDEE:mailto:${p}`);
  }
  lines.push('END:VEVENT', 'END:VCALENDAR');

  const blob = new Blob([`${lines.join('\r\n')}\r\n`], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const slug = m.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'meeting';
  a.href = url;
  a.download = `${slug}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
