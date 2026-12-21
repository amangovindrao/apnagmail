import { api } from '../api';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export type PushSupport = 'supported' | 'needs-install' | 'insecure' | 'unsupported';

export function pushSupport(): PushSupport {
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    // iOS Safari exposes Web Push only in installed home-screen apps.
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (ios) return 'needs-install';
    return 'unsupported';
  }
  if (!window.isSecureContext) return 'insecure';
  return 'supported';
}

export async function getRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  try {
    return await navigator.serviceWorker.ready;
  } catch {
    return null;
  }
}

export async function subscribeToPush(): Promise<{ ok: boolean; message: string }> {
  const support = pushSupport();
  if (support !== 'supported') {
    return {
      ok: false,
      message: support === 'needs-install'
        ? 'On iPhone and iPad, add Apna Gmail to the Home Screen first, then enable notifications from inside the installed app.'
        : support === 'insecure'
          ? 'Push notifications need HTTPS (or localhost). Open the app over HTTPS to enable them.'
          : 'This browser does not support push notifications. In-app notifications still work.',
    };
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return { ok: false, message: 'Notification permission was not granted.' };
  const reg = await getRegistration();
  if (!reg) return { ok: false, message: 'The service worker is not active yet. Reload the page and try again.' };
  const { publicKey } = await api<{ publicKey: string }>('/api/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource });
  }
  const json = sub.toJSON();
  await api('/api/push/subscribe', { body: { subscription: { endpoint: json.endpoint, keys: json.keys } } });
  return { ok: true, message: 'Push notifications are enabled on this device.' };
}

/** Silently refreshes the server-side subscription when permission was already granted. */
export async function refreshPushSubscription(): Promise<void> {
  try {
    if (pushSupport() !== 'supported') return;
    if (Notification.permission !== 'granted') return;
    const reg = await getRegistration();
    if (!reg) return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await api<{ publicKey: string }>('/api/push/key');
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource });
    }
    const json = sub.toJSON();
    await api('/api/push/subscribe', { body: { subscription: { endpoint: json.endpoint, keys: json.keys } } });
  } catch { /* silent */ }
}

export async function unsubscribeFromPush(): Promise<void> {
  try {
    const reg = await getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) {
      await api('/api/push/unsubscribe', { body: { endpoint: sub.endpoint } });
      await sub.unsubscribe();
    }
  } catch { /* ignore */ }
}

export function pushPermission(): NotificationPermission | 'unsupported' {
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}
