import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const headers = readFileSync(resolve(root, "public/_headers"), "utf8");
const html = readFileSync(resolve(root, "index.html"), "utf8");

const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1] ?? "";
const directives = new Map(
  csp.split(";").map((part) => {
    const [name, ...sources] = part.trim().split(/\s+/);
    return [name, sources];
  }),
);

describe("Content-Security-Policy in public/_headers", () => {
  it("pins the inline theme script by its sha256 hash", () => {
    const start = html.indexOf("<script>") + "<script>".length;
    const script = html.slice(start, html.indexOf("</script>", start));
    const hash = `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
    expect(directives.get("script-src")).toContain(hash);
  });

  it("allows no other inline script", () => {
    const sources = directives.get("script-src");
    expect(sources).not.toContain("'unsafe-inline'");
    expect(sources).not.toContain("'unsafe-eval'");
  });

  it.each([
    ["object-src", ["'none'"]],
    ["base-uri", ["'none'"]],
    ["form-action", ["'none'"]],
    ["frame-ancestors", ["'none'"]],
    ["connect-src", ["https:"]],
    ["font-src", ["'self'"]],
  ])("sets %s", (name, expected) => {
    expect(directives.get(name)).toEqual(expected);
  });

  it("loads no remote stylesheet or font (the font is self-hosted)", () => {
    expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    expect(csp).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
  });
});
