import { loadCollectionsCache, saveCollectionsCache } from "@/lib/store";
import { StoreError, diagnoseFailure, kindFromStatus, probeUrl, withTimeout } from "@/lib/errors";
import { compareText } from "@/lib/locale";
import { fetchPages, fetchWithRetry } from "./requests";
import { decodeHandle } from "./handle";
import { asText, asTexts } from "./coerce";

const PLATFORM_ID = "shopify";

// Shopify's legacy /products.json pagination tops out at 1000 pages of up
// to 250 items (250,000 products). Beyond that — or if a page request
// fails partway through a very large collection — keep whatever was
// already fetched instead of discarding it all on one bad request.
export const MAX_PRODUCT_PAGES = 1000;
const PAGE_SIZE = 250;

const CURRENCY_CODE = /^[A-Z]{3}$/;

// How long the currency read may take before it is given up on.
const CURRENCY_TIMEOUT_MS = 5000;
// The read starts once the first page has arrived, and it is an optional extra:
// once every page is in, the products wait at most this long for it, then show
// "$". Longer than a small /meta.json read needed, as a product's .json is bigger.
const CURRENCY_GRACE_MS = 2000;

// A market's currency doesn't change between loads, so a read that succeeded is
// kept and a store's next collection skips the product request. Failures are
// not kept: they are asked again.
const currencies = new Map();
export const clearCurrencyCache = () => currencies.clear();

// The currency the feed's prices are in. The bulk feed names none, and /meta.json
// only gives the store's base currency, while the feed is converted to the
// visitor's market. A single product's .json is served from the same market
// and labels each variant's price (`price_currency`), and it is keyless and
// readable from the browser. `base` carries any Markets locale path. Any
// failure, or a slow answer, just means it is unknown and prices show with the
// default "$": a bare symbol is better than a confident wrong code.
async function readCurrency(base, handle, signal) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), CURRENCY_TIMEOUT_MS);
  // A cancelled load or store switch stops the request too.
  const stop = () => timeout.abort();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await fetch(`${base}/products/${encodeURIComponent(handle)}.json`, { signal: timeout.signal });
    if (!response.ok) return undefined;
    const variants = (await response.json())?.product?.variants;
    const code = Array.isArray(variants) ? variants.find((v) => typeof v?.price_currency === "string")?.price_currency : undefined;
    if (typeof code !== "string" || !CURRENCY_CODE.test(code)) return undefined;
    currencies.set(base, code);
    return code;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

// A variant's value for an option: absent stays absent (the product has fewer
// options), anything else is read as text.
const optionValue = (value) => (value === null || value === undefined ? value : asText(value));

function trimTrailingEmpty(values) {
  const out = [...values];
  while (out.length > 0 && (out[out.length - 1] === null || out[out.length - 1] === undefined)) {
    out.pop();
  }
  return out;
}

// Maps one raw /products.json entry onto the neutral product shape.
// Shopify returns tags as an array from /products.json, but some endpoints
// return a comma-separated string.
function normalizeTags(tags) {
  if (Array.isArray(tags)) return asTexts(tags);
  if (typeof tags === "string") {
    return tags.split(",").map((tag) => tag.trim()).filter(Boolean);
  }
  return [];
}

// Shopify sends "0.00" (not null) when there is no compare-at price.
function normalizeComparePrice(value) {
  const compare = parseFloat(value);
  return compare > 0 ? compare : null;
}

// A product with no real options still has one option named "Title" whose only
// value is "Default Title". It isn't something to filter by.
function isPlaceholderOptions(options) {
  return (
    options.length === 1 &&
    options[0].name === "Title" &&
    Array.isArray(options[0].values) &&
    options[0].values.length === 1 &&
    options[0].values[0] === "Default Title"
  );
}

const asObjects = (value) =>
  Array.isArray(value) ? value.filter((item) => typeof item === "object" && item !== null && !Array.isArray(item)) : [];

// The feed's `src` is the full-size upload (often 2000px or more) for a tile of
// 200-350px. Shopify's CDN resizes on request: `width` keeps the aspect ratio
// and never upscales. 600 covers the widest tile on a 2x screen. Other hosts
// have no such parameter and are left alone.
const IMAGE_CDN_HOST = "cdn.shopify.com";
const IMAGE_WIDTH = 600;

