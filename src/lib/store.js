// Names that only resolve inside a private network.
const PRIVATE_SUFFIX = /\.(?:local|localhost|localdomain|internal|intranet|lan|home|corp|arpa|test|example|invalid)$/;

// A store address must be a public https hostname: a pasted or shared link
// can't make the browser request a private host (an IP literal, a dotless name,
// a port or credentials). http is upgraded, since a store's feed over http is
// blocked as mixed content anyway.
export function parseUserInputToURL(input) {
  try {
    const value = input?.trim();
    if (!value) return null;
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (url.username || url.password || url.port) return null;
    // A trailing dot is the same host (shop.com.); drop it.
    const host = url.hostname.replace(/\.$/, "");
    url.hostname = host;
    // The last label of a real domain has a letter; an IPv4 address (any
    // notation URL normalises to dotted digits) and an IPv6 literal don't.
    if (!/^[^.]+(\.[^.]+)+$/.test(host) || !/[a-z]/.test(host.slice(host.lastIndexOf(".") + 1))) return null;
    if (PRIVATE_SUFFIX.test(host)) return null;
    url.protocol = "https:";
    return url;
  } catch {
    return null;
  }
}

// An origin without its scheme, keeping any locale prefix, e.g.
// "shop.example.com/en-nz". This is what the store box shows, so submitting it
// again reloads the same market.
export function getDisplayOrigin(origin) {
  const url = new URL(origin);
  return `${url.host}${url.pathname.replace(/\/$/, "")}`;
}

// The app path for a store or collection URL: "/{host}{pathname}", the same
// shape loadFromLocation reads back, so an address can be rebuilt from it.
export function appPathFor(url) {
  const { host, pathname } = new URL(url);
  return `/${host}${pathname}`.replace(/\/+$/, "");
}

// Whether the address bar already shows `path`. The host segment is a plain
// path segment here, so the browser keeps whatever case a link used; a
// trailing slash doesn't make it a different page.
export function addressMatches(path, pathname) {
  const normalize = (p) => p.replace(/^\/[^/]+/, (host) => host.toLowerCase()).replace(/\/+$/, "");
  return normalize(path) === normalize(pathname);
}

// Bumping this invalidates every previously cached entry whenever the
// discovery/probe logic changes in a way that could make stale cached results
// wrong or outdated; saving a cache entry then deletes the older-version keys
// (see pruneCaches). v3: keys now include the platform, so one origin can't
// serve another platform's collections.
const CACHE_VERSION = 3;
const CACHE_PREFIX = `storelens:collections:v${CACHE_VERSION}:`;
const TTL_MS = 21600000;

// A stored timestamp counts only if it is a real number, not in the future and
// younger than `ttlMs`. Anything else (corrupt, missing, a clock that was ahead)
// reads as expired, so a bad entry can't stay fresh forever.
const isFreshTimestamp = (cachedAt, ttlMs) =>
  typeof cachedAt === "number" && Number.isFinite(cachedAt) && cachedAt <= Date.now() && Date.now() - cachedAt < ttlMs;

const cacheKey = (platformId, origin) => `${CACHE_PREFIX}${platformId}:${origin}`;

// Pruning. Cache entries are written per origin, so without cleanup expired
// ones and those under an older version would sit in localStorage for good and
// could eventually fill the quota, silently stopping every save (theme, Recent
// Stores and caches alike). Only keys under the two prefixes below are ever
// removed; the theme, Recent Stores, visited-collections and any other
// "storelens:" key are not ours to prune.
//
// Each family is pruned at most once per page session, right after its first
// successful save (so it never delays a load), and again, for both families,
// when a save fails, since that is when freeing space matters.
const PLATFORM_CACHE_VERSION = 1;
const PLATFORM_CACHE_PREFIX = `storelens:platform:v${PLATFORM_CACHE_VERSION}:`;
const PLATFORM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CACHE_FAMILIES = {
  collections: { keyPrefix: "storelens:collections:v", version: CACHE_VERSION, ttlMs: TTL_MS },
  platform: { keyPrefix: "storelens:platform:v", version: PLATFORM_CACHE_VERSION, ttlMs: PLATFORM_TTL_MS },
};
const prunedThisSession = new Set();

