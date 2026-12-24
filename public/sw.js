/* Service worker — offline-capable, but never stale.
 *
 * WHY THIS EXISTS IN THIS SHAPE
 * v2 served every non-HTML request cache-first from a fixed cache name. The truck bodies live
 * at fixed URLs (assets/models/trucks/<id>/body.glb), so an installed PWA kept drawing the body
 * it cached on its FIRST visit for ever: re-exporting the GLB changed the bytes on the server
 * but not the URL, and the phone never asked for it again (a correct livery on the wrong body).
 * The fix is two-layered:
 *
 *   1. the catalog (trucks.json, written by tools/convert_trucks.py --catalog) stamps every
 *      model URL with the content hash of the file it points at: body.glb?v=<sha1 of bytes>.
 *      A re-exported asset therefore has a NEW url and can never collide with a cached copy;
 *   2. this worker only serves an asset from the cache without asking when the URL carries
 *      that `v=` stamp — and even then it refreshes the entry in the background, so a file that
 *      was swapped without re-stamping heals itself on the next load. Everything unstamped
 *      (json, glb, bin, hdr, textures, audio) is NETWORK-FIRST and falls back to the cache only
 *      when the network fails: playable offline, but an online load is always the current build.
 *
 * CACHE is versioned: bumping VERSION is the lever that evicts everything on activate.
 */
const VERSION = 'v4';
const CACHE = `mj-real-finale-${VERSION}`;

/** How long a navigation may wait for the network before the cached shell is served instead.
 *  A stalled navigation is a WHITE PAGE: the browser has not parsed a single byte, so there is no
 *  splash, no HUD, nothing to tap — on a phone that is exactly the "it just opens a blank page"
 *  report. The fresh response still lands in the cache behind the user, so the next reload is
 *  current. Only the shell is served from cache this way; every asset keeps its own rule below. */
const NAV_TIMEOUT_MS = 6000;

/** Build output rather than page plumbing: models, catalogs, atlases, audio, fonts. */
const ASSET_EXT = /\.(glb|gltf|bin|json|hdr|exr|ktx2|basis|dds|png|jpe?g|webp|avif|gif|svg|mp3|ogg|wav|m4a|woff2?|ttf)$/i;

/** A URL the build stamped with a content hash: safe to serve from cache without waiting. */
function isVersioned(url) {
  return url.searchParams.has('v');
}

function isAsset(url) {
  return ASSET_EXT.test(url.pathname) || url.pathname.includes('/assets/');
}

/** A dev server / SPA fallback answers 200 + index.html for a file that is not there. */
function looksLikeHtml(res) {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.includes('text/html');
}

self.addEventListener('install', () => { self.skipWaiting(); });

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

/** Network, then cache. A real response replaces the cached copy; anything else falls back. */
async function networkFirst(req, cache, opts) {
  const html = !!(opts && opts.html);
  try {
    const res = await fetch(req);
    if (res && res.ok && (html || !looksLikeHtml(res))) {
      cache.put(req, res.clone()).catch(() => {});
      return res;
    }
    // an error, or an HTML fallback page for a binary asset: prefer what we already have
    const hit = await cache.match(req, { ignoreVary: true });
    return hit || res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreVary: true });
    if (hit) return hit;
    if (html) {
      const shell = (await cache.match('./index.html')) || (await cache.match('./'));
      if (shell) return shell;
    }
    throw err;
  }
}

/**
 * The navigation rule: network first (a deploy is picked up immediately), but never let a slow
 * network leave the user looking at a white page. If the HTML has not arrived after NAV_TIMEOUT_MS
 * the cached shell is served at once and the network response keeps landing in the cache behind
 * the user, so the next load is current.
 */
async function navigation(req, cache) {
  const net = fetch(req).then((res) => {
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  const shell = await cache.match(req, { ignoreVary: true })
    || await cache.match('./index.html')
    || await cache.match('./');
  if (!shell) return net;                       // nothing cached yet: the network is all we have
  const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), NAV_TIMEOUT_MS); });
  const first = await Promise.race([net.catch(() => null), timeout]);
  if (first && first.ok) return first;           // the network answered in time (or with a usable page)
  net.catch(() => {});                           // keep the background update alive
  return shell;
}

/**
 * Cache first, refresh behind the user's back.  Used for content-hashed URLs (the bytes behind
 * the URL are supposed to be immutable) and for page plumbing like icons and the manifest.
 * The background fetch is best-effort: offline it simply fails and the cached copy stands.
 */
async function staleWhileRevalidate(req, cache) {
  const hit = await cache.match(req, { ignoreVary: true });
  const net = fetch(req).then((res) => {
    if (res && res.ok && !looksLikeHtml(res)) cache.put(req, res.clone()).catch(() => {});
    return res;
  });
  if (hit) {
    net.catch(() => {});
    return hit;
  }
  try {
    return await net;
  } catch (err) {
    const shell = await cache.match('./index.html');
    if (shell) return shell;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // Range requests (audio seeking) must not be answered with a cached full body.
  if (req.headers.has('range')) return;
  // NEVER ANSWER FOR THE BUILD IDENTITY. `version.json` is what the running app compares itself
  // against to answer "is there a newer build than me?" (src/version.ts). If this worker served
  // it — even network-first, whose cache fallback is the whole point of the rule below — an
  // offline or slow-moment check could read a copy from an older deploy and tell the player they
  // are current when they are not. Returning without respondWith() leaves the request entirely to
  // the browser: straight to the network, nothing written to any cache here (the app also asks
  // with cache:'no-store', so the HTTP cache is out of the loop too).
  if (url.pathname === '/version.json' || url.pathname.endsWith('/version.json')) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);

    // HTML / navigations: network first, so a fresh deploy is picked up immediately — with a
    // cached shell as the ceiling on how long a stalled network can hold the page white.
    if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
      return navigation(req, cache);
    }

    // Models, catalogs, atlases: always ask the network, fall back to the cache offline —
    // unless the URL is content-hashed, in which case the cache is authoritative (and gets
    // refreshed in the background anyway).
    if (isAsset(url) && !isVersioned(url)) return networkFirst(req, cache);

    return staleWhileRevalidate(req, cache);
  })());
});
