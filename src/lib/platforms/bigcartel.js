// Big Cartel: a public, keyless, CORS-readable product feed at
// https://api.bigcartel.com/{shop}/products.json, one unpaged array of every
// product (`page`, `offset` and `per_page` are ignored). It is a legacy,
// undocumented feed, so parsing is tolerant. Categories are only a field on each
// product, so without a category list the collections are derived from the fetched
// products. The shop's currency (the products carry none), product count and
// category list (its own order) come from a second small document,
// api.bigcartel.com/{shop}/store.json, read alongside. See
// platforms/types.js for the shape this maps onto.
import { StoreError, diagnoseFailure, isAbort } from "@/lib/errors";
import { compareText } from "@/lib/locale";
import { fetchWithRetry } from "./requests";

const PLATFORM_ID = "bigcartel";

const FEED_HOST = "https://api.bigcartel.com";
const SHOP_HOST = /^([a-z0-9][a-z0-9-]*)\.bigcartel\.com$/i;
// Big Cartel's own sites, not shops.
const NOT_SHOPS = new Set(["www", "api", "admin"]);

// The storefront has no "all products" category: its product listing is /products.
// That page stands in for the pseudo-collection a bare domain opens.
const ALL_PRODUCTS_HANDLE = "all";

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

// Collections and products are read from the same feed, so a load that follows
// discovery (or the reverse) reuses one request. Short-lived, so a refresh sees
// changes.
const FEED_TTL_MS = 30_000;
const feeds = new Map();

export const clearFeedCache = () => feeds.clear();

const shopOf = (url) => {
  const match = url.hostname.match(SHOP_HOST);
  return match && !NOT_SHOPS.has(match[1].toLowerCase()) ? match[1].toLowerCase() : null;
};

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const asArray = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === "string" ? value.trim() : "");

// A price as a number, or NaN when the feed gave none: Number(null) is 0, which
// would turn a product with no price into a free one.
const toPrice = (value) => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
};

// A product that can't be bought yet is not in stock.
const NOT_BUYABLE_STATUSES = new Set(["sold-out", "coming-soon"]);

const CURRENCY_CODE = /^[A-Z]{3}$/;

// How long to wait for store.json. It is an optional extra and the products
// load alongside it, so a slow answer mustn't hold the shop up.
const STORE_INFO_TIMEOUT_MS = 5000;
// How much longer the products wait for it once they have arrived themselves.
// A slow answer then lands in the cached feed for the next read (see readFeed).
const STORE_INFO_GRACE_MS = 750;

// What the shop says about itself, from store.json: the currency its prices are
// in (the products feed has none), how many products it has and its categories
// in the shop's own order. All are optional extras, so any failure (or a slow
// answer) just means they are unknown, and products still load (prices then
// show with the default "$", and the categories come from the products).
async function readStoreInfo(shop, signal) {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), STORE_INFO_TIMEOUT_MS);
  const stop = () => timeout.abort();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await fetch(`${FEED_HOST}/${shop}/store.json`, { signal: timeout.signal });
    if (!response.ok) return {};
    const data = await response.json();
    const code = data?.currency?.code;
    const count = data?.products_count;
    return {
      categories: asArray(data?.categories).filter(isObject),
      currency: typeof code === "string" && CURRENCY_CODE.test(code) ? code : undefined,
      productsCount: Number.isInteger(count) && count > 0 ? count : undefined,
    };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

// Reads a shop's products. The signal is the shared request's own, not any one
// caller's (see loadFeed).
async function readProducts(shop, signal) {
  let response;
  try {
    response = await fetchWithRetry(`${FEED_HOST}/${shop}/products.json`, { signal });
  } catch (err) {
    throw await diagnoseFailure({ cause: err });
  }
  // Unlike other platforms' errors, these carry CORS headers, so the status is
  // readable and says what is wrong with no probe. The feed is the whole shop,
  // so a 404 means the shop itself is missing or closed, not a collection.
  if (response.status === 404 || response.status === 410) throw new StoreError("store-not-found", { status: response.status });
  if (!response.ok) throw await diagnoseFailure({ status: response.status });

  let data;
  try {
    data = await response.json();
  } catch (err) {
    throw err instanceof SyntaxError ? new StoreError("unsupported-platform", { cause: err }) : await diagnoseFailure({ cause: err });
  }
  if (!Array.isArray(data)) throw new StoreError("unsupported-platform");
  return data.filter(isObject);
}

// The two requests run side by side. Only the products can fail the load, and
// they aren't held for store.json: once they are in, it gets a short grace, and
// if it is later than that the feed goes ahead without the currency, count and
// categories (prices show with the default "$", the dropdown comes from the
// products) and picks them up when they arrive, for
// whoever reads this cached feed next.
async function readFeed(shop, signal) {
  const infoRequest = readStoreInfo(shop, signal);
  const products = await readProducts(shop, signal);
  const feed = { products };
  let timer;
  const arrived = infoRequest.then((info) => {
    Object.assign(feed, info);
    return true;
  });
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), STORE_INFO_GRACE_MS);
  });
  await Promise.race([arrived, late]);
  clearTimeout(timer);
  return feed;
}

