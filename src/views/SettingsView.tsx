import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../api';
import { Icon, Spinner, Toggle } from '../ui';
import { formatSize, fullDateTime, timeAgo } from '../lib/format';
import { pushPermission, pushSupport, refreshPushSubscription, subscribeToPush, unsubscribeFromPush } from '../lib/push';
import { DomainsTab } from './DomainsTab';
import { biometricAvailable, clearLocalBiometric, enrollBiometric, hasLocalBiometric } from '../components/AppLock';
import type { Account, Summary, Settings, User } from '../types';

interface SessionItem {
  id: number;
  user_agent: string;
  created_at: string;
  expires_at: string;
}

interface Props {
  user: User;
  settings: Settings;
  summary: Summary | null;
  initialTab?: string | null;
  refreshTick: number;
  updateSettings: (patch: Record<string, any>) => Promise<void>;
  onAccountsChanged: () => void;
  onAddAccount: (domainId?: number) => void;
  onToast: (msg: string) => void;
}

type Tab = 'accounts' | 'domains' | 'notifications' | 'appearance' | 'signatures' | 'security' | 'about';

const VALID_TABS: Tab[] = ['accounts', 'domains', 'notifications', 'appearance', 'signatures', 'security', 'about'];

export function SettingsView({ user, settings, summary, initialTab, refreshTick, updateSettings, onAccountsChanged, onAddAccount, onToast }: Props) {
  const [tab, setTab] = useState<Tab>((VALID_TABS.includes(initialTab as Tab) ? initialTab : 'accounts') as Tab);
  useEffect(() => { if (initialTab && VALID_TABS.includes(initialTab as Tab)) setTab(initialTab as Tab); }, [initialTab]);

  const accounts = summary?.accounts || [];

  return (
    <div className="page settings-page">
      <div className="page-head"><div><h1>Settings</h1><p className="muted">Manage accounts, websites &amp; domains, notifications, appearance, signatures and security.</p></div></div>
      <div className="settings-tabs" role="tablist">
        {([['accounts', 'Accounts', 'envelope'], ['domains', 'Websites & Domains', 'globe'], ['notifications', 'Notifications', 'bell'], ['appearance', 'Appearance', 'settings'], ['signatures', 'Signatures', 'compose'], ['security', 'Security', 'shield'], ['about', 'About', 'help']] as [Tab, string, any][]).map(([id, label, icon]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={`settings-tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}><Icon name={icon} size={17} /> {label}</button>
        ))}
      </div>

      {tab === 'accounts' && <AccountsTab accounts={accounts} onAddAccount={() => onAddAccount()} onManageDomains={() => setTab('domains')} onAccountsChanged={onAccountsChanged} onToast={onToast} refreshTick={refreshTick} />}
      {tab === 'domains' && <DomainsTab refreshTick={refreshTick} onAddMailbox={(domainId) => onAddAccount(domainId)} onDomainsChanged={onAccountsChanged} onToast={onToast} />}
      {tab === 'notifications' && <NotificationsTab accounts={accounts} settings={settings} updateSettings={updateSettings} onAccountsChanged={onAccountsChanged} onToast={onToast} />}
      {tab === 'appearance' && <AppearanceTab user={user} settings={settings} updateSettings={updateSettings} onToast={onToast} />}
      {tab === 'signatures' && <SignaturesTab accounts={accounts} settings={settings} updateSettings={updateSettings} onAccountsChanged={onAccountsChanged} onToast={onToast} />}
      {tab === 'security' && <SecurityTab userEmail={user.email} onToast={onToast} />}
      {tab === 'about' && <AboutTab />}
    </div>
  );
}

// ---------------------------------------------------------------------------

function AccountsTab({ accounts, onAddAccount, onManageDomains, onAccountsChanged, onToast }: { accounts: Account[]; onAddAccount: () => void; onManageDomains: () => void; onAccountsChanged: () => void; onToast: (m: string) => void; refreshTick: number }) {
  const [busyId, setBusyId] = useState<number | null>(null);
  const [reconnectId, setReconnectId] = useState<number | null>(null);
  const [password, setPassword] = useState('');

  async function sync(acc: Account) {
    setBusyId(acc.id);
    try { await api(`/api/accounts/${acc.id}/sync`, { body: {} }); onToast(`Sync finished for ${acc.email}`); onAccountsChanged(); }
    catch (e) { onToast(errorMessage(e)); } finally { setBusyId(null); }
  }
  async function reconnect(acc: Account, withPassword: boolean) {
    setBusyId(acc.id);
    try {
      await api(`/api/accounts/${acc.id}/reconnect`, { body: withPassword ? { password } : {} });
      onToast(`Reconnected ${acc.email}. Synchronizing…`);
      setReconnectId(null); setPassword(''); onAccountsChanged();
    } catch (e) { onToast(errorMessage(e)); } finally { setBusyId(null); }
  }
  async function disconnect(acc: Account) {
    if (!window.confirm(`Disconnect ${acc.email}? Emails cached for this account are removed from Apna Gmail. Mail on the server is not touched.`)) return;
    setBusyId(acc.id);
    try { await api(`/api/accounts/${acc.id}`, { method: 'DELETE' }); onToast(`${acc.email} disconnected`); onAccountsChanged(); }
    catch (e) { onToast(errorMessage(e)); } finally { setBusyId(null); }
  }

  return (
    <div>
      <div className="settings-bar">
        <p className="muted">Connected mailboxes. Each account syncs separately and has its own folders, signature and status.</p>
        <div className="settings-bar-actions">
          <button className="btn btn-ghost" onClick={onManageDomains}><Icon name="globe" size={16} /> Websites &amp; Domains</button>
          <button className="btn btn-primary" onClick={onAddAccount}><Icon name="plus" size={16} /> Add professional email account</button>
        </div>
      </div>
      {accounts.length === 0 && <div className="info-box"><Icon name="envelope" size={18} /><div><strong>No mailboxes connected yet.</strong><p>Add your Hostinger Business Email with just your email address and password. Apna Gmail finds the IMAP and SMTP servers automatically.</p></div></div>}
      {accounts.map((acc) => {
        const statusTone = acc.status === 'connected' ? 'badge-green' : acc.status === 'error' ? 'badge-red' : 'badge-amber';
        const statusLabel = acc.status === 'connected' ? 'Connected' : acc.status === 'offline' ? 'Offline' : acc.status === 'error' ? 'Needs attention' : acc.status === 'disabled' ? 'Disconnected' : 'Connecting';
        return (
          <div className="account-card" key={acc.id}>
            <div className="account-card-head">
              <span className="acct-dot big" style={{ background: acc.color }} />
              <div className="account-card-title">
                <strong>{acc.email}</strong>
                <span className="tiny muted">{acc.displayName} · {acc.provider}{acc.domain ? ` · ${acc.domain}` : ''}</span>
              </div>
              <span className={`badge ${statusTone}`}>{statusLabel}</span>
            </div>
            <div className="account-grid tiny">
              <div><span className="muted">Incoming (IMAP)</span><strong>{acc.imapHost}:{acc.imapPort} · {acc.imapSecure ? 'SSL/TLS' : 'STARTTLS'}</strong></div>
              <div><span className="muted">Outgoing (SMTP)</span><strong>{acc.smtpHost}:{acc.smtpPort} · {acc.smtpSecure ? 'SSL/TLS' : 'STARTTLS'}</strong></div>
              <div><span className="muted">Last sync</span><strong>{acc.lastSyncAt ? timeAgo(acc.lastSyncAt) : 'Not yet'}</strong></div>
              <div><span className="muted">Password</span><strong><Icon name="shield" size={13} /> Encrypted at rest</strong></div>
            </div>
            {acc.statusMessage && <div className={`inline-alert ${acc.status === 'error' ? 'error' : ''}`}><Icon name="alert" size={15} /> {acc.statusMessage}</div>}
            {reconnectId === acc.id && (
              <div className="reconnect-box">
                <label className="field"><span>Mailbox password (leave empty to test the saved password)</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter password again if it changed" autoComplete="off" /></label>
                <div className="edit-actions">
                  <button className="btn btn-ghost btn-sm" onClick={() => { setReconnectId(null); setPassword(''); }}>Cancel</button>
                  <button className="btn btn-ghost btn-sm" disabled={busyId === acc.id} onClick={() => void reconnect(acc, false)}>Test saved password</button>
                  <button className="btn btn-primary btn-sm" disabled={busyId === acc.id || !password} onClick={() => void reconnect(acc, true)}>{busyId === acc.id ? <Spinner size={14} /> : <Icon name="check" size={15} />} Save password &amp; reconnect</button>
                </div>
              </div>
            )}
            <div className="account-actions">
              <button className="btn btn-ghost btn-sm" disabled={busyId === acc.id} onClick={() => void sync(acc)}>{busyId === acc.id ? <Spinner size={14} /> : <Icon name="refresh" size={15} />} Sync now</button>
              <button className="btn btn-ghost btn-sm" disabled={busyId === acc.id} onClick={() => { setReconnectId(reconnectId === acc.id ? null : acc.id); setPassword(''); }}><Icon name="link" size={15} /> Reconnect</button>
              <button className="btn btn-ghost btn-sm danger" disabled={busyId === acc.id} onClick={() => void disconnect(acc)}><Icon name="trash" size={15} /> Disconnect</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------

function NotificationsTab({ accounts, settings, updateSettings, onAccountsChanged, onToast }: { accounts: Account[]; settings: Settings; updateSettings: (p: Record<string, any>) => Promise<void>; onAccountsChanged: () => void; onToast: (m: string) => void }) {
  const [perm, setPerm] = useState<string>(pushPermission() as string);
  const [busy, setBusy] = useState(false);
  const [pushMsg, setPushMsg] = useState('');
  const support = useMemo(() => pushSupport(), []);

  async function updateAccountNotify(acc: Account, key: string, value: boolean) {
    const nextPrefs = { ...(acc.notifyPrefs || {}), [key]: value };
    try {
      await api(`/api/accounts/${acc.id}`, { method: 'PATCH', body: { notifyPrefs: nextPrefs } });
      onAccountsChanged();
      onToast(`Notification settings updated for ${acc.email}`);
    } catch (e) {
      onToast(errorMessage(e));
    }
  }

  const refreshSub = useCallback(async () => {
    try {
      const reg = await navigator.serviceWorker?.ready;
      const sub = await reg?.pushManager.getSubscription();
      if (sub && Notification.permission === 'granted') await refreshPushSubscription();
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { void refreshSub(); }, [refreshSub]);

  async function enable() {
    setBusy(true);
    setPushMsg('');
    try {
      const res = await subscribeToPush();
      setPushMsg(res.message);
      setPerm(pushPermission() as string);
      if (res.ok) onToast('Push notifications enabled on this device');
    } catch (e) { setPushMsg(errorMessage(e)); } finally { setBusy(false); }
  }
  async function disable() {
    setBusy(true);
    try { await unsubscribeFromPush(); setPushMsg('Push notifications are off on this device.'); onToast('Push notifications disabled'); }
    catch (e) { setPushMsg(errorMessage(e)); } finally { setBusy(false); }
  }
  async function test() {
    try { await api('/api/push/test', { body: {} }); onToast('Test notification sent. Check your notification center.'); }
    catch (e) { onToast(errorMessage(e)); }
  }

  const rows: [keyof Settings, string, string][] = [
    ['notifyNewMail', 'New email', 'Alerts when new mail arrives in an Inbox.'],
    ['notifyOtp', 'Verification codes (OTP)', 'Alerts when a verification code is detected. The code is hidden in notifications by default.'],
    ['notifyMeetings', 'Meeting suggestions and reminders', 'Alerts for detected meetings and reminders 20 minutes before confirmed meetings.'],
    ['notifyTasks', 'Tasks and deadlines', 'Alerts for task suggestions and confirmed tasks due within 24 hours.'],
    ['notifyFailures', 'Delivery and sync problems', 'Alerts when sending, sync or a mail action fails.'],
  ];

  return (
    <div>
      <div className="settings-card">
        <h3>Push notifications on this device</h3>
        <p className="muted">Apna Gmail asks for notification permission only when you press the button below. It needs permission to show new mail, verification codes, meeting reminders and task deadlines on this device, even when the app is in the background.</p>
        <div className="push-row">
          <span className={`badge ${perm === 'granted' ? 'badge-green' : perm === 'denied' ? 'badge-red' : 'badge-amber'}`}>
            {perm === 'granted' ? 'Permission granted' : perm === 'denied' ? 'Permission blocked in browser settings' : perm === 'unsupported' ? 'Not supported here' : 'Permission not granted yet'}
          </span>
          {perm === 'granted' ? (
            <>
              <button className="btn btn-ghost btn-sm" onClick={() => void test()}><Icon name="bell" size={15} /> Send test notification</button>
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void disable()}>Unsubscribe this device</button>
            </>
          ) : (
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void enable()}>{busy ? <Spinner size={14} /> : <Icon name="bell" size={15} />} Enable notifications on this device</button>
          )}
        </div>
        {support === 'needs-install' && <div className="inline-alert"><Icon name="help" size={15} /> On iPhone and iPad, notifications work only after you add Apna Gmail to the Home Screen (Share → Add to Home Screen) and open it from the icon. iOS also limits background syncing; in-app notifications and pull-to-refresh always work.</div>}
        {support === 'insecure' && <div className="inline-alert"><Icon name="alert" size={15} /> Push notifications need a secure connection (HTTPS or localhost).</div>}
        {support === 'unsupported' && <div className="inline-alert"><Icon name="alert" size={15} /> This browser does not support Web Push. In-app notification center and desktop notifications work while the app is open.</div>}
        {pushMsg && <div className="inline-alert"><Icon name="bell" size={15} /> {pushMsg}</div>}
        <p className="tiny muted">On Android, install Apna Gmail from the browser menu (Install app / Add to Home screen) for app-like notifications. On desktop Chrome, Edge, Firefox and Safari 16+ support Web Push.</p>
      </div>

      <div className="settings-card">
        <h3>What you get notified about</h3>
        {rows.map(([key, label, desc]) => (
          <div className="setting-row" key={key}>
            <div><strong>{label}</strong><p className="tiny muted">{desc}</p></div>
            <Toggle checked={settings[key] !== false} onChange={(v) => void updateSettings({ [key]: v })} label={label} />
          </div>
        ))}
        <div className="setting-row">
          <div><strong>Show verification codes in inbox previews</strong><p className="tiny muted">When off, codes are only shown inside the email and the Verification codes view.</p></div>
          <Toggle checked={settings.otpPreviews !== false} onChange={(v) => void updateSettings({ otpPreviews: v })} label="OTP previews" />
        </div>
        <div className="setting-row">
          <div><strong>Show the code inside notifications</strong><p className="tiny muted">Off by default. Turn on only if you want the code text in notification previews on your lock screen.</p></div>
          <Toggle checked={!!settings.otpInNotifications} onChange={(v) => void updateSettings({ otpInNotifications: v })} label="OTP in notifications" />
        </div>
      </div>

      {accounts.length > 0 && (
        <div className="settings-card">
          <h3>Per-mailbox notification preferences</h3>
          <p className="muted">Mute or customize alerts for individual connected mailboxes. Global toggles above still apply.</p>
          {accounts.map((acc) => {
            const prefs = acc.notifyPrefs || {};
            return (
              <div className="setting-row mailbox-notify-row" key={acc.id}>
                <div>
                  <strong className="mailbox-notify-title"><span className="acct-dot" style={{ background: acc.color }} /> {acc.email}</strong>
                  <p className="tiny muted">{acc.provider}{acc.domain ? ` · ${acc.domain}` : ''}</p>
                </div>
                <div className="mailbox-notify-toggles">
                  <label className="checkbox-line tiny"><input type="checkbox" checked={prefs.notifyNewMail !== false && !prefs.muted} onChange={(e) => void updateAccountNotify(acc, 'notifyNewMail', e.target.checked)} /> New mail</label>
                  <label className="checkbox-line tiny"><input type="checkbox" checked={prefs.notifyOtp !== false} onChange={(e) => void updateAccountNotify(acc, 'notifyOtp', e.target.checked)} /> OTP</label>
                  <label className="checkbox-line tiny"><input type="checkbox" checked={prefs.notifyMeetings !== false} onChange={(e) => void updateAccountNotify(acc, 'notifyMeetings', e.target.checked)} /> Meetings</label>
                  <label className="checkbox-line tiny"><input type="checkbox" checked={prefs.notifyTasks !== false} onChange={(e) => void updateAccountNotify(acc, 'notifyTasks', e.target.checked)} /> Tasks</label>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function AppearanceTab({ user, settings, updateSettings, onToast }: { user: User; settings: Settings; updateSettings: (p: Record<string, any>) => Promise<void>; onToast: (m: string) => void }) {
  const zones = useMemo(() => {
    try { const fn = (Intl as any).supportedValuesOf; const list: string[] = fn ? fn('timeZone') : []; return list.includes(user.timezone) ? list : [user.timezone, ...list]; }
    catch { return [user.timezone, 'UTC']; }
  }, [user.timezone]);
  const [name, setName] = useState(user.name);
  const [swipeRight, setSwipeRight] = useState(() => localStorage.getItem('apna_swipe_right') || 'archive');
  const [swipeLeft, setSwipeLeft] = useState(() => localStorage.getItem('apna_swipe_left') || 'trash');
  const [rules, setRules] = useState<{ id: number; matchType: string; matchValue: string; actionType: string }[]>([]);
  useEffect(() => { api<{ rules: any[] }>('/api/rules').then((r) => setRules(r.rules || [])).catch(() => {}); }, []);

  return (
    <div>
      <div className="settings-card">
        <h3>Profile</h3>
        <div className="edit-row">
          <label>Your name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></label>
          <label>Time zone
            <select value={user.timezone} onChange={(e) => void updateSettings({ timezone: e.target.value }).then(() => onToast('Time zone saved'))}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </label>
        </div>
        <p className="tiny muted">Relative dates in emails ("tomorrow at 3 PM") are resolved in this time zone. Meeting times you confirm are stored with their own time zone.</p>
        <button className="btn btn-primary btn-sm" onClick={() => void updateSettings({ name }).then(() => onToast('Name saved'))}><Icon name="check" size={15} /> Save profile</button>
      </div>
      <div className="settings-card">
        <h3>Look and feel</h3>
        <div className="setting-row">
          <div><strong>Theme</strong><p className="tiny muted">Light, dark, or follow your system setting.</p></div>
          <select value={settings.theme} onChange={(e) => void updateSettings({ theme: e.target.value })} aria-label="Theme">
            <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Inbox layout</strong><p className="tiny muted">List view shows more emails. Grid view shows compact cards. You can also switch in the inbox toolbar.</p></div>
          <select value={settings.viewMode} onChange={(e) => void updateSettings({ viewMode: e.target.value })} aria-label="Default view">
            <option value="list">List</option><option value="grid">Grid</option>
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Emails per page</strong><p className="tiny muted">Loaded at once, then more load as you scroll.</p></div>
          <select value={settings.pageSize} onChange={(e) => void updateSettings({ pageSize: Number(e.target.value) })} aria-label="Page size">
            {[25, 50, 75, 100].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Swipe right action (mobile)</strong><p className="tiny muted">Choose what happens when you slide an email right.</p></div>
          <select value={swipeRight} onChange={(e) => { setSwipeRight(e.target.value); try { localStorage.setItem('apna_swipe_right', e.target.value); } catch {} window.dispatchEvent(new Event('apna-swipe-changed')); onToast('Swipe right updated'); }} aria-label="Swipe right action">
            <option value="archive">Archive</option><option value="trash">Trash</option><option value="read">Mark read/unread</option><option value="star">Star</option>
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Swipe left action (mobile)</strong><p className="tiny muted">Choose what happens when you slide an email left.</p></div>
          <select value={swipeLeft} onChange={(e) => { setSwipeLeft(e.target.value); try { localStorage.setItem('apna_swipe_left', e.target.value); } catch {} window.dispatchEvent(new Event('apna-swipe-changed')); onToast('Swipe left updated'); }} aria-label="Swipe left action">
            <option value="trash">Trash</option><option value="archive">Archive</option><option value="read">Mark read/unread</option><option value="star">Star</option>
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Undo send delay</strong><p className="tiny muted">Seconds to cancel a send before it leaves your outbox. Set to 0 to send immediately.</p></div>
          <select value={settings.undoSeconds} onChange={(e) => void updateSettings({ undoSeconds: Number(e.target.value) })} aria-label="Undo send delay">
            <option value={0}>Off</option><option value={5}>5 seconds</option><option value={8}>8 seconds</option><option value={15}>15 seconds</option><option value={30}>30 seconds</option>
          </select>
        </div>
        <div className="setting-row">
          <div><strong>Load external images automatically</strong><p className="tiny muted">Off by default to prevent sender tracking pixels from disclosing your IP address and open times.</p></div>
          <Toggle checked={settings.loadRemoteImages === true} onChange={(v) => void updateSettings({ loadRemoteImages: v })} label="Load external images automatically" />
        </div>
      </div>
      <div className="settings-card">
        <h3>Auto-Rules</h3>
        <p className="muted">Automatically organize incoming emails. Create rules in 1 tap using the <strong>Rule</strong> button inside any email.</p>
        {rules.length === 0 ? (
          <p className="tiny muted">No auto-rules created yet.</p>
        ) : rules.map((r) => (
          <div className="setting-row" key={r.id}>
            <div>
              <strong>{r.matchType}: {r.matchValue}</strong>
              <p className="tiny muted">Action: {r.actionType}</p>
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={async () => {
                await api(`/api/rules/${r.id}`, { method: 'DELETE' });
                setRules((prev) => prev.filter((x) => x.id !== r.id));
                onToast('Rule deleted');
              }}
            >Delete</button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function SignaturesTab({ accounts, settings, updateSettings, onAccountsChanged, onToast }: { accounts: Account[]; settings: Settings; updateSettings: (p: Record<string, any>) => Promise<void>; onAccountsChanged: () => void; onToast: (m: string) => void }) {
  const [globalSig, setGlobalSig] = useState(settings.signatureHtml || '');
  const [perAccount, setPerAccount] = useState<Record<number, { displayName: string; signatureHtml: string }>>({});
  const [busy, setBusy] = useState<number | null>(null);
  useEffect(() => {
    const next: Record<number, { displayName: string; signatureHtml: string }> = {};
    for (const a of accounts) next[a.id] = { displayName: a.displayName, signatureHtml: a.signatureHtml };
    setPerAccount(next);
  }, [accounts]);

  async function saveAccount(acc: Account) {
    const v = perAccount[acc.id];
    if (!v) return;
    setBusy(acc.id);
    try {
      await api(`/api/accounts/${acc.id}`, { method: 'PATCH', body: { displayName: v.displayName, signatureHtml: v.signatureHtml } });
      onToast(`Saved for ${acc.email}`);
      onAccountsChanged();
    } catch (e) { onToast(errorMessage(e)); } finally { setBusy(null); }
  }

  return (
    <div>
      <div className="settings-card">
        <h3>Account signatures</h3>
        <p className="muted">Each account has its own signature. It is added when you start a new message from that account.</p>
        {accounts.length === 0 && <p className="muted">Add a mail account first.</p>}
        {accounts.map((acc) => (
          <div className="signature-card" key={acc.id}>
            <div className="account-card-head">
              <span className="acct-dot big" style={{ background: acc.color }} />
              <div className="account-card-title"><strong>{acc.email}</strong><span className="tiny muted">{acc.provider}</span></div>
            </div>
            <div className="edit-row">
              <label>Display name (From name)<input value={perAccount[acc.id]?.displayName || ''} onChange={(e) => setPerAccount({ ...perAccount, [acc.id]: { ...(perAccount[acc.id] || { displayName: '', signatureHtml: '' }), displayName: e.target.value } })} maxLength={120} /></label>
            </div>
            <label className="field"><span>Signature (HTML allowed — basic formatting and links are kept, scripts are removed)</span>
              <textarea rows={5} value={perAccount[acc.id]?.signatureHtml || ''} onChange={(e) => setPerAccount({ ...perAccount, [acc.id]: { ...(perAccount[acc.id] || { displayName: '', signatureHtml: '' }), signatureHtml: e.target.value } })} placeholder="<p>Best regards,<br>Your Name<br>Company</p>" />
            </label>
            <button className="btn btn-primary btn-sm" disabled={busy === acc.id} onClick={() => void saveAccount(acc)}>{busy === acc.id ? <Spinner size={14} /> : <Icon name="check" size={15} />} Save signature</button>
          </div>
        ))}
      </div>
      <div className="settings-card">
        <h3>Default signature</h3>
        <p className="muted">Used as the starting point when you add a new account.</p>
        <textarea rows={4} value={globalSig} onChange={(e) => setGlobalSig(e.target.value)} placeholder="<p>Best regards,<br>Your Name</p>" />
        <button className="btn btn-ghost btn-sm" onClick={() => void updateSettings({ signatureHtml: globalSig }).then(() => onToast('Default signature saved'))}><Icon name="check" size={15} /> Save default signature</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function SecurityTab({ userEmail, onToast }: { userEmail: string; onToast: (m: string) => void }) {
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [currentId, setCurrentId] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);
  const [pwMsg, setPwMsg] = useState('');
  const [lockEnabled, setLockEnabled] = useState(false);
  const [lockAutoMin, setLockAutoMin] = useState(15);
  const [pinInput, setPinInput] = useState('');
  const [lockBusy, setLockBusy] = useState(false);
  const [bioEnrolled, setBioEnrolled] = useState(false);
  const load = useCallback(async () => {
    try {
      const [r, l] = await Promise.all([
        api('/api/sessions'),
        api<{ enabled: boolean; autoMinutes: number }>('/api/lock/status').catch(() => ({ enabled: false, autoMinutes: 15 })),
      ]);
      setSessions(r.sessions); setCurrentId(r.currentSessionId);
      setLockEnabled(l.enabled); setLockAutoMin(l.autoMinutes);
      setBioEnrolled(hasLocalBiometric());
    } catch (e) { onToast(errorMessage(e)); } finally { setLoading(false); }
  }, [onToast]);

  async function savePinLock(e: React.FormEvent) {
    e.preventDefault();
    if (!/^\d{4,6}$/.test(pinInput)) { onToast('PIN must be 4 to 6 digits.'); return; }
    setLockBusy(true);
    try {
      await api('/api/lock/setup', { body: { pin: pinInput, autoMinutes: lockAutoMin } });
      setLockEnabled(true); setPinInput('');
      onToast('App Lock PIN enabled');
    } catch (err) { onToast(errorMessage(err)); } finally { setLockBusy(false); }
  }

  async function disablePinLock() {
    setLockBusy(true);
    try {
      await api('/api/lock/disable', { body: {} });
      clearLocalBiometric();
      setLockEnabled(false); setBioEnrolled(false);
      onToast('App Lock turned off');
    } catch (err) { onToast(errorMessage(err)); } finally { setLockBusy(false); }
  }

  async function toggleBiometric() {
    if (bioEnrolled) { clearLocalBiometric(); setBioEnrolled(false); onToast('Biometric unlock removed on this device'); return; }
    try {
      const ok = await enrollBiometric(userEmail);
      if (ok) { setBioEnrolled(true); onToast('Face ID / Touch ID enabled on this device'); }
    } catch { onToast('Could not enable biometric unlock on this device.'); }
  }
  useEffect(() => { void load(); }, [load]);
  async function revoke(id: number) {
    try { await api(`/api/sessions/${id}`, { method: 'DELETE' }); onToast('Session signed out'); await load(); } catch (e) { onToast(errorMessage(e)); }
  }
  async function submitPassword(e: React.FormEvent) {
    e.preventDefault();
    setPwMsg('');
    if (newPw.length < 8) { setPwMsg('New password must have at least 8 characters.'); return; }
    setPwBusy(true);
    try {
      await api('/api/auth/change-password', { body: { currentPassword: curPw, newPassword: newPw } });
      setCurPw(''); setNewPw('');
      onToast('Password changed. Other devices were signed out.');
      await load();
    } catch (err) {
      setPwMsg(errorMessage(err));
    } finally {
      setPwBusy(false);
    }
  }
  return (
    <div>
      <div className="settings-card">
        <h3>App Lock (PIN &amp; Face ID / Touch ID)</h3>
        <p className="muted">Protect your inbox on shared phones or laptops with a server-verified 4–6 digit PIN and optional biometric unlock.</p>
        <form onSubmit={savePinLock}>
          <div className="edit-row">
            <label className="field"><span>{lockEnabled ? 'Change PIN (4–6 digits)' : 'Set PIN (4–6 digits)'}</span><input type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} value={pinInput} onChange={(e) => setPinInput(e.target.value.replace(/\D/g, ''))} placeholder="••••" autoComplete="off" /></label>
            <label className="field"><span>Auto-lock after inactivity</span>
              <select value={lockAutoMin} onChange={(e) => setLockAutoMin(Number(e.target.value))}>
                <option value={5}>5 minutes</option>
                <option value={15}>15 minutes</option>
                <option value={30}>30 minutes</option>
                <option value={60}>1 hour</option>
              </select>
            </label>
          </div>
          <div className="settings-bar-actions" style={{ marginTop: 10 }}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={lockBusy || pinInput.length < 4}>
              <Icon name="lock" size={14} /> {lockEnabled ? 'Update PIN' : 'Enable App Lock'}
            </button>
            {lockEnabled && biometricAvailable() && (
              <button type="button" className="btn btn-outline btn-sm" onClick={() => void toggleBiometric()}>
                <Icon name="fingerprint" size={15} /> {bioEnrolled ? 'Remove Face ID / Touch ID' : 'Enable Face ID / Touch ID'}
              </button>
            )}
            {lockEnabled && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={lockBusy} onClick={() => void disablePinLock()}>Disable</button>
            )}
          </div>
        </form>
      </div>
      <div className="settings-card">
        <h3>Change app password</h3>
        <p className="muted">Changes your Apna Gmail login password and signs out all other active devices. Your mailbox passwords remain encrypted separately.</p>
        <form onSubmit={submitPassword}>
          <div className="edit-row">
            <label className="field"><span>Current password</span><input type="password" value={curPw} onChange={(e) => setCurPw(e.target.value)} autoComplete="current-password" required /></label>
            <label className="field"><span>New password</span><input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="At least 8 characters" autoComplete="new-password" required /></label>
          </div>
          {pwMsg && <div className="form-error" role="alert"><Icon name="alert" size={15} /> {pwMsg}</div>}
          <button type="submit" className="btn btn-primary btn-sm" disabled={pwBusy || !curPw || !newPw}>
            {pwBusy ? <Spinner size={14} /> : <Icon name="shield" size={15} />} Update password
          </button>
        </form>
      </div>
      <div className="settings-card">
        <h3>Signed-in devices</h3>
        <p className="muted">Sessions last 30 days and renew while you use the app. Sign out of a device you no longer use.</p>
        {loading ? <Spinner /> : sessions.map((s) => (
          <div className="setting-row" key={s.id}>
            <div>
              <strong>{s.user_agent ? s.user_agent.slice(0, 80) : 'Unknown device'} {s.id === currentId && <span className="badge badge-green">This device</span>}</strong>
              <p className="tiny muted">Signed in {fullDateTime(s.created_at)} · expires {fullDateTime(s.expires_at)}</p>
            </div>
            {s.id !== currentId && <button className="btn btn-ghost btn-sm" onClick={() => void revoke(s.id)}>Sign out</button>}
          </div>
        ))}
      </div>
      <div className="settings-card">
        <h3>How Apna Gmail protects your mail</h3>
        <ul className="check-list">
          <li><Icon name="check" size={15} /> Mailbox passwords are encrypted with AES-256-GCM on the server and are never sent to the browser.</li>
          <li><Icon name="check" size={15} /> IMAP and SMTP connections use TLS. Login sessions use signed, HTTP-only cookies with CSRF protection on every change.</li>
          <li><Icon name="check" size={15} /> Email HTML is cleaned on the server to remove scripts and unsafe content before display.</li>
          <li><Icon name="check" size={15} /> Every account and email request checks that the mailbox belongs to the signed-in user.</li>
          <li><Icon name="check" size={15} /> Sensitive actions (sign-in, account connect, sends, deletions, session revokes) are written to the audit log.</li>
          <li><Icon name="check" size={15} /> Verification codes are never forwarded. Code text is hidden in notifications unless you turn it on.</li>
        </ul>
      </div>
    </div>
  );
}

function AboutTab() {
  return (
    <div>
      <div className="settings-card">
        <h3>Apna Gmail</h3>
        <p className="muted">A standalone professional email client for Hostinger Business Email and other IMAP/SMTP mailboxes. Your mail lives on your mail provider; Apna Gmail syncs with it directly.</p>
        <ul className="check-list">
          <li><Icon name="check" size={15} /> Real IMAP sync with IDLE push and a polling fallback; real SMTP sending with a 465 → 587 fallback.</li>
          <li><Icon name="check" size={15} /> Automatic OTP detection with one-click copy, shown right in the inbox without opening the email.</li>
          <li><Icon name="check" size={15} /> Meeting and task suggestions from rule-based extraction, with an optional OpenAI-compatible AI provider (set <code>AI_API_KEY</code> on the server). Suggestions are never auto-confirmed and no invitations are ever sent.</li>
          <li><Icon name="check" size={15} /> Smart categories, labels, contacts, tasks, meetings, scheduled send, drafts, snooze, multiple accounts and unified inbox.</li>
          <li><Icon name="check" size={15} /> Installable PWA for desktop, Android and iOS with push notifications where the platform supports them.</li>
        </ul>
      </div>
      <div className="settings-card">
        <h3>Keyboard shortcuts</h3>
        <div className="shortcut-grid">
          {[['c', 'Compose'], ['/', 'Search'], ['j / k', 'Next / previous email'], ['Enter', 'Open conversation'], ['x', 'Select email'], ['e', 'Archive'], ['#', 'Delete'], ['s', 'Star'], ['u', 'Back to list'], ['r', 'Reply'], ['f', 'Forward'], ['?', 'Show shortcuts']].map(([k, d]) => (
            <div key={k}><kbd>{k}</kbd><span>{d}</span></div>
          ))}
        </div>
      </div>
    </div>
  );
}
