import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  clearCurrencyCache,
  getCollectionJsonUrl,
  normalizeShopifyProduct,
  shopifyAdapter,
} from "./shopify";
import { cancelledError } from "@/lib/errors";
import { loadCollectionsCache } from "@/lib/store";
import { collectionsPage, product, variant } from "../__fixtures__/shopify";

import { jsonResponse, memoryStorage } from "../__fixtures__/test-helpers";

const ORIGIN = "https://shop.example.com";

// Routes the two Shopify endpoints discovery uses. `listing` is a function of
// the page number returning a response or throwing; `allProducts` maps a
// handle to whether its /products.json?limit=1 probe returns a product.
function routedFetch({ listing, probes = {} }) {
  return vi.fn(async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/collections.json")) {
      return listing(Number(u.searchParams.get("page")));
    }
    const m = u.pathname.match(/\/collections\/([^/]+)\/products\.json$/);
    if (m) {
      return probes[m[1]]
        ? jsonResponse({ products: [{ id: 1 }] })
        : jsonResponse({}, { ok: false, status: 404 });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

// Calls other than the optional single-product currency read.
const feedCalls = (fetchMock) => fetchMock.mock.calls.filter(([url]) => !/\/products\/[^/]+\.json$/.test(url)).length;

const probeUrls = (fetchMock) =>
  fetchMock.mock.calls.map(([url]) => url).filter((u) => u.includes("/products.json"));

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  clearCurrencyCache();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("parseUrl", () => {
  const parse = (path) => shopifyAdapter.parseUrl(new URL(`https://shop.example.com${path}`));

  it("returns the origin and the collection handle from /collections/<handle>", () => {
    expect(parse("/collections/tees")).toEqual({ origin: ORIGIN, collection: "tees" });
    expect(parse("/collections/tees/products.json").collection).toBe("tees");
    expect(parse("/collections/tees/").collection).toBe("tees");
  });

  it("returns a null collection for the root and non-collection paths", () => {
    expect(parse("/").collection).toBeNull();
    expect(parse("/products/tee").collection).toBeNull();
    expect(parse("/collections").collection).toBeNull();
  });

  it("decodes and lowercases the handle", () => {
    expect(parse("/collections/%E6%96%B0%E5%93%81").collection).toBe("新品");
    expect(parse("/collections/Tees").collection).toBe("tees");
    expect(parse("/collections/%E0%A4%A").collection).toBe("%e0%a4%a");
    expect(shopifyAdapter.collectionUrl(ORIGIN, "新品")).toBe(`${ORIGIN}/collections/%E6%96%B0%E5%93%81`);
  });

  it("ignores a query string and a product path after the collection", () => {
    expect(parse("/collections/tees/products/blue-tee").collection).toBe("tees");
    expect(shopifyAdapter.parseUrl(new URL(`${ORIGIN}/collections/tees?page=2&utm=x`)).collection).toBe("tees");
  });

  it("reads filter pages and tag filters as a bare store, not a collection", () => {
    expect(shopifyAdapter.parseUrl(new URL(`${ORIGIN}/collections/vendors?q=Acme`))).toEqual({ origin: ORIGIN, collection: null });
    expect(parse("/collections/types").collection).toBeNull();
    expect(parse("/collections/tees/red")).toEqual({ origin: ORIGIN, collection: null });
    expect(parse("/en-nz/collections/all/red+blue")).toEqual({ origin: `${ORIGIN}/en-nz`, collection: null });
  });

  it("keeps the port in the origin", () => {
    expect(shopifyAdapter.parseUrl(new URL("http://localhost:3000/collections/all"))).toEqual({
      origin: "http://localhost:3000",
      collection: "all",
    });
  });

  describe("locale prefixes (Shopify Markets)", () => {
    it("keeps the locale as part of the origin and finds the collection after it", () => {
      expect(parse("/en-nz/collections/all/products")).toEqual({
        origin: `${ORIGIN}/en-nz`,
        collection: "all",
      });
      expect(parse("/fr/collections/tees")).toEqual({ origin: `${ORIGIN}/fr`, collection: "tees" });
      expect(parse("/pt-br/collections/tees").origin).toBe(`${ORIGIN}/pt-br`);
    });

    it("accepts an upper-case locale", () => {
      expect(parse("/EN-NZ/collections/all").origin).toBe(`${ORIGIN}/EN-NZ`);
    });

    it("does not treat longer first segments as a locale", () => {
      expect(parse("/products/collections/tees")).toEqual({ origin: ORIGIN, collection: null });
      expect(parse("/shop/collections/tees")).toEqual({ origin: ORIGIN, collection: null });
    });

    it("treats a locale-only root as that market's bare store", () => {
      expect(parse("/en-nz")).toEqual({ origin: `${ORIGIN}/en-nz`, collection: null });
      expect(parse("/en-nz/")).toEqual({ origin: `${ORIGIN}/en-nz`, collection: null });
      expect(parse("/fr")).toEqual({ origin: `${ORIGIN}/fr`, collection: null });
    });

    it("does not treat other short root pages as a locale", () => {
      for (const path of ["/faq", "/shop", "/about", "/", "/en-nz/pages/about"]) {
        expect(parse(path).origin).toBe(ORIGIN);
      }
    });

    it("round-trips through collectionUrl so the locale carries into the request", () => {
      const { origin, collection } = parse("/en-nz/collections/all/products");
      const collectionUrl = shopifyAdapter.collectionUrl(origin, collection);
      expect(collectionUrl).toBe(`${ORIGIN}/en-nz/collections/all`);
      expect(getCollectionJsonUrl(collectionUrl)).toBe(`${ORIGIN}/en-nz/collections/all/products.json`);
    });
  });
});

describe("collectionUrl", () => {
  it("builds /collections/<handle> on the origin", () => {
    expect(shopifyAdapter.collectionUrl(ORIGIN, "tees")).toBe(`${ORIGIN}/collections/tees`);
  });
});

describe("getCollectionJsonUrl", () => {
  it("appends products.json to a collection URL", () => {
    expect(getCollectionJsonUrl("https://shop.example.com/collections/tees")).toBe(
      "https://shop.example.com/collections/tees/products.json"
    );
  });

  it("handles a trailing slash and drops the query string", () => {
    expect(getCollectionJsonUrl("https://shop.example.com/collections/tees/?sort=1")).toBe(
      "https://shop.example.com/collections/tees/products.json"
    );
  });

  it("keeps the host's port", () => {
    expect(getCollectionJsonUrl("http://localhost:3000/collections/all")).toBe(
      "http://localhost:3000/collections/all/products.json"
    );
  });

  it("throws the Shopify-specific message for non-collection or invalid URLs", () => {
    const message = "Please enter a valid Shopify collection URL";
    expect(() => getCollectionJsonUrl("https://shop.example.com/products/tee")).toThrow(message);
    expect(() => getCollectionJsonUrl("https://shop.example.com")).toThrow(message);
    expect(() => getCollectionJsonUrl("not a url")).toThrow(message);
  });
});

describe("normalizeShopifyProduct", () => {
  const normalize = (raw) => normalizeShopifyProduct(raw, "https://Shop.Example.com:8443");

  it("maps a raw product onto the neutral shape", () => {
    const raw = product({
      id: 7,
      title: "Acme Tee",
      handle: "acme-tee",
      body_html: "<p>Soft</p>",
      vendor: "Acme",
      product_type: "Shirts",
      tags: ["a", "b"],
      created_at: "2026-03-01T00:00:00-00:00",
      images: [{ src: "https://example.com/1.jpg" }, { src: "https://example.com/2.jpg" }],
      options: [{ name: "Size", values: ["S", "M"] }, { name: "Color", values: ["Blue"] }],
      variants: [
        variant({ id: 1, title: "S / Blue", price: "20.00", compare_at_price: "25.00", option1: "S", option2: "Blue" }),
        variant({ id: 2, title: "M / Blue", price: "22.50", available: false, option1: "M", option2: "Blue" }),
      ],
    });

    expect(normalize(raw)).toEqual({
      id: 7,
      handle: "acme-tee",
      title: "Acme Tee",
      url: "https://shop.example.com/products/acme-tee",
      images: [{ url: "https://example.com/1.jpg" }, { url: "https://example.com/2.jpg" }],
      description: "<p>Soft</p>",
      vendors: ["Acme"],
      categories: ["Shirts"],
      tags: ["a", "b"],
      available: true,
      createdAt: "2026-03-01T00:00:00-00:00",
      variants: [
        { id: 1, title: "S / Blue", price: 20, compareAtPrice: 25, available: true, options: ["S", "Blue"] },
        { id: 2, title: "M / Blue", price: 22.5, compareAtPrice: null, available: false, options: ["M", "Blue"] },
      ],
      options: [
        { name: "Size", values: ["S", "M"] },
        { name: "Color", values: ["Blue"] },
      ],
    });
  });

  it("builds an https link on the hostname (no port), as before adapters", () => {
    expect(normalize(product({ handle: "x" })).url).toBe("https://shop.example.com/products/x");
  });

  it("has no link without a handle", () => {
    expect(normalize(product({ handle: "" })).url).toBeNull();
  });

  it("uses empty lists for missing vendor, product type and tags", () => {
    const n = normalize(product({ vendor: "", product_type: "", tags: undefined }));
    expect(n.vendors).toEqual([]);
    expect(n.categories).toEqual([]);
    expect(n.tags).toEqual([]);
  });

  it("is unavailable when no variant is available", () => {
    const n = normalize(product({ variants: [variant({ available: false })] }));
    expect(n.available).toBe(false);
  });

  it("drops trailing empty option slots", () => {
    const n = normalize(
      product({
        options: [{ name: "Size", values: ["S"] }],
        variants: [variant({ option1: "S", option2: null, option3: null })],
      })
    );
    expect(n.variants[0].options).toEqual(["S"]);
  });

  describe("the Title / Default Title placeholder option", () => {
    it("is dropped: the product has no real options", () => {
      const n = normalize(
        product({
          options: [{ name: "Title", values: ["Default Title"] }],
          variants: [variant({ title: "Default Title", option1: "Default Title" })],
        })
      );
      expect(n.options).toEqual([]);
      expect(n.variants[0].options).toEqual([]);
      // The placeholder's "Default Title" isn't a name worth showing.
      expect(n.variants[0].title).toBe("");
    });

    it("is kept when Title has real values", () => {
      const n = normalize(
        product({
          options: [{ name: "Title", values: ["Hardback", "Paperback"] }],
          variants: [variant({ option1: "Hardback" })],
        })
      );
      expect(n.options).toEqual([{ name: "Title", values: ["Hardback", "Paperback"] }]);
      expect(n.variants[0].options).toEqual(["Hardback"]);
    });

    it("is kept when the product has other options too", () => {
      const n = normalize(
        product({
          options: [{ name: "Title", values: ["Default Title"] }, { name: "Size", values: ["S"] }],
          variants: [variant({ option1: "Default Title", option2: "S" })],
        })
      );
      expect(n.options.map((o) => o.name)).toEqual(["Title", "Size"]);
    });
  });

  it.each([
    ["null", null],
    ["an empty string", ""],
    ["zero (\"0.00\")", "0.00"],
    ["non-numeric", "n/a"],
  ])("treats a compare_at_price of %s as no compare price", (_label, value) => {
    const n = normalize(product({ variants: [variant({ compare_at_price: value })] }));
    expect(n.variants[0].compareAtPrice).toBeNull();
  });

  it("keeps a real compare_at_price", () => {
    const n = normalize(product({ variants: [variant({ compare_at_price: "12.50" })] }));
    expect(n.variants[0].compareAtPrice).toBe(12.5);
  });

  it("accepts tags as an array or a comma-separated string", () => {
    expect(normalize(product({ tags: ["a", "b"] })).tags).toEqual(["a", "b"]);
    expect(normalize(product({ tags: "summer, cotton ,, gift" })).tags).toEqual(["summer", "cotton", "gift"]);
    expect(normalize(product({ tags: "" })).tags).toEqual([]);
    expect(normalize(product({ tags: null })).tags).toEqual([]);
  });
});

// Runs a call that may sleep between retries to completion on fake timers.
async function settled(promise) {
  await vi.runAllTimersAsync();
  return promise;
}

describe("normalizeShopifyProduct with malformed entries", () => {
  const normalize = (raw) => normalizeShopifyProduct(raw, "https://shop.example.com");

  it("skips a null variant, option or image instead of throwing", () => {
    const n = normalize(
      product({
        options: [null, { name: "Size", values: ["S"] }],
        variants: [null, variant({ option1: "S" })],
        images: [null, { src: "https://example.com/a.jpg" }],
      })
    );
    expect(n.variants).toHaveLength(1);
    expect(n.options).toEqual([{ name: "Size", values: ["S"] }]);
    expect(n.images).toEqual([{ url: "https://example.com/a.jpg" }]);
  });

  it("drops a variant whose price can't be read instead of passing NaN on", () => {
    const n = normalize(product({ variants: [variant({ price: null }), variant({ price: "abc" }), variant({ price: "12.00" })] }));
    expect(n.variants.map((v) => v.price)).toEqual([12]);
  });

  it("treats a missing available field as available, and only false as sold out", () => {
    const v = variant();
    delete v.available;
    expect(normalize(product({ variants: [v] })).available).toBe(true);
    expect(normalize(product({ variants: [variant({ available: false })] })).available).toBe(false);
  });
});

describe("fetchCollection", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const COLLECTION = `${ORIGIN}/collections/tees`;
  const rawProducts = (n, start = 0) =>
    Array.from({ length: n }, (_, i) => product({ id: start + i, handle: `p-${start + i}` }));

  const pagedFetch = (pages) =>
    vi.fn(async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      const body = pages[page - 1];
      if (body === undefined) return jsonResponse({ products: [] });
      if (body instanceof Error) throw body;
      if (typeof body === "number") return jsonResponse({}, { ok: false, status: body });
      return jsonResponse({ products: body });
    });

  it("requests pages of 250 from the collection's products.json", async () => {
    const fetchMock = pagedFetch([rawProducts(3)]);
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(fetchMock.mock.calls[0][0]).toBe(`${COLLECTION}/products.json?page=1&limit=250`);
    expect(result.products).toHaveLength(3);
    expect(result).toMatchObject({ pageError: null, truncated: false });
  });

  it("shows the rest of a page that has a null product in it", async () => {
    vi.stubGlobal("fetch", pagedFetch([[product({ handle: "a" }), null, product({ handle: "b" })]]));
    const result = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(result.pageError).toBeNull();
    expect(result.products.map((p) => p.handle)).toEqual(["a", "b"]);
  });

  it("keeps a locale prefix in the request URL", async () => {
    const fetchMock = pagedFetch([rawProducts(1)]);
    vi.stubGlobal("fetch", fetchMock);

    await shopifyAdapter.fetchCollection(`${ORIGIN}/en-nz/collections/tees`);
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/en-nz/collections/tees/products.json?page=1&limit=250`);
  });

  it("keeps the locale prefix on product links", async () => {
    vi.stubGlobal("fetch", pagedFetch([[product({ handle: "tee" })]]));
    const { products } = await shopifyAdapter.fetchCollection(`${ORIGIN}/en-nz/collections/tees`);
    expect(products[0].url).toBe(`${ORIGIN}/en-nz/products/tee`);
  });

  it("returns normalized products", async () => {
    vi.stubGlobal("fetch", pagedFetch([[product({ id: 1, handle: "tee", vendor: "Acme" })]]));
    const { products } = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(products[0]).toMatchObject({
      handle: "tee",
      vendors: ["Acme"],
      url: "https://shop.example.com/products/tee",
    });
  });

  it("keeps paging while pages are full and stops on a short page", async () => {
    const fetchMock = pagedFetch([rawProducts(250), rawProducts(250, 250), rawProducts(10, 500)]);
    vi.stubGlobal("fetch", fetchMock);

    const { products } = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(products).toHaveLength(510);
    expect(feedCalls(fetchMock)).toBe(3);
  });

  it("stops on an empty page", async () => {
    const fetchMock = pagedFetch([rawProducts(250), []]);
    vi.stubGlobal("fetch", fetchMock);

    const { products } = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(products).toHaveLength(250);
    expect(feedCalls(fetchMock)).toBe(2);
  });

  it("keeps what loaded and reports the error when a later page fails", async () => {
    const fetchMock = pagedFetch([rawProducts(250), 500]);
    vi.stubGlobal("fetch", fetchMock);

    const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
    expect(result.products).toHaveLength(250);
    expect(result.pageError).toMatchObject({ kind: "server-error", status: 500 });
    expect(result.truncated).toBe(false);
    // A later page doesn't probe: the store already proved readable.
    expect(fetchMock.mock.calls.some(([url]) => new URL(url).pathname === "/products.json")).toBe(false);
  });

  it("doesn't call a later page's 404 a missing collection", async () => {
    vi.stubGlobal("fetch", pagedFetch([rawProducts(250), 404]));
    const result = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(result.products).toHaveLength(250);
    expect(result.pageError).toMatchObject({ kind: "empty", status: 404 });
  });

  it("retries a page that is rate limited, then carries on", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => (/\/products\/[^/]+\.json$/.test(url) ? jsonResponse({}) : ++calls === 1 ? jsonResponse({}, { ok: false, status: 429 }) : jsonResponse({ products: rawProducts(2) })))
    );
    const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
    expect(result.products).toHaveLength(2);
    expect(result.pageError).toBeNull();
    expect(calls).toBe(2);
  });

  it("reports rate limiting once retries run out", async () => {
    vi.stubGlobal("fetch", pagedFetch([rawProducts(250), 429]));
    const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
    expect(result.products).toHaveLength(250);
    expect(result.pageError.kind).toBe("rate-limited");
  });

  it("reports the running product count as pages arrive", async () => {
    vi.stubGlobal("fetch", pagedFetch([rawProducts(250), rawProducts(10, 250)]));
    const onProgress = vi.fn();
    await shopifyAdapter.fetchCollection(COLLECTION, { onProgress });
    expect(onProgress.mock.calls.map(([p]) => p.loaded)).toEqual([250, 260]);
  });

  describe("the currency of the prices served (single product .json)", () => {
    // Serves products for the feed and `single` for a product's .json (a response, or a function throwing/never settling).
    const withSingle = (single) =>
      vi.fn(async (url, init) => {
        const u = new URL(url);
        if (/\/products\/[^/]+\.json$/.test(u.pathname)) return typeof single === "function" ? single(init) : single;
        return jsonResponse({ products: rawProducts(2) });
      });
    const priced = (code, extra = {}) => jsonResponse({ product: { variants: [{ price: "1.00", price_currency: code, ...extra }] } });
    const currencies = (r) => r.products.map((p) => p.currency);
    const singleUrls = (fetchMock) => fetchMock.mock.calls.map(([u]) => u).filter((u) => /\/products\/[^/]+\.json$/.test(u));

    it("sets the currency on every product from the first product's .json", async () => {
      const fetchMock = withSingle(priced("NZD"));
      vi.stubGlobal("fetch", fetchMock);
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(currencies(result)).toEqual(["NZD", "NZD"]);
      expect(fetchMock.mock.calls[0][0]).toContain("/products.json");
      expect(singleUrls(fetchMock)).toEqual([`${ORIGIN}/products/p-0.json`]);
    });

    it("never reads /meta.json, whose base currency can differ from the prices served", async () => {
      const fetchMock = withSingle(priced("NZD"));
      vi.stubGlobal("fetch", fetchMock);
      await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(fetchMock.mock.calls.some(([u]) => u.includes("meta.json"))).toBe(false);
    });

    it("reads it under a locale path, so a market's currency is named", async () => {
      const fetchMock = withSingle(priced("CAD"));
      vi.stubGlobal("fetch", fetchMock);
      const result = await settled(shopifyAdapter.fetchCollection(`${ORIGIN}/en-ca/collections/tees`));
      expect(currencies(result)).toEqual(["CAD", "CAD"]);
      expect(singleUrls(fetchMock)).toEqual([`${ORIGIN}/en-ca/products/p-0.json`]);
    });

    it("stops paging a collection that ignores the page number", async () => {
      const fetchMock = vi.fn(async (url) =>
        /\/products\/[^/]+\.json$/.test(url) ? priced("USD") : jsonResponse({ products: rawProducts(250) })
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(result.products).toHaveLength(250);
      expect(feedCalls(fetchMock)).toBe(2);
      expect(result).toMatchObject({ pageError: null, truncated: false });
    });

    it("reads it once, however many pages there are", async () => {
      const fetchMock = vi.fn(async (url) => {
        if (/\/products\/[^/]+\.json$/.test(url)) return priced("USD");
        const page = Number(new URL(url).searchParams.get("page"));
        return jsonResponse({ products: page === 1 ? rawProducts(250) : rawProducts(3, 250) });
      });
      vi.stubGlobal("fetch", fetchMock);
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(result.products).toHaveLength(253);
      expect(singleUrls(fetchMock)).toHaveLength(1);
      expect(currencies(result).every((c) => c === "USD")).toBe(true);
    });

    it("reads it once per market across loads, and asks again after a failure", async () => {
      let fail = true;
      const fetchMock = vi.fn(async (url) => {
        if (/\/products\/[^/]+\.json$/.test(url)) return fail ? jsonResponse({}, { ok: false, status: 500 }) : priced("USD");
        return jsonResponse({ products: rawProducts(2) });
      });
      vi.stubGlobal("fetch", fetchMock);
      await settled(shopifyAdapter.fetchCollection(COLLECTION));
      fail = false;
      await settled(shopifyAdapter.fetchCollection(COLLECTION));
      const second = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(second.products.every((p) => p.currency === "USD")).toBe(true);
      expect(singleUrls(fetchMock)).toHaveLength(2);
    });

    it("encodes the handle in the request", async () => {
      const fetchMock = vi.fn(async (url) =>
        /\/products\/[^/]+\.json$/.test(url) ? priced("USD") : jsonResponse({ products: [product({ id: 1, handle: "a b/c" })] })
      );
      vi.stubGlobal("fetch", fetchMock);
      await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(singleUrls(fetchMock)).toEqual([`${ORIGIN}/products/a%20b%2Fc.json`]);
    });

    it("skips products without a handle and reads nothing when none has one", async () => {
      const noHandle = vi.fn(async () => jsonResponse({ products: [product({ id: 1, handle: undefined })] }));
      vi.stubGlobal("fetch", noHandle);
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(currencies(result)).toEqual([undefined]);
      expect(noHandle).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["the request throws", () => { throw new TypeError("blocked"); }],
      ["a non-OK response", jsonResponse({}, { ok: false, status: 404 })],
      ["a body that isn't JSON", { ok: true, status: 200, json: async () => { throw new SyntaxError("x"); } }],
      ["a wrong shape", jsonResponse(["USD"])],
      ["no product", jsonResponse({})],
      ["no variants", jsonResponse({ product: {} })],
      ["variants that aren't a list", jsonResponse({ product: { variants: "USD" } })],
      ["a variant without a currency", jsonResponse({ product: { variants: [{ price: "1.00" }] } })],
      ["a currency that isn't a 3-letter code", priced("usd")],
      ["a currency that isn't a string", priced(5)],
      ["a null body", jsonResponse(null)],
    ])("still loads the products with the default when the product's .json gives %s", async (_, single) => {
      vi.stubGlobal("fetch", withSingle(single));
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(result.products).toHaveLength(2);
      expect(result.pageError).toBeNull();
      expect(currencies(result)).toEqual([undefined, undefined]);
    });

    it("applies an answer that arrives inside the 2s grace", async () => {
      vi.stubGlobal("fetch", withSingle(() => new Promise((resolve) => setTimeout(() => resolve(priced("NZD")), 1500))));
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(currencies(result)).toEqual(["NZD", "NZD"]);
    });

    it("falls back to the default when the answer comes after the grace", async () => {
      vi.stubGlobal("fetch", withSingle(() => new Promise((resolve) => setTimeout(() => resolve(priced("NZD")), 2500))));
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(currencies(result)).toEqual([undefined, undefined]);
    });

    it("passes the caller's signal on, and skips the wait when the load was cancelled", async () => {
      const controller = new AbortController();
      let readSignal;
      vi.stubGlobal("fetch", vi.fn(async (url, init) => {
        if (/\/products\/[^/]+\.json$/.test(url)) {
          readSignal = init.signal;
          return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        }
        const page = Number(new URL(url).searchParams.get("page"));
        if (page === 1) return jsonResponse({ products: rawProducts(250) });
        controller.abort(cancelledError());
        return jsonResponse({ products: rawProducts(250, 250) });
      }));
      const result = await shopifyAdapter.fetchCollection(COLLECTION, { signal: controller.signal });
      expect(result.pageError?.kind).toBe("cancelled");
      expect(readSignal.aborted).toBe(true);
      expect(currencies(result).every((c) => c === undefined)).toBe(true);
    });

    it("still loads the products with the default when the product's .json never answers", async () => {
      vi.stubGlobal("fetch", withSingle((init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))));
      const result = await settled(shopifyAdapter.fetchCollection(COLLECTION));
      expect(result.products).toHaveLength(2);
      expect(currencies(result)).toEqual([undefined, undefined]);
    });
  });

  describe("when the first page fails", () => {
    // Routes the collection page and the store-wide probe separately.
    const routed = ({ page, probe }) =>
      vi.fn(async (url) => {
        const isProbe = new URL(url).pathname === "/products.json";
        const handler = isProbe ? probe : page;
        if (handler instanceof Error) throw handler;
        return jsonResponse(handler.body ?? {}, { ok: handler.status === 200, status: handler.status });
      });

    it("is not-found when the store itself is readable", async () => {
      vi.stubGlobal("fetch", routed({ page: { status: 404 }, probe: { status: 200, body: { products: [] } } }));
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.products).toEqual([]);
      expect(result.pageError).toMatchObject({ kind: "not-found", status: 404 });
    });

    it("probes the plain origin, not a locale path", async () => {
      const fetchMock = routed({ page: { status: 404 }, probe: { status: 200 } });
      vi.stubGlobal("fetch", fetchMock);
      await shopifyAdapter.fetchCollection(`${ORIGIN}/en-nz/collections/tees`);
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain(`${ORIGIN}/products.json?limit=1`);
    });

    it("is unsupported-platform when the store has no product listing either", async () => {
      vi.stubGlobal("fetch", routed({ page: { status: 404 }, probe: { status: 404 } }));
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("unsupported-platform");
    });

    it("is blocked-or-offline when nothing can be read from the browser", async () => {
      vi.stubGlobal("fetch", routed({ page: new TypeError("Failed to fetch"), probe: new TypeError("Failed to fetch") }));
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("blocked-or-offline");
      expect(result.pageError.cause).toBeInstanceOf(TypeError);
    });

    it("is locked for a 403, without probing", async () => {
      const fetchMock = routed({ page: { status: 403 }, probe: { status: 200 } });
      vi.stubGlobal("fetch", fetchMock);
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("locked");
      expect(feedCalls(fetchMock)).toBe(1);
    });

    it("is unsupported-platform when the response isn't JSON", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("Unexpected token <")) })));
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("unsupported-platform");
    });

    it("is blocked-or-offline when the body can't be read to the end", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url) => {
          if (new URL(url).pathname === "/products.json") throw new TypeError("Failed to fetch");
          return { ok: true, status: 200, json: async () => Promise.reject(new TypeError("network error")) };
        })
      );
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("blocked-or-offline");
    });

    it("rethrows an abort that happens while the body is read", async () => {
      const controller = new AbortController();
      const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => {
            controller.abort();
            throw abort;
          },
        }))
      );
      await expect(shopifyAdapter.fetchCollection(COLLECTION, { signal: controller.signal })).rejects.toBe(abort);
    });

    it("is unsupported-platform when the JSON has no products list", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ message: "hello" })));
      const result = await shopifyAdapter.fetchCollection(COLLECTION);
      expect(result.pageError.kind).toBe("unsupported-platform");
    });

    it("does not report a diagnosis for a cancelled load", async () => {
      const controller = new AbortController();
      const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url) => {
          if (new URL(url).pathname === "/products.json") throw abort;
          controller.abort();
          return jsonResponse({}, { ok: false, status: 404 });
        })
      );
      await expect(shopifyAdapter.fetchCollection(COLLECTION, { signal: controller.signal })).rejects.toBe(abort);
    });
  });

  it("reports truncation when the page limit is reached with more to come", async () => {
    const fetchMock = pagedFetch([rawProducts(250), rawProducts(250, 250), rawProducts(250, 500)]);
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.fetchCollection(COLLECTION, { maxPages: 2 });
    expect(result.products).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(feedCalls(fetchMock)).toBe(2);
  });

  it("is not truncated when the last allowed page is short", async () => {
    vi.stubGlobal("fetch", pagedFetch([rawProducts(250), rawProducts(5, 250)]));
    const result = await shopifyAdapter.fetchCollection(COLLECTION, { maxPages: 2 });
    expect(result.truncated).toBe(false);
  });

  it("throws the Shopify URL error for a non-collection URL, before fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(shopifyAdapter.fetchCollection(`${ORIGIN}/products/tee`)).rejects.toThrow(
      "Please enter a valid Shopify collection URL"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rethrows an abort instead of reporting it as a page error", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        controller.abort();
        throw abort;
      })
    );

    await expect(shopifyAdapter.fetchCollection(COLLECTION, { signal: controller.signal })).rejects.toBe(abort);
  });

  it("treats a failure while not aborted as a page error", async () => {
    vi.stubGlobal("fetch", pagedFetch([rawProducts(250), new Error("network down")]));
    const result = await shopifyAdapter.fetchCollection(COLLECTION);
    expect(result.products).toHaveLength(250);
    expect(result.pageError.kind).toBe("blocked-or-offline");
    expect(result.pageError.cause.message).toBe("network down");
  });
});

describe("listCollections when the first path segment may not be a locale", () => {
  const PLAIN = ORIGIN;
  const LOCALE = `${ORIGIN}/uk`;
  const tees = collectionsPage([["tees", "Tees", 5]]);

  // Serves /collections.json (and the all-products probes) only for the
  // origins marked as working; everything else is a 404.
  const storeFetch = ({ plainWorks = false, localeWorks = false, localeEmpty = false }) =>
    vi.fn(async (url) => {
      const u = new URL(url);
      const underLocale = u.pathname.startsWith("/uk/");
      if (u.pathname.endsWith("/collections.json")) {
        if (underLocale ? localeWorks : plainWorks) return jsonResponse(tees);
        if (underLocale && localeEmpty) return jsonResponse({ collections: [] });
      }
      return jsonResponse({}, { ok: false, status: 404 });
    });
  const calledUnderLocale = (fetchMock) =>
    fetchMock.mock.calls.some(([url]) => new URL(url).pathname.startsWith("/uk/"));

  it("uses the locale origin when it works, and never asks for the plain one", async () => {
    const fetchMock = storeFetch({ localeWorks: true });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(LOCALE);
    expect(result.collections.map((c) => c.handle)).toEqual(["tees"]);
    expect(result.origin).toBeUndefined();
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.startsWith("/uk/"))).toBe(true);
  });

  it("falls back to the plain origin when the locale one has nothing, and says so", async () => {
    vi.stubGlobal("fetch", storeFetch({ plainWorks: true }));

    const result = await shopifyAdapter.listCollections(LOCALE);
    expect(result.origin).toBe(PLAIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["tees"]);
    expect(loadCollectionsCache("shopify", PLAIN)).not.toBeNull();
  });

  it("falls back when the locale origin answers with an empty listing", async () => {
    vi.stubGlobal("fetch", storeFetch({ plainWorks: true, localeEmpty: true }));
    const result = await shopifyAdapter.listCollections(LOCALE);
    expect(result.origin).toBe(PLAIN);
  });

  it("throws the locale origin's error when neither origin works", async () => {
    vi.stubGlobal("fetch", storeFetch({}));
    // No listing at all (a 404) is what a store on another platform looks like.
    await expect(shopifyAdapter.listCollections(LOCALE)).rejects.toMatchObject({
      kind: "unsupported-platform",
      status: 404,
    });
  });

  it("never tries a locale for a plain origin", async () => {
    const fetchMock = storeFetch({ plainWorks: true });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(PLAIN);
    expect(result.origin).toBeUndefined();
    expect(calledUnderLocale(fetchMock)).toBe(false);
  });

  it("rethrows an abort instead of falling back", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn(async () => { controller.abort(); throw abort; }));
    await expect(shopifyAdapter.listCollections(LOCALE, controller.signal)).rejects.toBe(abort);
  });
});

describe("listCollections when discovery fails transiently", () => {
  const LOCALE = `${ORIGIN}/en-nz`;
  const tees = collectionsPage([["tees", "Tees", 5]]);
  const status = (code) => jsonResponse({}, { ok: false, status: code });

  // Runs a discovery that backs off between retries to the end.
  async function settle(promise) {
    const outcome = promise.then((value) => ({ value }), (error) => ({ error }));
    await vi.runAllTimersAsync();
    return outcome;
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([429, 500, 503])("does not cache a listing that keeps failing with %i, and fetches again later", async (code) => {
    const fetchMock = routedFetch({ listing: () => status(code), probes: { all: true } });
    vi.stubGlobal("fetch", fetchMock);

    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    // The probed all-products collection is shown, but flagged as possibly incomplete.
    expect(value.collections.map((c) => c.handle)).toEqual(["all"]);
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();

    const before = fetchMock.mock.calls.length;
    await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
  });

  it("gives up on an all-products probe that never answers, leaving the list partial", async () => {
    const stalled = new Set();
    vi.stubGlobal(
      "fetch",
      vi.fn((url, init) => {
        const { pathname } = new URL(url);
        if (pathname.endsWith("/collections.json")) return Promise.resolve(jsonResponse({ collections: [{ handle: "tees", title: "Tees", products_count: 1 }] }));
        if (pathname === "/collections/all/products.json") {
          stalled.add(url);
          // Like a browser's abort of a stalled request: a plain AbortError.
          return new Promise((_, reject) =>
            init.signal?.addEventListener("abort", () => reject(new DOMException("Fetch is aborted", "AbortError")))
          );
        }
        return Promise.resolve(jsonResponse({}, { ok: false, status: 404 }));
      })
    );
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(stalled.size).toBe(1);
    expect(value.partial).toBe(true);
    expect(value.collections.map((c) => c.handle)).toEqual(["tees"]);
  });

  it("does not cache an empty result when the listing failed and nothing was probed, and throws", async () => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => status(429) }));
    const { error } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(error).toMatchObject({ kind: "rate-limited" });
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("flags a list partial when a later page fails with a definitive-looking answer", async () => {
    const full = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    vi.stubGlobal("fetch", routedFetch({ listing: (page) => (page === 1 ? jsonResponse({ collections: full }) : status(404)) }));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections).toHaveLength(250);
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("stops paging a listing that ignores the page number", async () => {
    const same = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    const fetchMock = routedFetch({ listing: () => jsonResponse({ collections: same }) });
    vi.stubGlobal("fetch", fetchMock);
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections).toHaveLength(250);
    expect(fetchMock.mock.calls.filter(([u]) => u.includes("/collections.json"))).toHaveLength(2);
  });

  it("keeps the pages that loaded when a later listing page fails, flagged partial and not cached", async () => {
    const full = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    vi.stubGlobal("fetch", routedFetch({ listing: (page) => (page === 1 ? jsonResponse({ collections: full }) : status(500)) }));

    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections).toHaveLength(250);
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("does not cache when a complete listing is followed by a transient probe failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => (url.includes("/collections.json") ? jsonResponse(tees) : status(429)))
    );
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections.map((c) => c.handle)).toEqual(["tees"]);
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("does not cache when a probe request is dropped", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (url.includes("/collections.json")) return jsonResponse(tees);
        throw new TypeError("Failed to fetch");
      })
    );
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("treats a probe answering 408 (request timeout) as transient, so not cached", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url) => (url.includes("/collections.json") ? jsonResponse(tees) : status(408))));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("treats a listing answering 408 as transient", async () => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => status(408), probes: { all: true } }));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it.each([400, 405, 422, 451])("treats a probe answering %i as the store's own answer: definitive and cached", async (code) => {
    vi.stubGlobal("fetch", vi.fn(async (url) => (url.includes("/collections.json") ? jsonResponse(tees) : status(code))));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBeUndefined();
    expect(loadCollectionsCache("shopify", ORIGIN)).not.toBeNull();
  });

  it.each([400, 405, 422, 451])("treats a listing answering %i as definitive and caches what probing found", async (code) => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => status(code), probes: { all: true } }));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections.map((c) => c.handle)).toEqual(["all"]);
    expect(value.partial).toBeUndefined();
    expect(loadCollectionsCache("shopify", ORIGIN)).not.toBeNull();
  });

  it("keeps the locale-fallback rule status-based: a 405 locale listing is definitive, so the plain origin is tried", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const u = new URL(url);
        if (u.pathname.startsWith("/en-nz/")) return status(405);
        return u.pathname.endsWith("/collections.json") ? jsonResponse(tees) : status(404);
      })
    );
    const { value } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(value.origin).toBe(ORIGIN);
  });

  it("treats a probe answering 200 with a body that isn't JSON as definitive (like the listing), and caches", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        url.includes("/collections.json")
          ? jsonResponse(tees)
          : { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("<html>")) }
      )
    );
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBeUndefined();
    expect(loadCollectionsCache("shopify", ORIGIN)).not.toBeNull();
  });

  it("treats a probe body cut short as transient", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) =>
        url.includes("/collections.json")
          ? jsonResponse(tees)
          : { ok: true, status: 200, json: async () => Promise.reject(new TypeError("network error")) }
      )
    );
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("caches a 403 listing (a store that blocks it) as a definitive answer", async () => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => status(403), probes: { all: true } }));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.collections.map((c) => c.handle)).toEqual(["all"]);
    expect(value.partial).toBeUndefined();
    expect(loadCollectionsCache("shopify", ORIGIN)).not.toBeNull();
  });

  it("treats a listing that is an HTML page as definitive: an unsupported store, not cached as partial", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({ listing: () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("<html>")) }) })
    );
    const { error } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(error).toMatchObject({ kind: "unsupported-platform" });
  });

  it("propagates an abort in the middle of the listing, keeping what loaded out of the cache", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const full = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    const fetchMock = routedFetch({
      listing: (page) => {
        if (page === 1) return jsonResponse({ collections: full });
        controller.abort();
        throw abort;
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    const { error } = await settle(shopifyAdapter.listCollections(ORIGIN, controller.signal));
    expect(error).toBe(abort);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
    expect(probeUrls(fetchMock)).toEqual([]);
  });

  it("propagates an abort in the middle of probing, without trying the other handles", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchMock = vi.fn(async (url) => {
      if (url.includes("/collections.json")) return status(429);
      controller.abort();
      throw abort;
    });
    vi.stubGlobal("fetch", fetchMock);
    const { error } = await settle(shopifyAdapter.listCollections(ORIGIN, controller.signal));
    expect(error).toBe(abort);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
    expect(fetchMock.mock.calls.filter(([u]) => u.includes("/collections/"))).toHaveLength(1);
  });

  it("still caches a definitive answer (listing works, every probe is a 404)", async () => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => jsonResponse(tees) }));
    const { value } = await settle(shopifyAdapter.listCollections(ORIGIN));
    expect(value.partial).toBeUndefined();
    expect(loadCollectionsCache("shopify", ORIGIN)).not.toBeNull();
  });

  it("keeps the locale origin and reports the error when the locale listing is rate limited", async () => {
    const fetchMock = vi.fn(async () => status(429));
    vi.stubGlobal("fetch", fetchMock);

    const { error } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(error).toMatchObject({ kind: "rate-limited" });
    // The plain origin was never asked.
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.startsWith("/en-nz/"))).toBe(true);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("keeps the locale origin when its listing fails with a dropped connection", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { error } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(error).toMatchObject({ kind: "blocked-or-offline" });
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.startsWith("/en-nz/"))).toBe(true);
  });

  it("keeps the locale origin and flags a partial locale result instead of falling back", async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = new URL(url);
      if (!u.pathname.startsWith("/en-nz/")) return jsonResponse(tees);
      return u.pathname.endsWith("/collections.json") ? status(500) : status(404);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Listing 500s and no probe finds anything: an error, not a switch to the plain origin.
    const { error } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(error).toMatchObject({ kind: "server-error" });
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.startsWith("/en-nz/"))).toBe(true);
  });

  it("keeps the locale origin when its listing is empty because a probe was rate limited", async () => {
    const fetchMock = vi.fn(async (url) => {
      const u = new URL(url);
      if (!u.pathname.startsWith("/en-nz/")) return jsonResponse(tees);
      return u.pathname.endsWith("/collections.json") ? jsonResponse({ collections: [] }) : status(429);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { value } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(value).toEqual({ collections: [], allProductsHandle: null, partial: true });
    expect(value.origin).toBeUndefined();
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.startsWith("/en-nz/"))).toBe(true);
  });

  it("still falls back when the locale answers definitively, but reports a transient failure of the plain origin", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => (new URL(url).pathname.startsWith("/en-nz/") ? status(404) : status(503)))
    );
    const { error } = await settle(shopifyAdapter.listCollections(LOCALE));
    expect(error).toMatchObject({ kind: "server-error" });
  });
});

describe("shopifyAdapter metadata", () => {
  it("labels its filter sections", () => {
    expect(shopifyAdapter.labels).toEqual({ vendors: "Vendor", categories: "Product Type" });
  });

  it("identifies itself and supports every capability", () => {
    expect(shopifyAdapter.id).toBe("shopify");
    expect(shopifyAdapter.name).toBe("Shopify");
    expect(Object.values(shopifyAdapter.capabilities).every(Boolean)).toBe(true);
  });
});

describe("listCollections", () => {
  it("lists collections, drops empty ones and sorts by title", async () => {
    const fetchMock = routedFetch({
      listing: (page) =>
        jsonResponse(
          page === 1
            ? collectionsPage([
                ["zeta", "Zeta", 4],
                ["empty", "Empty", 0],
                ["alpha", "alpha", 2],
                ["Beta", "Beta", 9],
              ])
            : { collections: [] }
        ),
      probes: { all: false },
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["alpha", "Beta", "zeta"]);
    expect(result.allProductsHandle).toBeNull();
  });

  it("lists collections even when one has no title or is null", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        listing: () =>
          jsonResponse({
            collections: [
              { handle: "b", title: "B", products_count: 1 },
              { handle: "untitled", products_count: 2 },
              null,
              { handle: "a", title: "A", products_count: 3 },
            ],
          }),
        probes: { all: false },
      })
    );
    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle).sort()).toEqual(["a", "b", "untitled"]);
    expect(result.collections.find((c) => c.handle === "untitled").title).toBe("untitled");
  });

  it("prepends a probed all-products collection that the listing omits", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        listing: () => jsonResponse(collectionsPage([["tees", "Tees", 5]])),
        probes: { all: true },
      })
    );

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections[0]).toEqual({ handle: "all", title: "All Products", products_count: null });
    expect(result.collections.map((c) => c.handle)).toEqual(["all", "tees"]);
    expect(result.allProductsHandle).toBe("all");
  });

  it("skips probing when the listing already contains the all-products handle", async () => {
    const fetchMock = routedFetch({
      listing: () => jsonResponse(collectionsPage([["all", "All", 50], ["tees", "Tees", 5]])),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(probeUrls(fetchMock)).toEqual([]);
    expect(result.allProductsHandle).toBe("all");
  });

  it("tries known handles in order and stops at the first that has products", async () => {
    const fetchMock = routedFetch({
      listing: () => jsonResponse({ collections: [] }),
      probes: { "all-products": true, everything: true },
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.allProductsHandle).toBe("all-products");
    expect(probeUrls(fetchMock).map((u) => new URL(u).pathname)).toEqual([
      "/collections/all/products.json",
      "/collections/all-products/products.json",
    ]);
  });

  it("sorts the all-products handles first, in their priority order", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        listing: () =>
          jsonResponse(collectionsPage([["aardvark", "Aardvark", 1], ["shop-all", "Shop All", 9], ["all-products", "AP", 9]])),
      })
    );

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["all-products", "shop-all", "aardvark"]);
    expect(result.allProductsHandle).toBe("all-products");
  });

  it("falls back to probing when /collections.json is blocked", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        listing: () => jsonResponse({}, { ok: false, status: 403 }),
        probes: { "shop-all": true },
      })
    );

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["shop-all"]);
    expect(result.allProductsHandle).toBe("shop-all");
  });

  it("throws the listing error when the listing fails and no probe finds anything", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        routedFetch({ listing: () => jsonResponse({}, { ok: false, status: 500 }) })
      );

      const result = expect(shopifyAdapter.listCollections(ORIGIN)).rejects.toMatchObject({
        kind: "server-error",
        status: 500,
      });
      await vi.runAllTimersAsync();
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an unreadable store when the listing can't be fetched and nothing else works", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    await expect(shopifyAdapter.listCollections(ORIGIN)).rejects.toMatchObject({ kind: "blocked-or-offline" });
  });

  it("reports a listing body that can't be read to the end as an unreachable store", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({ listing: () => ({ ok: true, status: 200, json: async () => Promise.reject(new TypeError("network error")) }) })
    );
    await expect(shopifyAdapter.listCollections(ORIGIN)).rejects.toMatchObject({ kind: "blocked-or-offline" });
  });

  it("reports a listing that isn't JSON as an unsupported store", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({ listing: () => ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("x")) }) })
    );
    await expect(shopifyAdapter.listCollections(ORIGIN)).rejects.toMatchObject({ kind: "unsupported-platform" });
  });

  it("retries a rate-limited listing page", async () => {
    vi.useFakeTimers();
    try {
      let listingCalls = 0;
      vi.stubGlobal(
        "fetch",
        routedFetch({
          listing: () =>
            ++listingCalls === 1
              ? jsonResponse({}, { ok: false, status: 429 })
              : jsonResponse(collectionsPage([["tees", "Tees", 3]])),
        })
      );
      const result = shopifyAdapter.listCollections(ORIGIN);
      await vi.runAllTimersAsync();
      expect((await result).collections.map((c) => c.handle)).toEqual(["tees"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns an empty result (not an error) when the listing works but is empty", async () => {
    vi.stubGlobal("fetch", routedFetch({ listing: () => jsonResponse({ collections: [] }) }));
    await expect(shopifyAdapter.listCollections(ORIGIN)).resolves.toEqual({
      collections: [],
      allProductsHandle: null,
    });
  });

  it("follows pagination while pages are full (250) and stops on a short page", async () => {
    const full = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    const fetchMock = routedFetch({
      listing: (page) => jsonResponse({ collections: page === 1 ? full : [{ handle: "last", title: "Last", products_count: 1 }] }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections).toHaveLength(251);
    const listingCalls = fetchMock.mock.calls.filter(([u]) => u.includes("/collections.json"));
    expect(listingCalls).toHaveLength(2);
    expect(listingCalls[0][0]).toContain("limit=250&page=1");
  });

  it("stops if a page repeats the previous one (guards against ignored page params)", async () => {
    const full = Array.from({ length: 250 }, (_, i) => ({ handle: `c${i}`, title: `C${i}`, products_count: 1 }));
    const fetchMock = routedFetch({ listing: () => jsonResponse({ collections: full }) });
    vi.stubGlobal("fetch", fetchMock);

    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections).toHaveLength(250);
    expect(fetchMock.mock.calls.filter(([u]) => u.includes("/collections.json"))).toHaveLength(2);
  });

  it("discovers and caches collections per locale origin", async () => {
    const localeOrigin = `${ORIGIN}/en-nz`;
    const fetchMock = routedFetch({
      listing: () => jsonResponse(collectionsPage([["tees", "Tees", 5]])),
    });
    vi.stubGlobal("fetch", fetchMock);

    await shopifyAdapter.listCollections(localeOrigin);
    expect(fetchMock.mock.calls[0][0]).toContain(`${localeOrigin}/collections.json`);
    expect(loadCollectionsCache("shopify", localeOrigin)).not.toBeNull();
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("caches results and serves the cache until forceRefresh", async () => {
    const fetchMock = routedFetch({
      listing: () => jsonResponse(collectionsPage([["tees", "Tees", 5]])),
    });
    vi.stubGlobal("fetch", fetchMock);

    await shopifyAdapter.listCollections(ORIGIN);
    const callsAfterFirst = fetchMock.mock.calls.length;
    await shopifyAdapter.listCollections(ORIGIN);
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);

    await shopifyAdapter.listCollections(ORIGIN, undefined, { forceRefresh: true });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it("propagates an abort and does not cache a partial result", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal("fetch", vi.fn(async () => { controller.abort(); throw abort; }));

    await expect(shopifyAdapter.listCollections(ORIGIN, controller.signal)).rejects.toBe(abort);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });

  it("propagates an abort that happens during probing", async () => {
    const controller = new AbortController();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (url.includes("/collections.json")) return jsonResponse({ collections: [] });
        controller.abort();
        throw abort;
      })
    );

    await expect(shopifyAdapter.listCollections(ORIGIN, controller.signal)).rejects.toBe(abort);
    expect(loadCollectionsCache("shopify", ORIGIN)).toBeNull();
  });
});

describe("feed values that aren't text (#185)", () => {
  const norm = (overrides) => normalizeShopifyProduct(product(overrides), ORIGIN);

  it("never lets an object reach a title, vendor, type or description", () => {
    const result = norm({ title: { a: 1 }, vendor: { a: 1 }, product_type: ["x"], body_html: { a: 1 } });
    expect(result.title).toBe("");
    expect(result.vendors).toEqual([]);
    expect(result.categories).toEqual([]);
    expect(result.description).toBe("");
  });

  it("keeps a numeric title or vendor as text", () => {
    const result = norm({ title: 2026, vendor: 7 });
    expect(result.title).toBe("2026");
    expect(result.vendors).toEqual(["7"]);
  });

  it("keeps only the text tags, as an array or a comma-separated string", () => {
    expect(norm({ tags: ["a", 1, { x: 1 }, null, ["b"], ""] }).tags).toEqual(["a", "1"]);
    expect(norm({ tags: { 0: "a" } }).tags).toEqual([]);
  });

  it("reads an option's name and values as text", () => {
    const result = norm({
      options: [{ name: { a: 1 }, values: ["S", 5, {}, null] }, { name: "Color", values: "Red" }],
      variants: [variant({ option1: { a: 1 }, option2: 3 })],
    });
    expect(result.options).toEqual([
      { name: "", values: ["S", "5"] },
      { name: "Color", values: [] },
    ]);
    expect(result.variants[0].options).toEqual(["", "3"]);
  });

  it("reads a variant title, handle and image address as text", () => {
    const result = norm({
      handle: { a: 1 },
      images: [{ src: { a: 1 } }],
      variants: [variant({ title: { a: 1 }, option1: "S" })],
      options: [{ name: "Size", values: ["S"] }],
    });
    expect(result.handle).toBe("");
    expect(result.url).toBeNull();
    expect(result.images).toEqual([{ url: "" }]);
    expect(result.variants[0].title).toBe("");
  });
});

describe("collections with no usable handle (#185)", () => {
  const listing = (collections) => routedFetch({ listing: () => jsonResponse({ collections }) });
  const cacheKey = `storelens:collections:v3:shopify:${ORIGIN}`;

  it("skips a collection whose handle is empty, blank, missing or not text", async () => {
    vi.stubGlobal(
      "fetch",
      listing([
        { handle: "", title: "Empty", products_count: 3 },
        { handle: "  ", title: "Blank", products_count: 3 },
        { title: "Missing", products_count: 3 },
        { handle: 7, title: "Number", products_count: 3 },
        { handle: { a: 1 }, title: "Object", products_count: 3 },
        { handle: "tees", title: "Tees", products_count: 5 },
      ])
    );
    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["tees"]);
    expect(JSON.parse(localStorage.getItem(cacheKey)).collections.map((c) => c.handle)).toEqual(["tees"]);
  });

  it("doesn't serve a cached list that holds one, and fetches a fresh one", async () => {
    localStorage.setItem(
      cacheKey,
      JSON.stringify({ cachedAt: Date.now(), collections: [{ handle: "", title: "Bad", products_count: 1 }], allProductsHandle: null })
    );
    vi.stubGlobal("fetch", listing([{ handle: "tees", title: "Tees", products_count: 5 }]));
    const result = await shopifyAdapter.listCollections(ORIGIN);
    expect(result.collections.map((c) => c.handle)).toEqual(["tees"]);
  });
});

describe("normalizeShopifyProduct image sizes (#190)", () => {
  const urls = (images) =>
    normalizeShopifyProduct(product({ images }), "https://shop.example.com").images.map((image) => image.url);

  it("asks Shopify's CDN for a tile-sized image, keeping the version parameter", () => {
    expect(urls([{ src: "https://cdn.shopify.com/s/files/1/0/a.jpg?v=123" }])).toEqual([
      "https://cdn.shopify.com/s/files/1/0/a.jpg?v=123&width=600",
    ]);
    expect(urls([{ src: "https://cdn.shopify.com/s/files/1/0/a.jpg" }])).toEqual(["https://cdn.shopify.com/s/files/1/0/a.jpg?width=600"]);
    expect(urls([{ src: "https://cdn.shopify.com/a.jpg?width=2000" }])).toEqual(["https://cdn.shopify.com/a.jpg?width=600"]);
  });

  it("leaves other hosts and unreadable addresses alone", () => {
    expect(urls([{ src: "https://example.com/a.jpg?v=1" }, { src: "/relative.jpg" }, {}])).toEqual([
      "https://example.com/a.jpg?v=1",
      "/relative.jpg",
      "",
    ]);
  });
});
