// Caches only the app shell so the app opens offline.
// It never caches Google API calls or the user's data.
const CACHE = "locker-tracker-v15";
const SHELL = [
  "./index.html",
  "./styles.css",
  "./app.js",
  "./config.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./logo.webp",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // Never touch Google / API requests — always go to network.
  if (url.hostname.endsWith("googleapis.com") || url.hostname.endsWith("google.com")) return;
  if (e.request.method !== "GET") return;
  // Cache-first for our own shell files; network-first otherwise.
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).catch(() => caches.match("./index.html")))
  );
});