function sizedImageUrl(src) {
  try {
    const url = new URL(src);
    if (url.hostname !== IMAGE_CDN_HOST) return src;
    url.searchParams.set("width", String(IMAGE_WIDTH));
    return url.toString();
  } catch {
    return src;
  }
}

// Maps one raw /products.json entry onto the neutral product shape.
export function normalizeShopifyProduct(raw, origin) {
  // One malformed entry (a null option, variant or image) is skipped, not allowed
  // to fail the whole page.
  const rawOptions = asObjects(raw.options);
  const placeholder = isPlaceholderOptions(rawOptions);
  const variants = asObjects(raw.variants).map((v) => ({
    id: v.id,
    // The placeholder's lone variant is called "Default Title"; with no real
    // options it has nothing worth showing as a variant name.
    title: placeholder ? "" : asText(v.title),
    price: parseFloat(v.price),
    compareAtPrice: normalizeComparePrice(v.compare_at_price),
    // A feed that stops sending the field must not read as everything sold out,
    // which would empty the default in-stock view: only an explicit false is.
    available: v.available !== false,
    options: placeholder ? [] : trimTrailingEmpty([v.option1, v.option2, v.option3].map(optionValue)),
  }))
    // An unparseable price is "unavailable", not NaN: the variant is dropped.
    .filter((variant) => Number.isFinite(variant.price));

  let url = null;
  const handle = asText(raw.handle);
  if (handle && origin) {
    // Links are always https on the store's hostname; the market's locale
    // path stays, so "View" opens the same market the prices came from.
    try {
      const { hostname, pathname } = new URL(origin);
      url = `https://${hostname}${pathname.replace(/\/+$/, "")}/products/${handle}`;
    } catch {
      url = null;
    }
  }

  return {
    id: raw.id,
    handle,
    title: asText(raw.title),
    url,
    images: asObjects(raw.images).map((image) => ({ url: sizedImageUrl(asText(image.src)) })),
    description: asText(raw.body_html),
    vendors: asTexts([raw.vendor]),
    categories: asTexts([raw.product_type]),
    tags: normalizeTags(raw.tags),
    available: variants.some((v) => v.available),
    createdAt: asText(raw.created_at) || undefined,
    variants,
    options: placeholder ? [] : rawOptions.map((o) => ({ name: asText(o.name), values: asTexts(o.values) })),
  };
}

export function getCollectionJsonUrl(url) {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;

    if (pathname.includes("/collections/")) {
      const baseUrl = `${urlObj.protocol}//${urlObj.host}${pathname}`;
      return baseUrl.endsWith("/")
        ? `${baseUrl}products.json`
        : `${baseUrl}/products.json`;
    }

    throw new Error("Invalid collection URL");
  } catch {
    throw new Error("Please enter a valid Shopify collection URL");
  }
}

