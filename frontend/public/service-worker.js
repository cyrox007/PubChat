const SHELL_CACHE = 'pubchat-shell-v3';
const RUNTIME_CACHE = 'pubchat-runtime-v3';
const OFFLINE_URL = '/offline.html';
const STATIC_DESTINATIONS = new Set(['script', 'style', 'font', 'image']);
const isStaticAsset = (request, url) => (
  STATIC_DESTINATIONS.has(request.destination)
  && !url.search && !request.headers.has('authorization')
  && /^\/assets\/[A-Za-z0-9_./-]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(url.pathname)
);
const isAppNavigation = (url) => (
  ['/', '/login', '/registration', '/messenger', '/profile', '/people', '/friends', '/invitations', '/notifications', '/safety', '/settings/devices', '/safety/restricted', '/persona-style', '/achievements'].includes(url.pathname)
  || /^\/profile\/[^/]+$/.test(url.pathname)
  || /^\/spaces\/[^/]+(?:\/(?:community|life|support|moderation))?$/.test(url.pathname)
);
const exactSpaceReplyPath = /^\/spaces\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\?reply=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safePushUrl = (value) => {
  // Only current first-party notification contracts are navigable. A legacy
  // room-only notification must not auto-join a Space after access is revoked.
  if (value === '/messenger' || value === '/notifications') return value;
  if (typeof value !== 'string') return '/messenger';
  if (exactSpaceReplyPath.test(value)) return value;
  return value.startsWith('/spaces/') ? '/notifications' : '/messenger';
};
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    // A misconfigured static server may return the SPA index for a missing
    // file. Never cache that response as the neutral offline screen.
    const response = await fetch(new URL(OFFLINE_URL, self.location.origin), {
      credentials: 'omit', cache: 'no-store', redirect: 'error',
    });
    const text = await response.text();
    if (!response.ok || response.redirected
      || !response.headers.get('content-type')?.includes('text/html')
      || !text.includes('data-pubchat-offline="v1"')) {
      throw new Error('Public offline document is unavailable');
    }
    try {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(OFFLINE_URL, new Response(text, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }));
    } catch { /* Offline storage must not prevent a repaired worker activating. */ }
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith('pubchat-') && ![SHELL_CACHE, RUNTIME_CACHE].includes(key))
    .map(key => caches.delete(key)))).catch(() => undefined).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never store a navigation response (including a login or personalized page).
  // Only known SPA routes can use the dedicated neutral offline document.
  if (request.mode === 'navigate') {
    if (!isAppNavigation(url)) return;
    event.respondWith(fetch(request, { cache: 'no-store' }).catch(async () => {
      const offline = await caches.match(OFFLINE_URL, { cacheName: SHELL_CACHE });
      return offline ? new Response(await offline.text(), {
        status: 503,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      }) : Response.error();
    }));
    return;
  }
  if (!isStaticAsset(request, url)) return;
  event.respondWith((async () => {
    // CacheStorage can reject in an existing browser profile even when the
    // origin and network are healthy. A cache read is only an optimization;
    // never turn that failure into a failed script, stylesheet or image load.
    let cache;
    try {
      cache = await caches.open(RUNTIME_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
    } catch { /* Continue to the real network response. */ }
    const response = await fetch(request);
    const policy = response.headers.get('cache-control') || '';
    const contentType = response.headers.get('content-type') || '';
    if (cache && response.ok && !response.redirected && !/private|no-store/i.test(policy)
      && !contentType.includes('text/html')) {
      try {
        await cache.put(request, response.clone());
        const keys = await cache.keys();
        await Promise.all(keys.slice(0, Math.max(0, keys.length - 96)).map(key => cache.delete(key)));
      } catch { /* Offline optimization must not block a live network response. */ }
    }
    return response;
  })());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }

  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim().slice(0, 120)
    : 'PubChat';
  const body = typeof payload.body === 'string' && payload.body.trim()
    ? payload.body.trim().slice(0, 220)
    : 'У вас есть новое уведомление.';
  const tag = typeof payload.tag === 'string' && payload.tag.trim()
    ? payload.tag.trim().slice(0, 120)
    : 'pubchat-notification';

  event.waitUntil((async () => {
    // A websocket can stay connected in a minimized tab. Show OS alerts when
    // backgrounded, but avoid duplicating the in-app sound while focused.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const viewingApp = windows.some((client) => (
      new URL(client.url).origin === self.location.origin
      && client.focused === true
      && client.visibilityState === 'visible'
    ));
    if (viewingApp) {
      // The focused tab is responsible for an in-app notice; notify it even
      // when its realtime socket has temporarily disconnected. Forward only
      // the generic event type and Space UID, never peer or message content.
      await Promise.all(windows
        .filter((client) => new URL(client.url).origin === self.location.origin
          && client.focused === true && client.visibilityState === 'visible')
        .map((client) => client.postMessage({
          type: 'pubchat:push-received',
          eventType: payload.type,
          roomUid: payload.room_uid || null,
        })));
      return;
    }
    await self.registration.showNotification(title, {
      body,
      tag,
      renotify: false,
      icon: '/favicons/android-chrome-192x192.png',
      badge: '/favicons/favicon-32x32.png',
      data: { url: safePushUrl(payload.url) },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = safePushUrl(event.notification?.data?.url);
  const targetUrl = new URL(path, self.location.origin).href;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      try {
        await existing.focus();
        if ('navigate' in existing && await existing.navigate(targetUrl)) return;
      } catch { /* The selected window may have disappeared meanwhile. */ }
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl);
  })());
});
