export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function getCsrf(): string {
  const m = document.cookie.match(/(?:^|;\s*)apna_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

function headersFor(body: any): Record<string, string> {
  const h: Record<string, string> = { 'x-apna-csrf': getCsrf() };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return h;
}

export async function api<T = any>(path: string, opts: { method?: string; body?: any } = {}): Promise<T> {
  const method = opts.method || (opts.body !== undefined ? 'POST' : 'GET');
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' ? {} : headersFor(opts.body),
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError('You appear to be offline. Check your connection and try again.', 0);
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status);
  return data as T;
}

/** POSTs to the account connect endpoint and reads its SSE progress stream. */
export async function connectAccountStream(body: any, onEvent: (ev: { step: string; message?: string; account?: any }) => void): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/accounts/connect', { method: 'POST', credentials: 'same-origin', headers: headersFor(body), body: JSON.stringify(body) });
  } catch {
    throw new ApiError('You appear to be offline. Check your connection and try again.', 0);
  }
  if (!res.ok) {
    let msg = `Connection failed (${res.status})`;
    try { const d = await res.json(); if (d?.error) msg = d.error; } catch { /* ignore */ }
    throw new ApiError(msg, res.status);
  }
  if (!res.body) throw new ApiError('Streaming is not supported by this browser.', 500);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* ignore malformed frame */ }
      }
    }
  }
}

export function errorMessage(err: any): string {
  if (err instanceof ApiError) return err.message;
  if (err?.name === 'AbortError') return 'The request timed out.';
  return err?.message ? String(err.message) : 'Something went wrong.';
}