async function fetchCollection(collectionUrl, { signal, maxPages = MAX_PRODUCT_PAGES, onProgress } = {}) {
  const jsonUrl = getCollectionJsonUrl(collectionUrl);
  const origin = new URL(collectionUrl).origin;
  // The market's origin, locale path included, so the currency is read from
  // the same market the feed's prices come from, and product links keep it.
  const marketOrigin = shopifyAdapter.parseUrl(new URL(collectionUrl)).origin;
  // Every Shopify store answers this, so it tells "this collection doesn't
  // exist" apart from "this store can't be read" when the first page fails.
  const probe = () => probeUrl(`${origin}/products.json?limit=1`, signal);
  let currencyRequest = currencies.has(marketOrigin) ? Promise.resolve(currencies.get(marketOrigin)) : null;
  // A store or proxy that ignores `page` answers every request with the same
  // products: a page opening with a product already seen ends the listing.
  const firstIds = new Set();

  const fetchPage = async (page) => {
    // Only the first page is worth a probe: if it loaded, the store is readable.
    // And a later page that is "not found" isn't a missing collection (page 1
    // proved it exists): the store just stopped returning products.
    const diagnose = async (details) => {
      const err = await diagnoseFailure({ ...details, probe: page === 1 ? probe : undefined });
      return page > 1 && err.kind === "not-found" ? new StoreError("empty", { status: err.status, cause: err }) : err;
    };
    let response;
    try {
      const request = fetchWithRetry(`${jsonUrl}?page=${page}&limit=${PAGE_SIZE}`, { signal });
      response = await request;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw await diagnose({ cause: err });
    }
    if (!response.ok) throw await diagnose({ status: response.status });

    let data;
    try {
      data = await response.json();
    } catch (err) {
      if (signal?.aborted) throw err;
      // A body that isn't JSON is a web page, not a feed; a read that fails
      // part-way is the connection.
      throw err instanceof SyntaxError ? new StoreError("unsupported-platform", { cause: err }) : await diagnose({ cause: err });
    }
    if (!Array.isArray(data?.products)) throw new StoreError("unsupported-platform");
    const items = asObjects(data.products).map((raw) => normalizeShopifyProduct(raw, marketOrigin));
    const firstId = items[0]?.id ?? items[0]?.handle;
    if (firstId !== undefined && firstId !== "") {
      if (firstIds.has(firstId)) return { items: [], done: true };
      firstIds.add(firstId);
    }
    // Read alongside the remaining pages: the products don't wait on it.
    const sample = items.find((item) => item.handle);
    if (page === 1 && sample && !currencyRequest) currencyRequest = readCurrency(marketOrigin, sample.handle, signal);
    return {
      items,
      done: data.products.length < PAGE_SIZE,
    };
  };

  // Pages are fetched one at a time: a collection's length is only known once
  // a short page comes back, and most are a page or two.
  const { items, pageError, truncated } = await fetchPages({
    fetchPage,
    concurrency: 1,
    maxPages,
    signal,
    onProgress,
  });
  // Not worth waiting for once the user has cancelled.
  if (currencyRequest && pageError?.kind !== "cancelled") {
    let timer;
    const grace = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), CURRENCY_GRACE_MS);
    });
    const currency = await Promise.race([currencyRequest, grace]);
    clearTimeout(timer);
    if (currency) for (const item of items) item.currency = currency;
  }
  return { products: items, pageError, truncated };
}

