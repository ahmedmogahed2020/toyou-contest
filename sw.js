/* Offline cache for the app shell. Facebook API calls are never cached. */
const CACHE = "toyou-v4";
const SHELL = ["./", "index.html", "manifest.webmanifest", "js/engine.js?v=4", "js/xlsx.js?v=4", "js/report.js?v=4", "js/fb.js?v=4", "js/app.js?v=4",
  "icons/icon-192.png", "icons/icon-512.png"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;   // graph.facebook.com goes straight to the network
  e.respondWith(fetch(e.request, {cache: "no-cache"}).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match("index.html"))));
});
