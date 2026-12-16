// Offline restore (Abbas, 30 Oct 2026): once someone has loaded the site, it keeps loading without a network. If they
// go offline, close the browser and restore the tab later, the pages they saw come back from this cache.
//
// - Pages: network first, so a visitor online always gets the latest; the last saved copy when the network fails.
// - Build files (/_next/static): cache first, but only the ones the server marks immutable. A production build does
//   that for every one (their names carry a content hash), so a cached copy is never stale. A dev server keeps one
//   name per source file across edits and says "no-cache": those are never saved, always fetched.
// - Everything else on this origin (fonts, images, models, cursors, logos): the cached copy at once, refreshed in the
//   background, so an image replaced under the same name still updates on the next visit.
// - Skipped: other origins, non-GET requests, range requests (video seeking; the Cache API can't store partial
//   responses), video files, and Next's RSC data for client navigations (Next retries those itself).
//
// The worker only installs after the first page has loaded, so that page sends the list of files it fetched
// ("cache-visit", from src/components/OfflineCache.tsx) and the worker stores whatever it doesn't have yet.
// Bump VERSION when this file's caching changes; activate clears the old caches.

const VERSION = "v2";
const PAGES = `pages-${VERSION}`;
const ASSETS = `assets-${VERSION}`;
// Old build files pile up across deploys; past this many entries the oldest go.
const ASSET_LIMIT = 300;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([PAGES, ASSETS]);
      await Promise.all((await caches.keys()).filter((key) => !keep.has(key)).map((key) => caches.delete(key)));
      const stale = await dropUnmarkedBuildFiles();
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
      // The open tabs may be showing those out-of-date files, so each loads again, once. Not awaited: the new page's
      // request waits for this worker to finish activating, so waiting here for the page would never end.
      if (stale) {
        const tabs = await self.clients.matchAll({ type: "window" });
        tabs.forEach((tab) => void tab.navigate(tab.url).catch(() => null));
      }
    })(),
  );
});

const sameOrigin = (url) => url.origin === self.location.origin;
const isVideo = (url) => /\.(mp4|webm|mov)$/i.test(url.pathname);
const isBuild = (url) => url.pathname.startsWith("/_next/static/");
const storable = (response) => response && response.status === 200 && response.type === "basic";
// GitHub Pages sends max-age=600 for everything; only a dev server says no-cache.
const immutable = (response) => !/no-cache|no-store/i.test(response.headers.get("cache-control") ?? "");
// A build file is kept only when the server calls it immutable; anything else on this origin is kept as it is.
const keepable = (url, response) => storable(response) && (!isBuild(url) || immutable(response));

// This worker once saved every build file, whatever the server said about it (Abbas, 24 Nov 2026: a dev server on an
// address that had run a production build kept showing a days-old stylesheet). Those copies go. A production host
// marks all its build files immutable, so nothing is found there and no visitor's tab is touched.
async function dropUnmarkedBuildFiles() {
  const cache = await caches.open(ASSETS);
  const unmarked = [];
  for (const request of await cache.keys()) {
    if (!isBuild(new URL(request.url))) continue;
    const saved = await cache.match(request);
    if (saved && !immutable(saved)) unmarked.push(request);
  }
  await Promise.all(unmarked.map((request) => cache.delete(request)));
  return unmarked.length > 0;
}

function skip(request, url) {
  return (
    request.method !== "GET" ||
    !sameOrigin(url) ||
    request.headers.has("range") ||
    isVideo(url) ||
    url.searchParams.has("_rsc") ||
    request.headers.get("rsc") === "1" ||
    url.pathname === "/sw.js"
  );
}

async function trim(cacheName, limit) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - limit)).map((key) => cache.delete(key)));
}

async function page(event) {
  const cache = await caches.open(PAGES);
  try {
    const response = (await event.preloadResponse) || (await fetch(event.request));
    if (storable(response)) await cache.put(event.request, response.clone());
    return response;
  } catch {
    const saved = await cache.match(event.request, { ignoreVary: true });
    if (saved) return saved;
    throw new Error("Offline, and this page wasn't saved on an earlier visit");
  }
}

async function build(request) {
  const cache = await caches.open(ASSETS);
  const saved = await cache.match(request);
  if (saved && immutable(saved)) return saved;
  const response = await fetch(request);
  if (keepable(new URL(request.url), response)) await cache.put(request, response.clone());
  return response;
}

async function asset(event) {
  const cache = await caches.open(ASSETS);
  const saved = await cache.match(event.request);
  const fresh = fetch(event.request)
    .then(async (response) => {
      if (storable(response)) await cache.put(event.request, response.clone());
      return response;
    })
    .catch(() => null);
  if (saved) {
    event.waitUntil(fresh);
    return saved;
  }
  return (await fresh) ?? Response.error();
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (skip(request, url)) return;
  if (request.mode === "navigate") event.respondWith(page(event));
  else if (url.pathname.startsWith("/_next/static/")) event.respondWith(build(request));
  else event.respondWith(asset(event));
});

// The first visit's files, fetched before this worker existed: store the ones the cache doesn't have yet.
self.addEventListener("message", (event) => {
  if (event.data?.type !== "cache-visit" || !Array.isArray(event.data.urls)) return;
  event.waitUntil(
    (async () => {
      const [pages, assets] = await Promise.all([caches.open(PAGES), caches.open(ASSETS)]);
      for (const entry of event.data.urls) {
        let url;
        try {
          url = new URL(entry, self.location.origin);
        } catch {
          continue;
        }
        const request = new Request(url.href);
        if (skip(request, url)) continue;
        const cache = entry === event.data.page ? pages : assets;
        if (await cache.match(request, { ignoreVary: true })) continue;
        try {
          const response = await fetch(request);
          if (keepable(url, response)) await cache.put(request, response);
        } catch {
          // Offline already, or the file is gone: nothing to store.
        }
      }
      await trim(ASSETS, ASSET_LIMIT);
    })(),
  );
});