// Delete one family's older-version and expired entries (never newer-version
// keys: an older tab overlapping a rollout must not wipe a newer deployment's
// entries). Throws if storage does.
function pruneFamily(name) {
  const { keyPrefix, version, ttlMs } = CACHE_FAMILIES[name];
  prunedThisSession.add(name);
  const doomed = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (typeof key !== "string" || !key.startsWith(keyPrefix)) continue;
    const found = /^(\d+):/.exec(key.slice(keyPrefix.length));
    if (!found) continue; // not a versioned cache key, so not ours
    const entryVersion = Number(found[1]);
    if (entryVersion > version) continue; // a newer deployment's entry
    if (entryVersion < version) {
      doomed.push(key);
      continue;
    }
    let cachedAt;
    try {
      cachedAt = JSON.parse(localStorage.getItem(key))?.cachedAt;
    } catch {
      /* unreadable: treated as expired below */
    }
    if (!isFreshTimestamp(cachedAt, ttlMs)) doomed.push(key);
  }
  // Removed after the scan, since removing shifts the indexes.
  for (const key of doomed) localStorage.removeItem(key);
}

function pruneCaches(names = Object.keys(CACHE_FAMILIES)) {
  for (const name of names) {
    try {
      pruneFamily(name);
    } catch {
      /* storage unavailable: nothing to free */
    }
  }
}

// Store a cache entry. If the write fails (typically a full quota), free what
// can safely go (expired and older-version cache entries) and try once more;
// otherwise the entry is simply not cached. Never throws.
function saveCacheEntry(family, key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    pruneCaches();
    try {
      localStorage.setItem(key, value);
    } catch {
      /* still no room (or storage unavailable): skip caching */
    }
    return;
  }
  if (!prunedThisSession.has(family)) pruneCaches([family]);
}

const isUsableCollection = (c) =>
  typeof c === "object" && c !== null && typeof c.handle === "string" && c.handle.trim() !== "" && typeof c.title === "string";

export function loadCollectionsCache(platformId, origin) {
  try {
    const raw = localStorage.getItem(cacheKey(platformId, origin));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const { cachedAt, collections, allProductsHandle } = parsed;
    if (!isFreshTimestamp(cachedAt, TTL_MS) || !Array.isArray(collections)) return null;
    // An entry written by a build that let a bad collection through would crash
    // the dropdown on every visit for 6 hours, so one is a miss and is fetched afresh.
    if (!collections.every(isUsableCollection)) return null;
    if (allProductsHandle !== null && allProductsHandle !== undefined && typeof allProductsHandle !== "string") return null;
    return { collections, allProductsHandle: allProductsHandle ?? null };
  } catch {
    return null;
  }
}

// A store controls its collection titles, and up to 5,000 uncapped ones could
// fill localStorage and make the theme and Recent Stores saves fail until the
// entry expires. So a cached title is cut to MAX_CACHED_TITLE_LENGTH, and a
// list that is still bigger than MAX_CACHED_BYTES is not cached at all (the
// next visit fetches it afresh).
export const MAX_CACHED_TITLE_LENGTH = 200;
export const MAX_CACHED_BYTES = 500_000;

export function saveCollectionsCache(platformId, origin, collections, allProductsHandle) {
  try {
    const payload = {
      cachedAt: Date.now(),
      collections: collections.map((c) =>
        typeof c?.title === "string" && c.title.length > MAX_CACHED_TITLE_LENGTH
          ? { ...c, title: c.title.slice(0, MAX_CACHED_TITLE_LENGTH) }
          : c
      ),
      allProductsHandle: allProductsHandle ?? null,
    };
    const json = JSON.stringify(payload);
    const key = cacheKey(platformId, origin);
    if (json.length > MAX_CACHED_BYTES) {
      // Not cached, and an older smaller entry must not be served instead.
      localStorage.removeItem(key);
      return;
    }
    saveCacheEntry("collections", key, json);
  } catch {
    /* noop */
  }
}

