// @vitest-environment node
/**
 * OPE-1737 — every <Image> goes through the Cloudflare loader, never Next's
 * default `/_next/image` optimizer.
 *
 * OPE-1403's Next 16 upgrade (#1663, 2026-11-26) deleted the `images` block
 * from next.config.mjs. Next does not complain when it is missing: it falls
 * back to the default optimizer, which has no allowed hosts on this deploy and
 * answers 400 `"url" parameter is not allowed`. Vendor gallery photos rendered
 * as empty boxes for five days while `cdnImage()`'s own tests stayed green —
 * they tested a loader nothing was calling any more.
 *
 * So this imports the config OBJECT Next loads (not its source text) and
 * asserts the wiring, then runs the wired loader file on a real gallery URL.
 */
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hasRemoteMatch } from "next/dist/shared/lib/match-remote-pattern";

const root = join(__dirname, "..", "..", "..");

async function loadConfig() {
  const mod = await import("../../../next.config.mjs");
  return mod.default as {
    images?: {
      loader?: string;
      loaderFile?: string;
      unoptimized?: boolean;
      remotePatterns?: Array<{
        protocol?: "http" | "https";
        hostname: string;
        pathname?: string;
        search?: string;
      }>;
    };
  };
}

const GALLERY_SRC =
  "https://cdn.meetmeatthefair.com/vendors/adc1d1b4-dac1-4edb-97af-86bdf1067511/photos/photo-1795399591700.webp";

describe("OPE-1737 — next.config wires the Cloudflare image loader", () => {
  it("images.loader is 'custom' and loaderFile points at a file that exists", async () => {
    const { images } = await loadConfig();
    expect(
      images,
      "next.config.mjs has no `images` block — <Image> falls back to /_next/image"
    ).toBeDefined();
    expect(images?.loader).toBe("custom");
    expect(images?.loaderFile).toBe("./src/lib/image-loader.ts");
    expect(existsSync(join(root, images!.loaderFile!))).toBe(true);
    // `unoptimized` would bypass the loader too (raw multi-MB originals).
    expect(images?.unoptimized).not.toBe(true);
  });

  it("allows exactly the four render-time hosts; POSITIVE LANDMARK: the CDN host is one of them", async () => {
    const { images } = await loadConfig();
    const hosts = [...new Set((images?.remotePatterns ?? []).map((p) => p.hostname))].sort();
    expect(hosts).toContain("cdn.meetmeatthefair.com");
    expect(hosts).toEqual([
      "cdn.meetmeatthefair.com",
      "graph.facebook.com",
      "lh3.googleusercontent.com",
      "meetmeatthefair.com",
    ]);
    // Never the pre-IMG1 wildcard (an SSRF surface).
    expect(hosts).not.toContain("**");
  });

  it("the wired loader turns a vendor gallery photo into a /cdn-cgi/image URL, never /_next/image", async () => {
    const { images } = await loadConfig();
    const loader = (await import(join(root, images!.loaderFile!))).default as (a: {
      src: string;
      width: number;
      quality?: number;
    }) => string;
    for (const width of [384, 640, 1080]) {
      const url = loader({ src: GALLERY_SRC, width });
      expect(url).toContain("/cdn-cgi/image/");
      expect(url).toContain(`width=${width}`);
      expect(url).toContain("format=auto");
      expect(url).toContain("onerror=redirect");
      expect(url).not.toContain("/_next/image");
      expect(url.endsWith(GALLERY_SRC)).toBe(true);
    }
  });
});

describe("OPE-409 — /_next/image cannot fetch private uploads", () => {
  const CDN = "https://cdn.meetmeatthefair.com";
  const KEY = "CAEv_abc-mail.gmail.com/0-IMG_1.jpg";

  async function allowed(url: string) {
    const { images } = await loadConfig();
    return hasRemoteMatch([], images!.remotePatterns!, new URL(url));
  }

  it.each([
    `${CDN}/events/be77e416/image-1.jpg`,
    `${CDN}/vendors/adc1d1b4/photos/photo-1.webp`,
    `${CDN}/venues/v1/hero.jpg`,
    `${CDN}/promoters/p1/logo.png`,
    "https://meetmeatthefair.com/og-default.png",
  ])("POSITIVE LANDMARK: published image %s is allowed", async (url) => {
    expect(await allowed(url)).toBe(true);
  });

  it.each([
    `${CDN}/inbound-attachments/${KEY}`,
    `${CDN}/inbound-attachments%2F${KEY}`,
    `${CDN}/%69nbound-attachments/${KEY}`,
    `${CDN}/events/../inbound-attachments/${KEY}`,
    `${CDN}/events%2F..%2Finbound-attachments/${KEY}`,
    `${CDN}/cdn-cgi/image/format=jpeg/inbound-attachments/${KEY}`,
    `${CDN}/event-documents/x.jpg`,
    `https://meetmeatthefair.com/cdn-cgi/image/format=jpeg/${CDN}/inbound-attachments/${KEY}`,
    `https://meetmeatthefair.com/_next/image?url=${encodeURIComponent(`${CDN}/inbound-attachments/${KEY}`)}&w=640&q=75`,
  ])("refuses %s", async (url) => {
    expect(await allowed(url)).toBe(false);
  });
});
