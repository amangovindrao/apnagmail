const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function parseDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

/** Always shows both date and time cleanly: "Today · 1:09 AM", "Dec 21 · 9:42 PM", "Dec 20, 2025 · 4:15 PM". */
export function listDate(iso: string): string {
  const d = parseDate(iso);
  if (!d) return '';
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) {
    return `Today · ${time}`;
  }
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (d.toDateString() === yest.toDateString()) {
    return `Yesterday · ${time}`;
  }
  if (d.getFullYear() === now.getFullYear()) return `${MONTHS[d.getMonth()]} ${d.getDate()} · ${time}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} · ${time}`;
}

export function fullDateTime(iso: string | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return '';
  return d.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function shortDate(iso: string | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return '';
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

export function timeAgo(iso: string | null | undefined): string {
  const d = parseDate(iso);
  if (!d) return '';
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const min = Math.round(abs / 60000);
  if (min < 1) return diff >= 0 ? 'just now' : 'in a moment';
  if (min < 60) return diff >= 0 ? `${min} min ago` : `in ${min} min`;
  const hr = Math.round(min / 60);
  if (hr < 24) return diff >= 0 ? `${hr} h ago` : `in ${hr} h`;
  const days = Math.round(hr / 24);
  if (days < 30) return diff >= 0 ? `${days} d ago` : `in ${days} d`;
  return shortDate(iso);
}

export function formatSize(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function initials(name: string, email = ''): string {
  const base = (name || email || '?').replace(/[^\p{L}\p{N}\s._-]/gu, ' ').trim();
  if (!base) return '?';
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return base.slice(0, 2).toUpperCase();
}

export function senderName(fromName: string, fromEmail: string): string {
  return (fromName || '').trim() || (fromEmail || '').split('@')[0] || 'Unknown';
}

export function cleanSnippet(raw: string | null | undefined, max = 160): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/(?:\b(?:image|logo|icon|banner|avatar)\s*)?\[(?:https?:|mailto:|tel:)[^\]]*\]/gi, ' ')
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/gi, '$1')
    .replace(/\[(?:https?:\/\/)[^\]\s]*(?:…|\.\.\.)?\]?/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\[\s*\]/g, ' ')
    .replace(/[\u200b-\u200f\ufeff\u00a0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|:;,·]+/, '')
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trimEnd()}…` : cleaned;
}

export function formatRecipients(toJson: string | undefined): string {
  try {
    const arr = JSON.parse(toJson || '[]');
    if (!Array.isArray(arr) || !arr.length) return '';
    return arr.map((x: any) => (x?.name || x?.email || '').trim()).filter(Boolean).slice(0, 2).join(', ');
  } catch {
    return '';
  }
}

export function avatarColor(seed: string): string {
  const colors = ['#1f5eff', '#0e9f6e', '#7c3aed', '#db2777', '#d97706', '#0891b2', '#dc2626', '#4f46e5', '#059669'];
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return colors[h % colors.length];
}

export function isValidEmail(value: string): boolean {
  return /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/.test(value.trim());
}

export function formatAddress(a: { name?: string; email: string }): string {
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

export function escapeHtml(s: string): string {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export function quoteBody(msg: { from_name: string; from_email: string; date: string; body_html?: string | null; body_text?: string | null }): string {
  const content = msg.body_html
    ? msg.body_html
    : `<pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(msg.body_text || '')}</pre>`;
  const who = msg.from_name ? `${msg.from_name} &lt;${msg.from_email}&gt;` : msg.from_email;
  return `<br><div style="border-left:2px solid #c7d2e5;padding-left:12px;margin-left:2px;color:#5b6472">On ${escapeHtml(fullDateTime(msg.date))}, ${who} wrote:<br>${content}</div>`;
}

export function relativeDue(deadline: string | null): { text: string; tone: 'overdue' | 'today' | 'soon' | 'normal' | 'none' } {
  if (!deadline) return { text: 'No deadline', tone: 'none' };
  const dateStr = deadline.slice(0, 10);
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const d = new Date(`${dateStr}T00:00:00`);
  const t = new Date(`${todayStr}T00:00:00`);
  const diffDays = Math.round((d.getTime() - t.getTime()) / 86400_000);
  const label = d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  if (diffDays < 0) return { text: `${label} · overdue`, tone: 'overdue' };
  if (diffDays === 0) return { text: `${label} · today`, tone: 'today' };
  if (diffDays === 1) return { text: `${label} · tomorrow`, tone: 'soon' };
  if (diffDays <= 3) return { text: `${label} · in ${diffDays} days`, tone: 'soon' };
  return { text: label, tone: 'normal' };
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}
