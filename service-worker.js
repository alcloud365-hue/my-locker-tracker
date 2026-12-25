// Keeps a copy of the app's own files so it opens without a connection.
// Online, the newest version always wins, so updates show up without a hard refresh.
// Google requests and the user's data are never stored here.
importScripts("version.js");
const CACHE = "locker-tracker-v" + self.APP_VERSION;
const SHELL = ["./index.html", "./styles.css", "./app.js", "./config.js", "./version.js", "./manifest.webmanifest", "./logo-full.webp", "./shield.webp", "./icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.url.includes("version.js?")) return;
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(e.request.url, { cache: "no-cache" });
      if (res.ok) await cache.put(e.request.url, res.clone());
      return res;
    } catch {
      return await cache.match(e.request.url) || (e.request.mode === "navigate" && await cache.match("./index.html")) || Response.error();
    }
  })());
});
