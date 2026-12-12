importScripts("/scram/scramjet.all.js");
const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker();

let readyPromise = null;

function ensureScramjetReady() {
  if (readyPromise) return readyPromise;
  readyPromise = (async () => {
    for (let i = 0; i < 30; i++) {
      try {
        const prevCfg = scramjet.config;
        scramjet.config = undefined;
        await scramjet.loadConfig();
        if (scramjet.config) break;
        if (prevCfg) scramjet.config = prevCfg;
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 100));
    }
    if (scramjet.config && !scramjet.epoxy) {
      try {
        await scramjet.initEpoxy();
      } catch (_) {}
    }
  })();
  return readyPromise.catch((err) => {
    readyPromise = null;
    throw err;
  });
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const isScramRoute =
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/scramjet/") || url.pathname === "/scram/scramjet.wasm.wasm");

  if (!isScramRoute) {
    return;
  }

  e.respondWith(
    (async () => {
      try {
        await ensureScramjetReady();
        if (scramjet.config && scramjet.route(e)) {
          return await scramjet.fetch(e);
        }
      } catch (err) {
        console.warn("Scramjet SW fallback:", err);
      }
      return fetch(e.request);
    })()
  );
});