async function fetchCollectionsPage(origin, page, signal) {
  let response;
  try {
    response = await fetchWithRetry(`${origin}/collections.json?limit=250&page=${page}`, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new StoreError("blocked-or-offline", { cause: err });
  }
  if (!response.ok) {
    console.error(`Collection discovery failed for ${origin}: ${response.status} ${response.statusText}`);
    // A 404 here isn't a missing collection: the store has no listing at all,
    // which is what a store on another platform looks like.
    const kind = kindFromListingStatus(response.status);
    throw new StoreError(kind, { status: response.status });
  }
  let data;
  try {
    data = await response.json();
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new StoreError(err instanceof SyntaxError ? "unsupported-platform" : "blocked-or-offline", { cause: err });
  }
  return Array.isArray(data?.collections) ? data.collections : [];
}

// Shopify auto-generates an "all products" collection for every store, but
// themes frequently exclude it from the Online Store sales channel, so it
// never shows up in /collections.json even though its endpoint still works.
// This same list doubles as the dropdown's priority sort order, so a probed
// or listed match is always treated consistently as "the" all-products
// collection rather than inferred from list position.
const ALL_PRODUCTS_HANDLES = ["all", "all-products", "all-1", "everything", "shop-all"];

// What a failed listing response means: a 404 here isn't a missing collection,
// the store has no listing at all, which is what a store on another platform
// looks like.
function kindFromListingStatus(status) {
  return status === 404 || status === 410 ? "unsupported-platform" : kindFromStatus(status);
}

// A status that says nothing about what the store has: a rate limit, a request
// timeout or a server error. Any other answer (404, 403, 400, ...) is the
// store's own, however odd, and counts as definitive.
const isTransientStatus = (status) => status === 429 || status === 408 || status >= 500;

// A failure that says nothing about what the store has: a transient status or a
// dropped connection. Trade-off: a request that fails at the network level (a
// /collections.json blocked without CORS headers, say) can't be told apart from
// being offline, so it counts as transient: such a store's list stays uncached
// and offers the retry button rather than risk pinning an incomplete list.
const isTransient = (err) => err?.kind === "blocked-or-offline" || isTransientStatus(err?.status);

// Returns { found, inconclusive }: `inconclusive` means a candidate failed
// transiently, so "nothing found" may not be the store's real answer.
async function probeAllProductsCollection(origin, existingHandles, signal) {
  let inconclusive = false;
  for (const handle of ALL_PRODUCTS_HANDLES) {
    if (existingHandles.has(handle)) return { found: null, inconclusive };
    // Bounded by the request timeout, headers and body; a stall is just inconclusive.
    const request = withTimeout(signal);
    try {
      const response = await fetch(
        `${origin}/collections/${handle}/products.json?limit=1`,
        { signal: request.signal }
      );
      if (!response.ok) {
        if (isTransientStatus(response.status)) inconclusive = true;
        continue;
      }
      const data = await response.json();
      if (Array.isArray(data?.products) && data.products.length > 0) {
        return { found: { handle, title: "All Products", products_count: null }, inconclusive };
      }
    } catch (err) {
      // An abort means the caller cancelled this discovery (e.g. the user
      // switched stores) — propagate it rather than treating it as "this
      // candidate failed", so the aborted discovery can't save a partial
      // result to the cache.
      if (signal?.aborted) throw err;
      // A body that isn't JSON is a page, not a feed: the store's own answer.
      // A dropped connection or a body cut short says nothing about this handle.
      if (!(err instanceof SyntaxError)) inconclusive = true;
    } finally {
      request.clear();
    }
  }
  return { found: null, inconclusive };
}

async function discoverCollections(origin, signal, { forceRefresh = false } = {}) {
  const cached = forceRefresh ? null : loadCollectionsCache(PLATFORM_ID, origin);
  if (cached) {
    return cached;
  }

  // /collections.json is a "nice to have" listing that some themes block or
  // omit collections from entirely. Don't let it failing prevent us from
  // still finding the store's all-products collection by direct probing.
  let allCollections = [];
  let listingError = null;
  // Whether anything below failed transiently. A result built from a failed
  // request is shown but not cached, so it can't pin an incomplete list for
  // hours; the caller flags it as `partial` so the user can try again.
  let partial = false;
  try {
    const seenPages = new Set();
    const maxPages = 20;
    let page = 1;
    let keepGoing = true;

    while (keepGoing && page <= maxPages) {
      const collections = await fetchCollectionsPage(origin, page, signal);
      // A repeat is spotted by a page's first and last handles and its length.
      const edge = (c) => (typeof c === "object" && c !== null ? c.handle : c);
      const signature = `${edge(collections[0])}|${edge(collections[collections.length - 1])}|${collections.length}`;
      if (collections.length === 0 || seenPages.has(signature)) {
        break;
      }
      seenPages.add(signature);
      allCollections.push(...collections);
      if (collections.length < 250) {
        keepGoing = false;
      } else {
        page += 1;
      }
    }
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    listingError = err;
    // Keep the pages that did load: a partial list beats none. Failing after
    // some pages arrived is never the store's definitive answer either.
    if (isTransient(err) || allCollections.length > 0) partial = true;
  }

  const mapped = allCollections
    // A collection with no usable handle can't be opened (and an empty one
    // breaks the dropdown), so it is left out.
    .filter((c) => typeof c === "object" && c !== null && c.products_count > 0 && typeof c.handle === "string" && c.handle.trim() !== "")
    .map((c) => ({
      handle: c.handle,
      title: typeof c.title === "string" && c.title.trim() ? c.title : c.handle,
      products_count: c.products_count,
    }));

  const { found: probed, inconclusive } = await probeAllProductsCollection(
    origin,
    new Set(mapped.map((c) => c.handle)),
    signal
  );
  if (inconclusive) partial = true;
  const withProbe = probed ? [probed, ...mapped] : mapped;

  if (withProbe.length === 0 && listingError) {
    throw listingError;
  }

  const filtered = withProbe.sort((a, b) => {
    const aIndex = ALL_PRODUCTS_HANDLES.indexOf(a.handle);
    const bIndex = ALL_PRODUCTS_HANDLES.indexOf(b.handle);

    if (aIndex !== -1 && bIndex !== -1) {
      return aIndex - bIndex;
    }
    if (aIndex !== -1) return -1;
    if (bIndex !== -1) return 1;

    return compareText(String(a.title ?? ""), String(b.title ?? ""));
  });

  // Only treat a collection as "the" all-products collection when it's a
  // known handle (probed or listed) — never infer it from list position,
  // since an arbitrary alphabetically-first collection is not a safe guess.
  const allProductsMatch = filtered.find((c) => ALL_PRODUCTS_HANDLES.includes(c.handle));
  const allProductsHandle = allProductsMatch ? allProductsMatch.handle : null;

  if (partial) return { collections: filtered, allProductsHandle, partial: true };
  saveCollectionsCache(PLATFORM_ID, origin, filtered, allProductsHandle);
  return { collections: filtered, allProductsHandle };
}

const hasUsableCollections = (result) => result.collections.length > 0 || Boolean(result.allProductsHandle);

// parseUrl treats a short first path segment (/en-nz) as a Markets locale, but
// it could just as well be an ordinary page (/uk). When the locale-bearing
// origin definitively has nothing (it answered, and the answer was "no"), try
// the plain origin; if that works the result carries `origin` so the caller
// switches to it. A transient failure (rate limit, server error, dropped
// connection) proves nothing about the locale, so it is never a reason to
// switch: the user keeps their market and sees the error or a partial result.
async function listCollections(origin, signal, options = {}) {
  const plainOrigin = new URL(origin).origin;
  if (plainOrigin === origin) return discoverCollections(origin, signal, options);

  let primary;
  let primaryError;
  try {
    primary = await discoverCollections(origin, signal, options);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    primaryError = err;
  }
  if (primary && hasUsableCollections(primary)) return primary;
  if (primaryError && isTransient(primaryError)) throw primaryError;
  if (primary?.partial) return primary;

  try {
    const fallback = await discoverCollections(plainOrigin, signal, options);
    if (hasUsableCollections(fallback)) return { ...fallback, origin: plainOrigin };
    // Nothing usable and not conclusive: stay in the user's market.
    if (fallback.partial) return { collections: [], allProductsHandle: null, partial: true };
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    // The locale said "no", but the plain origin couldn't be checked.
    if (isTransient(err)) throw err;
  }
  if (primaryError) throw primaryError;
  return primary;
}

/** @type {import("./types").PlatformAdapter} */
export const shopifyAdapter = {
  id: PLATFORM_ID,
  name: "Shopify",
  // What the filter sections are called for this platform.
  labels: { vendors: "Vendor", categories: "Product Type" },
  capabilities: {
    vendors: true,
    categories: true,
    tags: true,
    variantOptions: true,
    variantStock: true,
    collectionDiscovery: true,
  },
  // Shopify is the fallback: until another platform claims a URL it is
  // treated as Shopify, which is how StoreLens behaved before adapters.
  matchesUrl: () => true,
  // Shopify Markets puts an optional locale in front of the collection path
  // (/en-nz/collections/all). It is kept as part of the returned origin, so
  // the market's pricing and listings carry through discovery, loading and
  // the app route. A locale-only root (/en-nz) is also a market, so a store
  // box showing "shop.com/en-nz" reloads the same market; it is limited to a
  // two-letter language so ordinary short pages such as /faq are not mistaken
  // for one.
  parseUrl(url) {
    const match = url.pathname.match(/^(\/[a-z]{2,3}(?:-[a-z0-9]{2,8})?)?\/collections\/([^/]+)(\/.*)?$/i);
    if (match) {
      const origin = `${url.origin}${match[1] ?? ""}`;
      const handle = decodeHandle(match[2]);
      // vendors and types are filter pages (/collections/vendors?q=Acme), and a
      // third segment is a tag filter (/collections/tees/red): neither is a
      // collection feed, and loading the plain handle would show the wrong
      // products, so they read as a bare store.
      const rest = match[3] ?? "";
      if (/^(?:vendors|types)$/.test(handle) || !/^(?:\/|\/products(?:\.json|\/[^/]+)?\/?)?$/i.test(rest)) {
        return { origin, collection: null };
      }
      return { origin, collection: handle };
    }
    const root = url.pathname.match(/^(\/[a-z]{2}(?:-[a-z0-9]{2,8})?)\/?$/i);
    return { origin: `${url.origin}${root?.[1] ?? ""}`, collection: null };
  },
  collectionUrl: (origin, collection) => `${origin}/collections/${encodeURIComponent(collection)}`,
  listCollections,
  fetchCollection,
};
