import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../api';
import { Avatar, EmptyState, Icon, Spinner } from '../ui';
import { copyText, formatSize, fullDateTime, relativeDue, senderName, shortDate, timeAgo } from '../lib/format';
import { downloadMeetingIcs } from '../lib/ics';
import type { ContactItem, LocalDraft, MeetingItem, OtpItem, ScheduledItem, TaskItem } from '../types';

interface CommonProps {
  refreshTick: number;
  focusId?: number | null;
  onOpenEmail: (messageId: number) => void;
  onChanged: () => void;
  toast: (msg: string) => void;
}

function useFocusScroll(focusId: number | null | undefined, deps: any[]) {
  useEffect(() => {
    if (!focusId) return;
    const t = setTimeout(() => {
      const el = document.getElementById(`focus-${focusId}`);
      if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('focused'); setTimeout(() => el.classList.remove('focused'), 2600); }
    }, 150);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

function EmailRef({ email, onOpenEmail }: { email: TaskItem['email']; onOpenEmail: (id: number) => void }) {
  if (!email) return null;
  return (
    <div className="email-ref">
      <Icon name="mail" size={15} />
      <div className="email-ref-text">
        <button type="button" className="link-btn strong" onClick={() => onOpenEmail(email.id)}>{email.subject || '(no subject)'}</button>
        <span className="tiny muted">From {senderName(email.fromName, email.fromEmail)} · {shortDate(email.date)} · {email.accountEmail}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export function TasksView({ refreshTick, focusId, onOpenEmail, onChanged, toast }: CommonProps) {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [deadline, setDeadline] = useState('');
  const [priority, setPriority] = useState('normal');
  const [editId, setEditId] = useState<number | null>(null);
  const [edit, setEdit] = useState({ title: '', deadline: '', remindAt: '', priority: 'normal', description: '' });
  const [snoozeOpenId, setSnoozeOpenId] = useState<number | null>(null);
  const [taskFilter, setTaskFilter] = useState<'all' | 'suggested' | 'open' | 'high' | 'due' | 'done'>('all');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { const r = await api<{ tasks: TaskItem[] }>('/api/tasks'); setTasks(r.tasks); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);
  useFocusScroll(focusId, [tasks.length, focusId]);

  async function patch(id: number, body: any, msg?: string) {
    try { await api(`/api/tasks/${id}`, { method: 'PATCH', body }); await load(); onChanged(); if (msg) toast(msg); } catch (e) { toast(errorMessage(e)); }
  }
  async function remove(id: number) {
    try { await api(`/api/tasks/${id}`, { method: 'DELETE' }); await load(); onChanged(); toast('Task deleted'); } catch (e) { toast(errorMessage(e)); }
  }
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      await api('/api/tasks', { body: { title: title.trim(), deadline: deadline || null, priority } });
      setTitle(''); setDeadline(''); setPriority('normal');
      await load(); onChanged(); toast('Task added');
    } catch (err) { toast(errorMessage(err)); } finally { setBusy(false); }
  }
  function startEdit(t: TaskItem) {
    setEditId(t.id);
    setEdit({
      title: t.title,
      deadline: t.deadline ? t.deadline.slice(0, 10) : '',
      remindAt: toLocalInput(t.remindAt || null),
      priority: t.priority,
      description: t.description,
    });
  }
  async function saveEdit(id: number) {
    await patch(id, {
      title: edit.title,
      deadline: edit.deadline || null,
      remindAt: edit.remindAt ? new Date(edit.remindAt).toISOString() : null,
      priority: edit.priority,
      description: edit.description,
      status: 'confirmed',
    }, 'Task updated');
    setEditId(null);
  }
  function addDaysYmd(days: number): string {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  async function snoozeTask(t: TaskItem, days: number, label: string) {
    setSnoozeOpenId(null);
    await patch(t.id, { deadline: addDaysYmd(days) }, `Task snoozed to ${label}`);
  }

  const suggested = tasks.filter((t) => t.status === 'suggested');
  const open = tasks.filter((t) => t.status === 'confirmed');
  const done = tasks.filter((t) => t.status === 'done');
  const dueSoonCount = [...suggested, ...open].filter((t) => {
    const tone = relativeDue(t.deadline).tone;
    return tone === 'overdue' || tone === 'today' || tone === 'soon';
  }).length;
  const highCount = [...suggested, ...open].filter((t) => t.priority === 'high').length;

  const filterList = (list: TaskItem[]) => {
    if (taskFilter === 'high') return list.filter((t) => t.priority === 'high');
    if (taskFilter === 'due') return list.filter((t) => ['overdue', 'today', 'soon'].includes(relativeDue(t.deadline).tone));
    return list;
  };
  const visSuggested = (taskFilter === 'all' || taskFilter === 'suggested' || taskFilter === 'high' || taskFilter === 'due') ? filterList(suggested) : [];
  const visOpen = (taskFilter === 'all' || taskFilter === 'open' || taskFilter === 'high' || taskFilter === 'due') ? filterList(open) : [];
  const visDone = (taskFilter === 'all' || taskFilter === 'done') ? done : [];

  const renderTask = (t: TaskItem) => {
    const due = relativeDue(t.deadline);
    const editing = editId === t.id;
    return (
      <div key={t.id} id={`focus-${t.id}`} className={`item-card task-card prio-${t.priority} ${t.status === 'done' ? 'is-done' : ''} ${t.status === 'suggested' ? 'is-suggested' : ''}`}>
        {editing ? (
          <div className="edit-form">
            <input value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} placeholder="Task title" maxLength={200} />
            <div className="edit-row">
              <label>Deadline <input type="date" value={edit.deadline} onChange={(e) => setEdit({ ...edit, deadline: e.target.value })} /></label>
              <label>Priority
                <select value={edit.priority} onChange={(e) => setEdit({ ...edit, priority: e.target.value })}>
                  <option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option>
                </select>
              </label>
            </div>
            <label>Reminder <em>(optional)</em> <input type="datetime-local" value={edit.remindAt} onChange={(e) => setEdit({ ...edit, remindAt: e.target.value })} /></label>
            <textarea value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} rows={2} placeholder="Description" />
            <div className="edit-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setEditId(null)}>Cancel</button>
              <button className="btn btn-primary btn-sm" onClick={() => void saveEdit(t.id)} disabled={!edit.title.trim()}><Icon name="check" size={15} /> Save</button>
            </div>
          </div>
        ) : (
          <>
            <div className="item-main">
              <button type="button" className={`task-check ${t.status === 'done' ? 'checked' : ''}`} aria-label={t.status === 'done' ? 'Mark as not done' : 'Mark as done'} onClick={() => void patch(t.id, { status: t.status === 'done' ? 'confirmed' : 'done' }, t.status === 'done' ? 'Task reopened' : 'Task completed')}>
                {t.status === 'done' && <Icon name="check" size={14} />}
              </button>
              <div className="item-body">
                <div className="item-title-row">
                  <span className="item-title">{t.title}</span>
                  {t.priority === 'high' && <span className="badge badge-red">High priority</span>}
                  {t.source !== 'manual' && <span className="badge badge-ai"><Icon name="sparkles" size={12} /> {t.source === 'ai' ? 'AI detected' : 'Detected'}</span>}
                </div>
                {t.description && <p className="item-desc">{t.description}</p>}
                <div className="item-meta">
                  <span className={`due due-${due.tone}`}><Icon name="calendar" size={14} /> {due.text}</span>
                  {t.remindAt && <span className="tiny muted"><Icon name="bell" size={13} /> Reminder {fullDateTime(t.remindAt)}</span>}
                  {t.status === 'suggested' && <span className="badge">Suggested — accept to track</span>}
                </div>
                <EmailRef email={t.email} onOpenEmail={onOpenEmail} />
              </div>
            </div>
            <div className="item-actions">
              {t.status === 'suggested' && <button className="btn btn-primary btn-sm" onClick={() => void patch(t.id, { status: 'confirmed' }, 'Task accepted')}><Icon name="check" size={15} /> Accept</button>}
              <select
                className="task-priority-select"
                aria-label="Task priority"
                value={t.priority}
                onChange={(e) => void patch(t.id, { priority: e.target.value }, `Priority set to ${e.target.value}`)}
              >
                <option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option>
              </select>
              <div className="pop-anchor">
                <button className="icon-btn" title="Snooze task" aria-label="Snooze task" onClick={() => setSnoozeOpenId(snoozeOpenId === t.id ? null : t.id)}><Icon name="clock" size={17} /></button>
                {snoozeOpenId === t.id && (
                  <>
                    <div className="pop-backdrop" onClick={() => setSnoozeOpenId(null)} />
                    <div className="popover popover-right">
                      <strong>Snooze deadline</strong>
                      <button className="pop-item" onClick={() => void snoozeTask(t, 1, 'tomorrow')}>Tomorrow</button>
                      <button className="pop-item" onClick={() => void snoozeTask(t, 3, 'in 3 days')}>In 3 days</button>
                      <button className="pop-item" onClick={() => void snoozeTask(t, 7, 'next week')}>Next week</button>
                    </div>
                  </>
                )}
              </div>
              <button className="icon-btn" title="Edit / set reminder" aria-label="Edit task" onClick={() => startEdit(t)}><Icon name="edit" size={17} /></button>
              {t.status === 'suggested' && <button className="icon-btn" title="Dismiss suggestion" aria-label="Dismiss task" onClick={() => void patch(t.id, { status: 'dismissed' }, 'Suggestion dismissed')}><Icon name="close" size={17} /></button>}
              <button className="icon-btn" title="Delete" aria-label="Delete task" onClick={() => void remove(t.id)}><Icon name="trash" size={17} /></button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="page tasks-page">
      <div className="page-head">
        <div><h1>Tasks</h1><p className="muted">Track your work and accept suggestions detected from email. Nothing is confirmed automatically.</p></div>
      </div>

      <div className="task-kpi-grid">
        <button type="button" className={`task-kpi ${taskFilter === 'suggested' ? 'active' : ''}`} onClick={() => setTaskFilter(taskFilter === 'suggested' ? 'all' : 'suggested')}>
          <span className="kpi-label">Suggestions</span>
          <strong className="kpi-num">{suggested.length}</strong>
        </button>
        <button type="button" className={`task-kpi ${taskFilter === 'open' ? 'active' : ''}`} onClick={() => setTaskFilter(taskFilter === 'open' ? 'all' : 'open')}>
          <span className="kpi-label">Open tasks</span>
          <strong className="kpi-num">{open.length}</strong>
        </button>
        <button type="button" className={`task-kpi warn ${taskFilter === 'due' ? 'active' : ''}`} onClick={() => setTaskFilter(taskFilter === 'due' ? 'all' : 'due')}>
          <span className="kpi-label">Due soon</span>
          <strong className="kpi-num">{dueSoonCount}</strong>
        </button>
        <button type="button" className={`task-kpi done ${taskFilter === 'done' ? 'active' : ''}`} onClick={() => setTaskFilter(taskFilter === 'done' ? 'all' : 'done')}>
          <span className="kpi-label">Completed</span>
          <strong className="kpi-num">{done.length}</strong>
        </button>
      </div>

      <form className="add-form task-add-card" onSubmit={add}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a new task — e.g. Send the project report" maxLength={200} aria-label="New task title" />
        <input type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} aria-label="Task deadline" />
        <select value={priority} onChange={(e) => setPriority(e.target.value)} aria-label="Task priority"><option value="high">High priority</option><option value="normal">Normal</option><option value="low">Low</option></select>
        <button className="btn btn-primary" disabled={busy || !title.trim()}><Icon name="plus" size={16} /> Add task</button>
      </form>

      <div className="hub-chips task-filter-bar" role="tablist" aria-label="Filter tasks">
        {([
          ['all', `All (${tasks.length})`],
          ['suggested', `Suggested (${suggested.length})`],
          ['open', `Open (${open.length})`],
          ['high', `High priority (${highCount})`],
          ['due', `Due soon (${dueSoonCount})`],
          ['done', `Completed (${done.length})`],
        ] as [typeof taskFilter, string][]).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={taskFilter === id} className={`hub-chip compact-chip ${taskFilter === id ? 'active' : ''}`} onClick={() => setTaskFilter(id)}>
            {label}
          </button>
        ))}
      </div>

      {loading ? <div className="center-pad"><Spinner /></div> : (
        <>
          {visSuggested.length > 0 && <><h2 className="section-title"><Icon name="sparkles" size={15} /> Suggestions from email <span className="count-pill">{visSuggested.length}</span></h2>{visSuggested.map(renderTask)}</>}
          {(taskFilter === 'all' || taskFilter === 'open' || taskFilter === 'high' || taskFilter === 'due') && (
            <>
              <h2 className="section-title">Open tasks <span className="count-pill">{visOpen.length}</span></h2>
              {visOpen.length === 0 && visSuggested.length === 0 && <EmptyState icon="task" title={taskFilter === 'all' ? 'No open tasks' : 'No tasks match this filter'} text="When an email asks you to do something with a deadline, a task suggestion appears here." />}
              {visOpen.map(renderTask)}
            </>
          )}
          {visDone.length > 0 && <><h2 className="section-title">Completed <span className="count-pill">{visDone.length}</span></h2>{visDone.map(renderTask)}</>}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Meetings
// ---------------------------------------------------------------------------

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function MeetingsView({ refreshTick, focusId, onOpenEmail, onChanged, toast }: CommonProps) {
  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [when, setWhen] = useState('');
  const [location, setLocation] = useState('');
  const [link, setLink] = useState('');
  const [editId, setEditId] = useState<number | null>(null);
  const [edit, setEdit] = useState({ title: '', when: '', timeKnown: true, timezone: 'UTC', location: '', link: '', purpose: '' });
  const [busy, setBusy] = useState(false);
  const localTz = useMemo(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } }, []);

  const load = useCallback(async () => {
    try { const r = await api<{ meetings: MeetingItem[] }>('/api/meetings'); setMeetings(r.meetings); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);
  useFocusScroll(focusId, [meetings.length, focusId]);

  async function patch(id: number, body: any, msg?: string) {
    try { await api(`/api/meetings/${id}`, { method: 'PATCH', body }); await load(); onChanged(); if (msg) toast(msg); } catch (e) { toast(errorMessage(e)); }
  }
  async function remove(id: number) {
    try { await api(`/api/meetings/${id}`, { method: 'DELETE' }); await load(); onChanged(); toast('Meeting deleted'); } catch (e) { toast(errorMessage(e)); }
  }
  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    try {
      await api('/api/meetings', { body: { title: title.trim(), startsAt: when ? new Date(when).toISOString() : null, timezone: localTz, location, link, status: 'confirmed' } });
      setTitle(''); setWhen(''); setLocation(''); setLink('');
      await load(); onChanged(); toast('Meeting added');
    } catch (err) { toast(errorMessage(err)); } finally { setBusy(false); }
  }
  function startEdit(m: MeetingItem) {
    setEditId(m.id);
    setEdit({ title: m.title, when: toLocalInput(m.startsAt), timeKnown: m.timeKnown, timezone: m.timezone || localTz, location: m.location, link: m.link, purpose: m.purpose });
  }
  async function saveEdit(id: number) {
    const body: any = {
      title: edit.title, timezone: edit.timezone, timeKnown: edit.timeKnown, location: edit.location, link: edit.link, purpose: edit.purpose,
      startsAt: edit.when ? new Date(edit.when).toISOString() : null,
    };
    if (edit.when && !edit.timeKnown) {
      // Keep the calendar date, but send the date at midnight in the chosen zone.
      body.timeKnown = false;
    }
    await patch(id, body, 'Meeting updated');
    setEditId(null);
  }

  const now = Date.now();
  const suggested = meetings.filter((m) => m.status === 'suggested');
  const upcoming = meetings.filter((m) => m.status === 'confirmed' && (!m.startsAt || new Date(m.startsAt).getTime() >= now - 3600_000)).sort((a, b) => (a.startsAt || '9999').localeCompare(b.startsAt || '9999'));
  const past = meetings.filter((m) => m.status === 'confirmed' && m.startsAt && new Date(m.startsAt).getTime() < now - 3600_000);
  const allZones: string[] = useMemo(() => {
    try { const fn = (Intl as any).supportedValuesOf; return fn ? fn('timeZone') : [localTz, 'UTC']; } catch { return [localTz, 'UTC']; }
  }, [localTz]);

  const renderMeeting = (m: MeetingItem) => {
    const editing = editId === m.id;
    return (
      <div key={m.id} id={`focus-${m.id}`} className={`item-card ${m.status === 'confirmed' && m.startsAt && new Date(m.startsAt).getTime() < now ? 'is-past' : ''}`}>
        {editing ? (
          <div className="edit-form">
            <input value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} placeholder="Meeting title" maxLength={200} />
            <div className="edit-row">
              <label>Date and time <input type="datetime-local" value={edit.when} onChange={(e) => setEdit({ ...edit, when: e.target.value })} /></label>
              <label>Time zone
                <select value={edit.timezone} onChange={(e) => setEdit({ ...edit, timezone: e.target.value })}>
                  {allZones.includes(edit.timezone) ? null : <option value={edit.timezone}>{edit.timezone}</option>}
                  {allZones.map((z) => <option key={z} value={z}>{z}</option>)}
                </select>
              </label>
            </div>
            <label className="checkbox-line"><input type="checkbox" checked={edit.timeKnown} onChange={(e) => setEdit({ ...edit, timeKnown: e.target.checked })} /> Time is confirmed (turn off if the email did not state a time)</label>
            <div className="edit-row">
              <label>Location <input value={edit.location} onChange={(e) => setEdit({ ...edit, location: e.target.value })} placeholder="Office, room, address" /></label>
              <label>Link <input value={edit.link} onChange={(e) => setEdit({ ...edit, link: e.target.value })} placeholder="https://meet.google.com/…" /></label>
            </div>
            <input value={edit.purpose} onChange={(e) => setEdit({ ...edit, purpose: e.target.value })} placeholder="Purpose / agenda" />
            <div className="edit-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setEditId(null)}>Cancel</button>
              <button className="btn btn-primary btn-sm" onClick={() => void saveEdit(m.id)} disabled={!edit.title.trim()}><Icon name="check" size={15} /> Save</button>
            </div>
          </div>
        ) : (
          <>
            <div className="item-main">
              <div className="meeting-date-tile">
                <span className="md-day">{m.startsAt ? new Date(m.startsAt).getDate() : '–'}</span>
                <span className="md-month">{m.startsAt ? new Date(m.startsAt).toLocaleString([], { month: 'short' }) : 'No date'}</span>
              </div>
              <div className="item-body">
                <div className="item-title-row">
                  <span className="item-title">{m.title}</span>
                  {m.source !== 'manual' && <span className="badge badge-ai"><Icon name="sparkles" size={12} /> {m.source === 'ai' ? 'AI detected' : 'Detected'}</span>}
                  {m.status === 'suggested' && <span className="badge">Suggested</span>}
                </div>
                <div className="item-meta">
                  <span className="due"><Icon name="clock" size={14} /> {m.displayTime || 'Date not stated'}{m.startsAt && !m.timeKnown ? ' · time not stated' : ''}</span>
                  {m.timezone && <span className="muted tiny">{m.timezone}</span>}
                  {m.status === 'suggested' && (!m.startsAt || !m.timeKnown) && (
                    <span className="badge badge-amber">Confirm date &amp; time</span>
                  )}
                </div>
                {m.purpose && <p className="item-desc">{m.purpose}</p>}
                {(m.location || m.link) && (
                  <div className="item-meta">
                    {m.location && <span><Icon name="folder" size={14} /> {m.location}</span>}
                    {m.link && <a href={m.link} target="_blank" rel="noopener noreferrer" className="link"><Icon name="link" size={14} /> Join link</a>}
                  </div>
                )}
                {m.participants.length > 0 && <div className="participants tiny muted">{m.participants.map((p) => <span key={p} className="chip tiny-chip">{p}</span>)}</div>}
                <EmailRef email={m.email} onOpenEmail={onOpenEmail} />
              </div>
            </div>
            <div className="item-actions">
              {m.status === 'suggested' && <button className="btn btn-primary btn-sm" onClick={() => void patch(m.id, { status: 'confirmed' }, 'Meeting accepted')}><Icon name="check" size={15} /> Accept</button>}
              {m.startsAt && (
                <button
                  className="icon-btn"
                  title="Add to Calendar (.ics)"
                  aria-label="Add to Calendar"
                  onClick={() => { if (downloadMeetingIcs(m)) toast('Calendar invite (.ics) downloaded'); else toast('Add a date first to export this meeting.'); }}
                >
                  <Icon name="download" size={17} />
                </button>
              )}
              <button className="icon-btn" title="Edit" aria-label="Edit meeting" onClick={() => startEdit(m)}><Icon name="edit" size={17} /></button>
              {m.status === 'suggested' && <button className="icon-btn" title="Dismiss suggestion" aria-label="Dismiss meeting" onClick={() => void patch(m.id, { status: 'dismissed' }, 'Suggestion dismissed')}><Icon name="close" size={17} /></button>}
              <button className="icon-btn" title="Delete" aria-label="Delete meeting" onClick={() => void remove(m.id)}><Icon name="trash" size={17} /></button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Meetings</h1><p className="muted">Meeting suggestions from your emails. Apna Gmail never sends invitations or replies for you; you confirm every meeting yourself.</p></div>
      </div>
      <form className="add-form" onSubmit={add}>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a meeting, e.g. Project review with client" maxLength={200} aria-label="New meeting title" />
        <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} aria-label="Meeting date and time" />
        <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Location (optional)" aria-label="Meeting location" />
        <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="Link (optional)" aria-label="Meeting link" />
        <button className="btn btn-primary" disabled={busy || !title.trim()}><Icon name="plus" size={16} /> Add meeting</button>
      </form>
      {loading ? <div className="center-pad"><Spinner /></div> : (
        <>
          {suggested.length > 0 && <><h2 className="section-title">Suggestions from email <span className="count-pill">{suggested.length}</span></h2>{suggested.map(renderMeeting)}</>}
          <h2 className="section-title">Upcoming <span className="count-pill">{upcoming.length}</span></h2>
          {upcoming.length === 0 && suggested.length === 0 && <EmptyState icon="calendar" title="No meetings yet" text="When an email proposes a meeting with a date, a suggestion appears here for you to confirm." />}
          {upcoming.map(renderMeeting)}
          {past.length > 0 && <><h2 className="section-title">Past <span className="count-pill">{past.length}</span></h2>{past.map(renderMeeting)}</>}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Important hub
// ---------------------------------------------------------------------------

export function ImportantHub({ refreshTick, onOpenEmail, onChanged, toast, onOpenMail }: CommonProps & { onOpenMail: (item: any) => void }) {
  const [data, setData] = useState<{ emails: any[]; meetings: MeetingItem[]; tasks: TaskItem[]; followUps: any[]; reminders?: any[] }>({ emails: [], meetings: [], tasks: [], followUps: [], reminders: [] });
  const [digest, setDigest] = useState<any | null>(null);
  const [digestOpen, setDigestOpen] = useState(true);
  const [loading, setLoading] = useState(true);
  const [sectionFilter, setSectionFilter] = useState<'all' | 'emails' | 'tasks' | 'meetings' | 'deadlines' | 'followups'>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [priorityFilter, setPriorityFilter] = useState<'all' | 'high'>('all');
  const [sortBy, setSortBy] = useState<'newest' | 'oldest' | 'priority'>('newest');
  const load = useCallback(async () => {
    try {
      const [r, d] = await Promise.all([api('/api/important'), api('/api/digest').catch(() => null)]);
      setData(r);
      if (d) setDigest(d);
    } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);

  async function patchPath(path: string, body: any, msg: string) {
    try { await api(path, { method: 'PATCH', body }); await load(); onChanged(); toast(msg); } catch (e) { toast(errorMessage(e)); }
  }

  const priorityRank = (p?: string) => (p === 'high' ? 0 : p === 'normal' ? 1 : 2);
  const filteredEmails = useMemo(() => {
    let list = [...data.emails];
    if (categoryFilter) list = list.filter((e) => (e.category || 'primary') === categoryFilter);
    if (sortBy === 'oldest') list.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    else list.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return list;
  }, [data.emails, categoryFilter, sortBy]);

  const filteredTasks = useMemo(() => {
    let list = [...data.tasks];
    if (priorityFilter === 'high') list = list.filter((t) => t.priority === 'high');
    if (sectionFilter === 'deadlines') list = list.filter((t) => !!t.deadline);
    if (sortBy === 'priority') list.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
    else if (sortBy === 'oldest') list.sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999'));
    else list.sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999'));
    return list;
  }, [data.tasks, priorityFilter, sectionFilter, sortBy]);

  const filteredMeetings = useMemo(() => {
    let list = [...data.meetings];
    if (sortBy === 'oldest') list.sort((a, b) => (a.startsAt || '9999').localeCompare(b.startsAt || '9999'));
    else list.sort((a, b) => (a.startsAt || '9999').localeCompare(b.startsAt || '9999'));
    return list;
  }, [data.meetings, sortBy]);

  if (loading) return <div className="page"><div className="center-pad"><Spinner /></div></div>;

  const showEmails = sectionFilter === 'all' || sectionFilter === 'emails';
  const showTasks = sectionFilter === 'all' || sectionFilter === 'tasks' || sectionFilter === 'deadlines';
  const showMeetings = sectionFilter === 'all' || sectionFilter === 'meetings';
  const showFollowUps = sectionFilter === 'all' || sectionFilter === 'followups';

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Important</h1><p className="muted">Important emails, upcoming meetings, pending tasks, deadlines and follow-ups in one place.</p></div>
      </div>

      {digest && (
        <div className="digest-card">
          <button type="button" className="digest-head" onClick={() => setDigestOpen((v) => !v)}>
            <span className="digest-title"><Icon name="sparkles" size={16} /> <strong>Today&apos;s Focus Digest</strong></span>
            <span className="tiny muted">{digestOpen ? 'Hide' : 'Show'}</span>
          </button>
          {digestOpen && (
            <div className="digest-grid">
              <div className="digest-stat"><strong>{digest.unread || 0}</strong><span>Unread inbox</span></div>
              <div className="digest-stat accent"><strong>{digest.vipUnread?.length || 0}</strong><span>VIP unread</span></div>
              <div className="digest-stat"><strong>{digest.dueTasks?.length || 0}</strong><span>Tasks due</span></div>
              <div className="digest-stat"><strong>{digest.upcomingMeetings?.length || 0}</strong><span>Meetings (48h)</span></div>
              <div className="digest-stat"><strong>{digest.dueFollowUps?.length || 0}</strong><span>Follow-ups</span></div>
              <div className="digest-stat"><strong>{digest.recentOtps?.length || 0}</strong><span>Recent OTPs</span></div>
            </div>
          )}
        </div>
      )}

      <div className="hub-controls">
        <div className="hub-chips" role="tablist" aria-label="Important sections">
          {([
            ['all', 'All'],
            ['emails', `Emails (${data.emails.length})`],
            ['tasks', `Tasks (${data.tasks.length})`],
            ['deadlines', `Deadlines (${data.tasks.filter((t) => !!t.deadline).length})`],
            ['meetings', `Meetings (${data.meetings.length})`],
            ['followups', `Follow-ups (${data.followUps.length})`],
          ] as [typeof sectionFilter, string][]).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={sectionFilter === id} className={`hub-chip ${sectionFilter === id ? 'active' : ''}`} onClick={() => setSectionFilter(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="hub-selects">
          <select aria-label="Filter by category" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="">All categories</option>
            <option value="primary">Primary</option>
            <option value="work">Work</option>
            <option value="finance">Finance</option>
            <option value="updates">Updates</option>
            <option value="otp">OTP</option>
            <option value="promotions">Promotions</option>
            <option value="social">Social</option>
          </select>
          <select aria-label="Filter by priority" value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value as any)}>
            <option value="all">All priorities</option>
            <option value="high">High priority</option>
          </select>
          <select aria-label="Sort items" value={sortBy} onChange={(e) => setSortBy(e.target.value as any)}>
            <option value="newest">Sort: Date (newest)</option>
            <option value="oldest">Sort: Date (oldest)</option>
            <option value="priority">Sort: Priority</option>
          </select>
        </div>
      </div>

      {showTasks && filteredTasks.filter((t) => t.status === 'suggested').length > 0 && (
        <>
          <h2 className="section-title"><Icon name="sparkles" size={17} /> Task suggestions</h2>
          {filteredTasks.filter((t) => t.status === 'suggested').slice(0, 6).map((t) => (
            <div className="item-card compact" key={`task-${t.id}`}>
              <div className="item-main">
                <div className="item-body">
                  <div className="item-title-row"><span className="item-title">{t.title}</span>{t.priority === 'high' && <span className="badge badge-red">High</span>}</div>
                  <div className="item-meta">
                    <span className={`due due-${relativeDue(t.deadline).tone}`}><Icon name="calendar" size={14} /> {relativeDue(t.deadline).text}</span>
                    {t.email && <button type="button" className="link-btn tiny" onClick={() => onOpenEmail(t.email!.id)}>Open email</button>}
                  </div>
                </div>
              </div>
              <div className="item-actions">
                <button className="btn btn-primary btn-sm" onClick={() => void patchPath(`/api/tasks/${t.id}`, { status: 'confirmed' }, 'Task accepted')}><Icon name="check" size={15} /> Accept</button>
                <button className="icon-btn" title="Dismiss" aria-label="Dismiss task" onClick={() => void patchPath(`/api/tasks/${t.id}`, { status: 'dismissed' }, 'Suggestion dismissed')}><Icon name="close" size={17} /></button>
              </div>
            </div>
          ))}
        </>
      )}

      {showMeetings && filteredMeetings.filter((m) => m.status === 'suggested').length > 0 && (
        <>
          <h2 className="section-title"><Icon name="sparkles" size={17} /> Meeting suggestions</h2>
          {filteredMeetings.filter((m) => m.status === 'suggested').slice(0, 6).map((m) => (
            <div className="item-card compact" key={`meeting-${m.id}`}>
              <div className="item-main">
                <div className="item-body">
                  <div className="item-title-row"><span className="item-title">{m.title}</span></div>
                  <div className="item-meta">
                    <span className="due"><Icon name="clock" size={14} /> {m.displayTime}{m.startsAt && !m.timeKnown ? ' · time not stated' : ''}</span>
                    {m.email && <button type="button" className="link-btn tiny" onClick={() => onOpenEmail(m.email!.id)}>Open email</button>}
                  </div>
                </div>
              </div>
              <div className="item-actions">
                <button className="btn btn-primary btn-sm" onClick={() => void patchPath(`/api/meetings/${m.id}`, { status: 'confirmed' }, 'Meeting accepted')}><Icon name="check" size={15} /> Accept</button>
                <button className="icon-btn" title="Dismiss" aria-label="Dismiss meeting" onClick={() => void patchPath(`/api/meetings/${m.id}`, { status: 'dismissed' }, 'Suggestion dismissed')}><Icon name="close" size={17} /></button>
              </div>
            </div>
          ))}
        </>
      )}

      <div className="hub-grid">
        {showEmails && (
          <section>
            <h2 className="section-title">Important emails <span className="count-pill">{filteredEmails.length}</span></h2>
            {filteredEmails.length === 0 && <p className="muted pad">No important emails match this filter.</p>}
            {filteredEmails.slice(0, 20).map((m) => (
              <button type="button" className={`hub-mail ${m.is_read ? '' : 'unread'}`} key={m.id} onClick={() => onOpenMail(m)}>
                <Avatar name={m.from_name} email={m.from_email} size={30} />
                <span className="hub-mail-text">
                  <span className="hub-mail-top"><strong>{senderName(m.from_name, m.from_email)}</strong><span className="tiny muted">{shortDate(m.date)}</span></span>
                  <span className="hub-mail-subject">{m.subject || '(no subject)'}</span>
                  <span className="hub-mail-snippet">{m.snippet}</span>
                </span>
              </button>
            ))}
          </section>
        )}
        <section>
          {showTasks && (
            <>
              <h2 className="section-title">{sectionFilter === 'deadlines' ? 'Approaching deadlines' : 'Open tasks & deadlines'} <span className="count-pill">{filteredTasks.filter((t) => t.status !== 'suggested').length}</span></h2>
              {filteredTasks.filter((t) => t.status !== 'suggested').length === 0 && <p className="muted pad">No confirmed tasks match this filter.</p>}
              {filteredTasks.filter((t) => t.status !== 'suggested').map((t) => {
                const due = relativeDue(t.deadline);
                return (
                  <div className="hub-row" key={t.id}>
                    <button type="button" className="task-check" aria-label="Complete task" onClick={() => void patchPath(`/api/tasks/${t.id}`, { status: 'done' }, 'Task completed')} />
                    <div>
                      <div className="item-title-row">
                        <span className="item-title">{t.title}</span>
                        {t.priority === 'high' && <span className="badge badge-red">High</span>}
                      </div>
                      <span className={`due due-${due.tone}`}><Icon name="calendar" size={13} /> {due.text}</span>
                    </div>
                  </div>
                );
              })}
            </>
          )}
          {showMeetings && filteredMeetings.filter((m) => m.status === 'confirmed').length > 0 && <h2 className="section-title" style={{ marginTop: 22 }}>Upcoming meetings</h2>}
          {showMeetings && filteredMeetings.filter((m) => m.status === 'confirmed').slice(0, 8).map((m) => (
            <div className="hub-row" key={`cm-${m.id}`}>
              <div className="meeting-date-tile small"><span className="md-day">{m.startsAt ? new Date(m.startsAt).getDate() : '–'}</span><span className="md-month">{m.startsAt ? new Date(m.startsAt).toLocaleString([], { month: 'short' }) : ''}</span></div>
              <div><div className="item-title">{m.title}</div><span className="tiny muted">{m.displayTime}{m.location ? ` · ${m.location}` : ''}</span></div>
            </div>
          ))}
          {showFollowUps && ((data.reminders && data.reminders.length > 0) || data.followUps.length > 0) && (
            <h2 className="section-title" style={{ marginTop: 22 }}>
              Follow-ups <span className="count-pill">{(data.reminders?.length || 0) + data.followUps.length}</span>
            </h2>
          )}
          {showFollowUps && (data.reminders || []).map((r: any) => (
            <div className="hub-row" key={`rem-${r.id}`}>
              <button
                type="button"
                className="task-check"
                aria-label="Mark follow-up done"
                onClick={async () => {
                  try { await api(`/api/follow-ups/${r.id}`, { method: 'PATCH', body: { status: 'done' } }); await load(); onChanged(); toast('Follow-up marked done'); }
                  catch (e) { toast(errorMessage(e)); }
                }}
              />
              <div className="hub-mail-text">
                <div className="item-title-row">
                  <button type="button" className="link-btn strong" onClick={() => r.message_id && onOpenEmail(r.message_id)}>{r.subject || '(no subject)'}</button>
                  <span className={`badge ${r.status === 'replied' ? 'badge-green' : 'badge-amber'}`}>{r.status === 'replied' ? 'Replied!' : `Remind ${shortDate(r.remindAt)}`}</span>
                </div>
                <span className="tiny muted">{r.recipient}{r.account_email ? ` · ${r.account_email}` : ''}</span>
              </div>
            </div>
          ))}
          {showFollowUps && data.followUps.map((f) => (
            <button type="button" className="hub-mail" key={`f-${f.id}`} onClick={() => onOpenMail(f)}>
              <Icon name="reply" size={18} />
              <span className="hub-mail-text">
                <span className="hub-mail-top"><strong>No reply yet: {f.subject || '(no subject)'}</strong><span className="tiny muted">{shortDate(f.date)}</span></span>
                <span className="hub-mail-snippet">Sent to {(f.to || []).map((x: any) => x.email || x).join(', ')} · {f.account_email}</span>
              </span>
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// OTP inbox
// ---------------------------------------------------------------------------

export function OtpView({ refreshTick, onOpenEmail, onChanged, toast }: CommonProps) {
  const [otps, setOtps] = useState<OtpItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const load = useCallback(async () => {
    try { const r = await api<{ otps: OtpItem[] }>('/api/otp?days=30'); setOtps(r.otps); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);

  async function copy(o: OtpItem) {
    const ok = await copyText(o.otp_code);
    if (ok) {
      setCopiedId(o.id);
      setTimeout(() => setCopiedId((c) => (c === o.id ? null : c)), 1800);
      if (!o.is_read) { api('/api/mail/action', { body: { ids: [o.id], action: 'read' } }).then(() => onChanged()).catch(() => {}); }
    } else toast('Could not copy. Select the code and copy it manually.');
  }

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Verification codes <span className="count-pill">{otps.length}</span></h1><p className="muted">Codes detected automatically from new emails in the last 30 days. Codes are never forwarded or sent anywhere.</p></div>
      </div>
      {loading ? <div className="center-pad"><Spinner /></div> : otps.length === 0 ? (
        <EmptyState icon="key" title="No verification codes yet" text="When an email with an OTP arrives, the code appears here and in the inbox list with a one-click Copy button." />
      ) : (
        <div className="otp-grid">
          {otps.map((o) => (
            <div className={`otp-card ${o.is_read ? '' : 'unread'}`} key={o.id}>
              <div className="otp-card-head">
                <Avatar name={o.from_name} email={o.from_email} size={28} />
                <div className="otp-sender"><strong>{senderName(o.from_name, o.from_email)}</strong><span className="tiny muted">{timeAgo(o.date)} · {o.account_email}</span></div>
              </div>
              <div className="otp-code-row">
                <code className="otp-code">{o.otp_code}</code>
                <button type="button" className={`btn btn-primary btn-sm ${copiedId === o.id ? 'copied' : ''}`} onClick={() => void copy(o)}>
                  <Icon name={copiedId === o.id ? 'check' : 'copy'} size={15} /> {copiedId === o.id ? 'Copied' : 'Copy OTP'}
                </button>
              </div>
              <div className="otp-subject">{o.subject || '(no subject)'}</div>
              <button type="button" className="link-btn tiny" onClick={() => onOpenEmail(o.id)}>Open original email</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export function DraftsView({ refreshTick, onOpenDraft, toast }: { refreshTick: number; onOpenDraft: (d: LocalDraft) => void; toast: (m: string) => void; onChanged?: () => void }) {
  const [drafts, setDrafts] = useState<LocalDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    try { const r = await api<{ drafts: LocalDraft[] }>('/api/drafts'); setDrafts(r.drafts); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);
  async function remove(id: number) {
    try { await api(`/api/drafts/${id}`, { method: 'DELETE' }); await load(); toast('Draft deleted'); } catch (e) { toast(errorMessage(e)); }
  }
  return (
    <div className="page">
      <div className="page-head"><div><h1>Drafts</h1><p className="muted">Unsent messages are saved automatically and synced to your Drafts folder.</p></div></div>
      {loading ? <div className="center-pad"><Spinner /></div> : drafts.length === 0 ? (
        <EmptyState icon="file" title="No drafts" text="Start a new message and it is saved here automatically." />
      ) : drafts.map((d) => (
        <div className="item-card compact clickable" key={d.id} onClick={() => onOpenDraft(d)}>
          <div className="item-main">
            <div className="item-body">
              <div className="item-title-row"><span className="item-title">{d.subject || '(no subject)'}</span>{d.attachments.length > 0 && <Icon name="paperclip" size={15} />}</div>
              <div className="item-meta"><span className="muted">To: {d.to.length ? d.to.map((t) => t.name || t.email).join(', ') : '(no recipients)'}</span><span className="tiny muted">Edited {timeAgo(d.updatedAt)}</span></div>
            </div>
          </div>
          <div className="item-actions">
            <button className="icon-btn" title="Delete draft" aria-label="Delete draft" onClick={(e) => { e.stopPropagation(); void remove(d.id); }}><Icon name="trash" size={17} /></button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Scheduled
// ---------------------------------------------------------------------------

export function ScheduledView({ refreshTick, onChanged, toast }: CommonProps) {
  const [items, setItems] = useState<ScheduledItem[]>([]);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    try { const r = await api<{ scheduled: ScheduledItem[] }>('/api/scheduled'); setItems(r.scheduled); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => { void load(); }, [load, refreshTick]);
  async function cancel(id: number) {
    try { await api(`/api/scheduled/${id}`, { method: 'DELETE' }); await load(); onChanged(); toast('Scheduled email cancelled'); } catch (e) { toast(errorMessage(e)); }
  }
  return (
    <div className="page">
      <div className="page-head"><div><h1>Scheduled</h1><p className="muted">Emails waiting to be sent. They are sent by the server at the scheduled time.</p></div></div>
      {loading ? <div className="center-pad"><Spinner /></div> : items.length === 0 ? (
        <EmptyState icon="schedule" title="Nothing scheduled" text="Use the arrow next to Send in the composer to schedule an email." />
      ) : items.map((s) => (
        <div className="item-card compact" key={s.id}>
          <div className="item-main">
            <div className="item-body">
              <div className="item-title-row">
                <span className="item-title">{s.subject || '(no subject)'}</span>
                <span className={`badge ${s.status === 'sent' ? 'badge-green' : s.status === 'failed' ? 'badge-red' : 'badge-blue'}`}>{s.status}</span>
              </div>
              <div className="item-meta">
                <span><Icon name="send" size={14} /> {s.status === 'sent' ? `Sent ${fullDateTime(s.sentAt)}` : `Scheduled for ${fullDateTime(s.sendAt)}`}</span>
                <span className="muted tiny">From {s.accountEmail} to {s.to.map((t) => t.email).join(', ') || '(no recipients)'}</span>
              </div>
              {s.error && <div className="tiny due-overdue">{s.error}</div>}
            </div>
          </div>
          <div className="item-actions">
            {(s.status === 'scheduled' || s.status === 'failed') && <button className="btn btn-ghost btn-sm" onClick={() => void cancel(s.id)}>Cancel</button>}
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------

export function ContactsView({ refreshTick, onComposeTo, onOpenEmail, toast }: { refreshTick: number; onComposeTo: (email: string, name: string) => void; onOpenEmail?: (messageId: number) => void; toast: (m: string) => void }) {
  const [contacts, setContacts] = useState<ContactItem[]>([]);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(true);
  const [editId, setEditId] = useState<number | 'new' | null>(null);
  const [form, setForm] = useState({ name: '', email: '', organization: '', notes: '' });
  const [busy, setBusy] = useState(false);
  const [openConvId, setOpenConvId] = useState<number | null>(null);
  const [convs, setConvs] = useState<Record<number, any[]>>({});
  const [convLoading, setConvLoading] = useState<number | null>(null);
  const load = useCallback(async (query: string) => {
    try { const r = await api<{ contacts: ContactItem[] }>(`/api/contacts?q=${encodeURIComponent(query)}`); setContacts(r.contacts); } catch (e) { toast(errorMessage(e)); } finally { setLoading(false); }
  }, [toast]);
  useEffect(() => {
    const t = setTimeout(() => { void load(q); }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, load, refreshTick]);

  async function toggleConversations(c: ContactItem) {
    if (openConvId === c.id) { setOpenConvId(null); return; }
    setOpenConvId(c.id);
    setConvLoading(c.id);
    try {
      const r = await api<{ conversations: any[] }>(`/api/contacts/${c.id}/conversations`);
      setConvs((prev) => ({ ...prev, [c.id]: r.conversations || [] }));
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setConvLoading(null);
    }
  }

  function startEdit(c: ContactItem | null) {
    if (c) { setEditId(c.id); setForm({ name: c.name, email: c.email, organization: c.organization, notes: c.notes }); }
    else { setEditId('new'); setForm({ name: '', email: '', organization: '', notes: '' }); }
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      if (editId === 'new') await api('/api/contacts', { body: form });
      else if (editId) await api(`/api/contacts/${editId}`, { method: 'PATCH', body: form });
      setEditId(null);
      await load(q);
      toast('Contact saved');
    } catch (err) { toast(errorMessage(err)); } finally { setBusy(false); }
  }
  async function remove(c: ContactItem) {
    if (!window.confirm(`Delete contact ${c.name || c.email}?`)) return;
    try { await api(`/api/contacts/${c.id}`, { method: 'DELETE' }); await load(q); toast('Contact deleted'); } catch (e) { toast(errorMessage(e)); }
  }

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Contacts <span className="count-pill">{contacts.length}</span></h1><p className="muted">Contacts are collected automatically from emails you send and receive.</p></div>
        <button className="btn btn-primary" onClick={() => startEdit(null)}><Icon name="plus" size={16} /> Add contact</button>
      </div>
      <div className="toolbar-simple"><div className="search-inline"><Icon name="search" size={16} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email or organization" /></div></div>
      {editId && (
        <form className="edit-form contact-form" onSubmit={save}>
          <strong>{editId === 'new' ? 'New contact' : 'Edit contact'}</strong>
          <div className="edit-row">
            <label>Name <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Full name" maxLength={120} /></label>
            <label>Email <input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@company.com" required disabled={editId !== 'new'} /></label>
          </div>
          <div className="edit-row">
            <label>Organization <input value={form.organization} onChange={(e) => setForm({ ...form, organization: e.target.value })} placeholder="Company" maxLength={160} /></label>
            <label>Notes <input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Notes" maxLength={1000} /></label>
          </div>
          <div className="edit-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditId(null)}>Cancel</button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy}><Icon name="check" size={15} /> Save contact</button>
          </div>
        </form>
      )}
      {loading ? <div className="center-pad"><Spinner /></div> : contacts.length === 0 ? (
        <EmptyState icon="users" title="No contacts yet" text="Send or receive an email and the contact appears here automatically." />
      ) : (
        <div className="contacts-grid">
          {contacts.map((c) => (
            <div className="contact-card contact-card-col" key={c.id}>
              <div className="contact-card-main">
                <Avatar name={c.name} email={c.email} size={40} />
                <div className="contact-info">
                  <strong>{c.name || c.email.split('@')[0]}</strong>
                  <span className="tiny muted">{c.email}</span>
                  {c.organization && <span className="tiny muted">{c.organization}</span>}
                  <span className="tiny muted">{c.messageCount} email{c.messageCount === 1 ? '' : 's'} · last {c.lastContactedAt ? timeAgo(c.lastContactedAt) : 'never'}</span>
                  {c.notes && <span className="tiny contact-notes">{c.notes}</span>}
                  {c.messageCount > 0 && (
                    <button type="button" className="link-btn tiny contact-conv-toggle" onClick={() => void toggleConversations(c)}>
                      <Icon name="chevronDown" size={13} className={openConvId === c.id ? 'rot180' : ''} /> {openConvId === c.id ? 'Hide conversations' : 'Recent conversations'}
                    </button>
                  )}
                </div>
                <div className="contact-actions">
                  <button className="icon-btn" title="Compose to contact" aria-label="Compose" onClick={() => onComposeTo(c.email, c.name)}><Icon name="mail" size={17} /></button>
                  <button className="icon-btn" title="Edit" aria-label="Edit contact" onClick={() => startEdit(c)}><Icon name="edit" size={17} /></button>
                  <button className="icon-btn" title="Delete" aria-label="Delete contact" onClick={() => void remove(c)}><Icon name="trash" size={17} /></button>
                </div>
              </div>
              {openConvId === c.id && (
                <div className="contact-convs">
                  {convLoading === c.id ? (
                    <span className="tiny muted"><Spinner size={13} /> Loading conversations…</span>
                  ) : (convs[c.id] || []).length === 0 ? (
                    <span className="tiny muted">No recent conversations found.</span>
                  ) : (
                    (convs[c.id] || []).map((m) => (
                      <button
                        type="button"
                        key={m.id}
                        className="contact-conv-row"
                        onClick={() => onOpenEmail?.(m.id)}
                      >
                        <span className="contact-conv-subj">{m.subject || '(no subject)'}</span>
                        <span className="tiny muted">{shortDate(m.date)} · {m.account_email}</span>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function DraftSizeText({ size }: { size: number }) {
  return <span className="tiny muted">{formatSize(size)}</span>;
}

export { fullDateTime };
