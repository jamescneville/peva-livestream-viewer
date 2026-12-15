importScripts('db.js');
const CACHE = 'peva-shell-v2';
const SHELL = ['./', 'index.html', 'styles.css', 'app.js', 'db.js', 'manifest.webmanifest',
  'vendor/hls.min.js', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/logo.png', 'icons/logo-wide.jpg'];
const BASE = new URL(self.registration.scope).pathname;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Local playback of saved/captured blocks: /local/<id>/index.m3u8 and /local/<id>/<n>.ts
async function serveLocal(path) {
  const m = path.slice(BASE.length).match(/^local\/([^/]+)\/(index\.m3u8|(\d+)\.ts)$/);
  if (!m) return new Response('bad request', { status: 400 });
  const id = decodeURIComponent(m[1]);
  const meta = await PevaDB.get('saved', id);
  if (!meta) return new Response('not found', { status: 404 });
  if (m[2] === 'index.m3u8') {
    const d = meta.durations || [];
    const target = Math.ceil(Math.max(12, ...d));
    let t = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${target}\n#EXT-X-MEDIA-SEQUENCE:0\n`;
    t += meta.capturing ? '#EXT-X-PLAYLIST-TYPE:EVENT\n' : '#EXT-X-PLAYLIST-TYPE:VOD\n';
    let gap = false;
    d.forEach((x, i) => {
      if (!meta.have || !meta.have[i]) { gap = true; return; }
      if (gap) { t += '#EXT-X-DISCONTINUITY\n'; gap = false; }
      t += `#EXTINF:${x.toFixed(3)},\n${i}.ts\n`;
    });
    if (!meta.capturing) t += '#EXT-X-ENDLIST\n';
    return new Response(t, { headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' } });
  }
  const buf = await PevaDB.get('segs', `${id}:${m[3]}`);
  if (!buf) return new Response('missing segment', { status: 404 });
  return new Response(buf, { headers: { 'Content-Type': 'video/mp2t', 'Content-Length': String(buf.byteLength) } });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith(BASE + 'local/')) { e.respondWith(serveLocal(url.pathname)); return; }
  // network-first for the app shell so updates arrive, cache fallback for offline use
  e.respondWith(fetch(req).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return r;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
});