// Which platform an origin is on, remembered so a repeat visit skips the network
// check that tells platforms apart. Only ever written on positive evidence (a
// platform positively detected, or a load that succeeded), so a flaky request can
// never pin a store to the wrong platform. One entry per origin (not per locale).
// Bump PLATFORM_CACHE_VERSION if the detection logic changes in a way that could
// make a cached answer wrong.

export function loadPlatformCache(origin) {
  try {
    const raw = localStorage.getItem(`${PLATFORM_CACHE_PREFIX}${origin}`);
    if (!raw) return null;
    const { cachedAt, platformId } = JSON.parse(raw) ?? {};
    if (typeof platformId !== "string" || !isFreshTimestamp(cachedAt, PLATFORM_TTL_MS)) return null;
    return platformId;
  } catch {
    return null;
  }
}

// Forgets every cached collection list and platform answer (not Recent Stores
// or the visited collections), for the error page's "clear saved data" button.
// Any version of the keys goes: they are all disposable caches.
export function clearStoreCaches() {
  try {
    const doomed = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (typeof key === "string" && Object.values(CACHE_FAMILIES).some(({ keyPrefix }) => key.startsWith(keyPrefix))) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    /* storage unavailable: nothing to clear */
  }
}

export function savePlatformCache(origin, platformId) {
  try {
    saveCacheEntry("platform", `${PLATFORM_CACHE_PREFIX}${origin}`, JSON.stringify({ cachedAt: Date.now(), platformId }));
  } catch {
    /* noop */
  }
}

export function clearPlatformCache(origin) {
  try {
    localStorage.removeItem(`${PLATFORM_CACHE_PREFIX}${origin}`);
  } catch {
    /* noop */
  }
}

// "mens-apparel" -> "Mens Apparel": the title shown for a collection known only by its handle.
export function titleFromHandle(handle) {
  return handle.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// For a platform that can't list a shop's collections, the ones the user has
// opened, so the collection dropdown can offer them next time. One localStorage
// entry holding only handles, per shop (by plain origin: collections are the
// same in every locale), kept small on purpose: at most 20 collections a shop
// and 25 shops, dropping the least recently used.
const VISITED_KEY = "storelens:visited-collections:v1";
const MAX_VISITED_PER_SHOP = 20;
const MAX_VISITED_SHOPS = 25;
const validHandle = (handle) => typeof handle === "string" && handle.length > 0 && handle.length <= 100 && !/[/\s]/.test(handle);

function readVisited() {
  try {
    const parsed = JSON.parse(localStorage.getItem(VISITED_KEY));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed)
        .filter(([, handles]) => Array.isArray(handles))
        .map(([origin, handles]) => [origin, handles.filter(validHandle)])
    );
  } catch {
    return {};
  }
}

function writeVisited(visited) {
  try {
    localStorage.setItem(VISITED_KEY, JSON.stringify(visited));
  } catch {
    /* noop */
  }
}

// Most recently opened first.
export function loadVisitedCollections(origin) {
  return readVisited()[origin] ?? [];
}

export function saveVisitedCollection(origin, handle) {
  if (!validHandle(handle)) return;
  const visited = readVisited();
  const handles = [handle, ...(visited[origin] ?? []).filter((h) => h !== handle)].slice(0, MAX_VISITED_PER_SHOP);
  // Re-insert so this shop is the most recently used (object order is insertion order).
  delete visited[origin];
  visited[origin] = handles;
  const shops = Object.keys(visited);
  for (const old of shops.slice(0, Math.max(0, shops.length - MAX_VISITED_SHOPS))) delete visited[old];
  writeVisited(visited);
}

// A collection that no longer loads shouldn't keep being offered.
export function forgetVisitedCollection(origin, handle) {
  const visited = readVisited();
  if (!visited[origin]?.includes(handle)) return;
  visited[origin] = visited[origin].filter((h) => h !== handle);
  if (visited[origin].length === 0) delete visited[origin];
  writeVisited(visited);
}