// The shop's raw products and store info ({ products, currency?, productsCount?, categories? }),
// from the shared copy when it is fresh. The request belongs to no one caller:
// a caller that aborts just stops waiting, and the request itself is only
// cancelled (and forgotten, so a reload starts a new one rather than rejoining
// a stalled one) once every caller waiting on it has gone.
function loadFeed(shop, { signal, forceRefresh = false } = {}) {
  signal?.throwIfAborted();
  const cached = feeds.get(shop);
  let entry = cached && !forceRefresh && Date.now() - cached.at < FEED_TTL_MS ? cached : null;
  if (!entry) {
    // Drop shops last read long ago, so a long session doesn't hold every feed it has opened.
    for (const [key, old] of feeds) if (Date.now() - old.at >= FEED_TTL_MS) feeds.delete(key);
    const controller = new AbortController();
    const promise = readFeed(shop, controller.signal);
    entry = { at: Date.now(), promise, controller, waiting: 0, settled: false };
    feeds.set(shop, entry);
    const current = entry;
    promise.then(
      () => {
        // Fresh from when it arrived, not from when it was asked for.
        current.settled = true;
        current.at = Date.now();
      },
      () => {
        current.settled = true;
        if (feeds.get(shop) === current) feeds.delete(shop);
      }
    );
  }
  const waited = entry;
  // A caller with no signal never leaves, so it keeps the request alive.
  waited.waiting += 1;
  if (!signal) return waited.promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
      waited.waiting -= 1;
      if (waited.waiting === 0 && !waited.settled) {
        waited.controller.abort();
        if (feeds.get(shop) === waited) feeds.delete(shop);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    waited.promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

const toIsoDate = (value) => (typeof value === "string" && ISO_8601.test(value) && !Number.isNaN(Date.parse(value)) ? value : undefined);

// Maps one raw feed entry onto the neutral product shape. `currency` is the
// shop's ISO code, when known.
export function normalizeBigCartelProduct(raw, origin, currency) {
  const groups = asArray(raw.option_groups)
    .filter(isObject)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const soldOutProduct = NOT_BUYABLE_STATUSES.has(raw.status);
  const productPrice = toPrice(raw.price);
  const basePrice = Number.isFinite(toPrice(raw.default_price)) ? toPrice(raw.default_price) : productPrice;

  const variants = asArray(raw.options)
    .filter(isObject)
    .map((option) => {
      const values = asArray(option.option_group_values).filter(isObject);
      const valueOf = (group) => text(values.find((v) => v.option_group_id === group.id)?.name);
      const optionValues = groups.map(valueOf);
      while (optionValues.length > 0 && optionValues[optionValues.length - 1] === "") optionValues.pop();
      // An option with no price of its own takes the product's current price,
      // then its regular one; with neither there is no price to show, and the
      // variant is dropped below.
      const optionPrice = toPrice(option.price);
      const price = Number.isFinite(optionPrice) ? optionPrice : Number.isFinite(productPrice) ? productPrice : basePrice;
      return {
        id: option.id,
        title: groups.length ? text(option.name) : "",
        price,
        // `on_sale` is set on products that aren't discounted, so a compare-at
        // price needs both the flag and a base price above this option's.
        compareAtPrice: raw.on_sale === true && basePrice > price ? basePrice : null,
        available: option.sold_out !== true && !soldOutProduct,
        options: optionValues,
      };
    })
    .filter((variant) => Number.isFinite(variant.price));

  const images = asArray(raw.images)
    .filter(isObject)
    .map((image) => ({ url: image.secure_url ?? image.url }))
    .filter((image) => typeof image.url === "string");
  const permalink = text(raw.permalink);

  return {
    id: raw.id,
    handle: permalink,
    title: text(raw.name),
    url: permalink ? `${origin}/product/${permalink}` : null,
    images,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    vendors: asArray(raw.artists).map((artist) => text(artist?.name)).filter(Boolean),
    categories: asArray(raw.categories).map((category) => text(category?.name)).filter(Boolean),
    tags: [],
    ...(currency ? { currency } : {}),
    available: variants.some((v) => v.available),
    ...(toIsoDate(raw.created_at) ? { createdAt: raw.created_at } : {}),
    variants,
    options: groups.map((group) => ({
      name: text(group.name),
      values: asArray(group.values)
        .map((value) => text(value?.name))
        .filter(Boolean),
    })),
  };
}

// Pages of a shop: its listing (/products) is "all"; a category is
// /category/{permalink}. Anything else (the root, a product page) is a bare store.
function parseUrl(url) {
  const origin = url.origin;
  const category = url.pathname.match(/^\/category\/([^/]+)\/?$/i);
  if (category) {
    try {
      return { origin, collection: decodeURIComponent(category[1]) };
    } catch {
      return { origin, collection: category[1] };
    }
  }
  if (/^\/products(\.json)?\/?$/i.test(url.pathname)) return { origin, collection: ALL_PRODUCTS_HANDLE };
  return { origin, collection: null };
}

const inCategory = (raw, permalink) =>
  asArray(raw.categories).some((category) => text(category?.permalink).toLowerCase() === permalink.toLowerCase());

async function fetchCollection(collectionUrl, { signal, onProgress } = {}) {
  const url = new URL(collectionUrl);
  const { origin, collection } = parseUrl(url);
  const shop = shopOf(url);
  if (!shop || !collection) throw new Error("Please enter a valid Big Cartel shop or category URL");

  let loaded;
  try {
    loaded = await loadFeed(shop, { signal });
  } catch (err) {
    if (isAbort(err, signal)) throw err;
    return { products: [], pageError: err, truncated: false };
  }
  const { products: feed, currency, productsCount } = loaded;

  const matching = collection === ALL_PRODUCTS_HANDLE ? feed : feed.filter((raw) => inCategory(raw, collection));
  // The shop answered but has no such category: tell the user it's the
  // collection that's missing, not that the shop returned nothing.
  const pageError = matching.length === 0 && feed.length > 0 ? new StoreError("not-found") : null;
  const products = matching.map((raw) => normalizeBigCartelProduct(raw, origin, currency));
  onProgress?.({ loaded: products.length });
  // The feed can't be paged, so the shop's own count is the only sign it was cut
  // short. Only a shortfall counts: one shop reports a count of 0 while its feed
  // holds products, so a count below what loaded must not warn. The count is for
  // the whole shop, so it says nothing about a category.
  const truncated = collection === ALL_PRODUCTS_HANDLE && productsCount !== undefined && feed.length < productsCount;
  return { products, pageError, truncated };
}

// The shop's categories (its own order from store.json, else those in use sorted
// by name), with how many products each holds, preceded by the
// "all" pseudo-collection so a bare domain auto-loads.
async function listCollections(origin, signal, { forceRefresh = false } = {}) {
  const shop = shopOf(new URL(origin));
  if (!shop) throw new StoreError("unsupported-platform");
  const { products: feed, categories: shopCategories = [] } = await loadFeed(shop, { signal, forceRefresh });

  const categories = new Map();
  for (const raw of feed) {
    const seen = new Set();
    for (const category of asArray(raw.categories)) {
      const handle = text(category?.permalink);
      // A category whose permalink is "all" would share a handle with the
      // pseudo-collection, and loading it means loading everything anyway.
      if (!handle || handle.toLowerCase() === ALL_PRODUCTS_HANDLE || seen.has(handle.toLowerCase())) continue;
      seen.add(handle.toLowerCase());
      const entry = categories.get(handle.toLowerCase()) ?? { handle, title: text(category.name) || handle, products_count: 0 };
      entry.products_count += 1;
      categories.set(handle.toLowerCase(), entry);
    }
  }
  // The shop's own list and order, when store.json gave one. Counts come from
  // the products, as store.json has none. A category the products use but the
  // list lacks still follows, so nothing is unreachable.
  const sorted = [];
  for (const category of shopCategories) {
    const handle = text(category.permalink);
    const key = handle.toLowerCase();
    if (!handle || key === ALL_PRODUCTS_HANDLE) continue;
    // A listed category with no products (an empty one, which the shop's own
    // pages don't show) would only open an empty page, so it is left out.
    const used = categories.get(key);
    if (!used) continue;
    categories.delete(key);
    sorted.push({ handle, title: text(category.name) || used.title, products_count: used.products_count });
  }
  sorted.push(...[...categories.values()].sort((a, b) => compareText(a.title, b.title)));
  return {
    collections: [{ handle: ALL_PRODUCTS_HANDLE, title: "All Products", products_count: feed.length }, ...sorted],
    allProductsHandle: ALL_PRODUCTS_HANDLE,
  };
}

/** @type {import("./types").PlatformAdapter} */
export const bigcartelAdapter = {
  id: PLATFORM_ID,
  name: "Big Cartel",
  labels: { vendors: "Artists", categories: "Category" },
  capabilities: {
    vendors: true,
    categories: true,
    tags: false,
    variantOptions: true,
    variantStock: true,
    collectionDiscovery: true,
  },
  supportNote: "If this is a Big Cartel shop, sorry: StoreLens can only read ones at a shopname.bigcartel.com address, not on their own domain.",
  // A shop is recognised from its *.bigcartel.com address alone. A custom domain
  // can't be mapped to a shop name from the URL, so it isn't supported.
  matchesUrl: (url) => shopOf(url) !== null,
  parseUrl,
  collectionUrl: (origin, collection) =>
    collection === ALL_PRODUCTS_HANDLE ? `${origin}/products` : `${origin}/category/${encodeURIComponent(collection)}`,
  listCollections,
  fetchCollection,
};
