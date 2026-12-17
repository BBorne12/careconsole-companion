// Installing the site as an app, and daily reminder notifications (Web Push).
// Same approach as ClassClaim: Chrome and Edge (Android, Windows, Mac) hand us an install prompt, caught early
// in boot.js; iPhone and iPad install from Safari's Share menu, so they get short steps instead. On iPhone,
// notifications only work once the app is on the Home Screen (iOS 16.4 and later).

export const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isAndroid = () => /android/i.test(navigator.userAgent);

/** Where the install steps should point: 'ios-safari' | 'ios-other' | 'android' | 'desktop-chromium' | 'mac-safari' | 'firefox' | 'other' */
export function platform() {
  const ua = navigator.userAgent;
  if (isIOS()) return /crios|fxios|edgios/i.test(ua) ? 'ios-other' : 'ios-safari';
  if (isAndroid()) return 'android';
  if (/firefox/i.test(ua)) return 'firefox';
  if (/edg\/|chrome\//i.test(ua)) return 'desktop-chromium';
  if (/safari/i.test(ua) && /mac/i.test(ua)) return 'mac-safari';
  return 'other';
}

export function deviceName() {
  const ua = navigator.userAgent;
  if (isIOS()) return /iphone/i.test(ua) ? 'iPhone' : 'iPad';
  if (isAndroid()) return 'Android';
  if (/windows/i.test(ua)) return 'Windows';
  if (/mac/i.test(ua)) return 'Mac';
  return 'Browser';
}

// ---------------------------------------------------------------- install

const installListeners = new Set();
const changed = () => installListeners.forEach((f) => f());
window.addEventListener('cc-install-ready', changed);
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.__installEvt = e;
  changed();
});
window.addEventListener('appinstalled', () => {
  window.__installEvt = null;
  changed();
});

export const install = {
  /** The browser offered a one-tap install (Chrome/Edge). */
  ready: () => !!window.__installEvt,
  onChange(f) {
    installListeners.add(f);
    return () => installListeners.delete(f);
  },
  /** Show the browser's install prompt. Resolves 'accepted' | 'dismissed' | 'unavailable'. */
  async prompt() {
    const e = window.__installEvt;
    if (!e) return 'unavailable';
    window.__installEvt = null;
    e.prompt();
    const choice = await e.userChoice.catch(() => null);
    changed();
    return choice?.outcome ?? 'dismissed';
  },
};

// ---------------------------------------------------------------- reminders (push)

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** 'needs-install' (iPhone, not on Home Screen yet) | 'unsupported' | 'denied' | 'ok' */
export function pushAvailability() {
  if (isIOS() && !isInstalled()) return 'needs-install';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return 'ok';
}

const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const keyText = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** This device's current push subscription, if it has one and permission is still granted. */
export async function currentSubscription() {
  if (!pushSupported() || Notification.permission !== 'granted') return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** Ask permission (call from a tap) and subscribe with the server's key. Throws an Error with a patient-facing message. */
export async function subscribe(publicKey) {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    throw new Error(perm === 'denied'
      ? 'Notifications are blocked for this site. Allow them in your phone or browser settings, then try again.'
      : 'Notifications weren’t turned on.');
  }
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub?.options?.applicationServerKey && keyText(sub.options.applicationServerKey) !== publicKey) {
    await sub.unsubscribe(); // made for an older key
    sub = null;
  }
  return sub ?? reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
}
