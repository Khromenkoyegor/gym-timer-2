// Програма відкривається без інтернету. Спершу пробуємо мережу, щоб оновлення приходили самі,
// а якщо вона мовчить понад 2,5 с, беремо збережену копію.
const CACHE = 'zal-v1';
const SHELL = ['./', 'app.js', 'style.css', 'manifest.webmanifest', 'fonts/golos-cyr.woff2', 'fonts/golos-lat.woff2', 'fonts/sofia-num.woff2', 'icons/180.png', 'icons/192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('zal-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const { request } = e;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  const network = fetch(request, { cache: 'no-cache' }).then(async res => {
    if (res.ok) await (await caches.open(CACHE)).put(request, res.clone());
    return res;
  });
  const slow = new Promise((_, no) => setTimeout(no, 2500));
  e.waitUntil(network.catch(() => {}));
  e.respondWith(Promise.race([network, slow]).catch(async () =>
    await caches.match(request, { ignoreSearch: true })
    || (request.mode === 'navigate' && await caches.match('./'))
    || network));
});
