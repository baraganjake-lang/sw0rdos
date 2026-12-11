importScripts("/scram/scramjet.all.js");
const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (e) => {
  e.respondWith((async () => {
    try {
      await scramjet.loadConfig();
    } catch (_) {}
    return scramjet.config && scramjet.route(e) ? scramjet.fetch(e) : fetch(e.request);
  })());
});
