// Service worker: makes the site installable, shows the app's notifications and keeps the page for a start without signal.
// The page holds no data (the data comes from /api and from the phone's own copy), so a kept copy never shows another day's numbers.
const PAGE = 'page-v1';

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(PAGE).then((c) => c.add('/')).catch(() => { /* not signed in yet: the first visit keeps it */ }));
});
self.addEventListener('activate', (e) => e.waitUntil(Promise.all([self.clients.claim(), caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== PAGE).map((k) => caches.delete(k))))])));

// Online the page comes from the network, as always. Only a page that really arrived (no sign-in redirect, no ?push= or ?tab= variant) is kept.
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.mode !== 'navigate' || r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.pathname !== '/') return;
  e.respondWith(fetch(r).then((res) => {
    if (res.ok && res.type === 'basic' && !res.redirected && !u.search) { const copy = res.clone(); e.waitUntil(caches.open(PAGE).then((c) => c.put('/', copy))); }
    return res;
  }).catch(() => caches.match('/').then((hit) => hit || Response.error())));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Cashflow', {
    body: d.body || '', icon: '/icon-192.png', badge: '/badge-96.png', tag: d.tag || undefined, renotify: !!d.tag,
    data: { url: typeof d.url === 'string' && /^\/(?!\/)/.test(d.url) ? d.url : '/' }, // only this site's own paths
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.openWindow(new URL(e.notification.data.url, self.location.origin).href));
});
