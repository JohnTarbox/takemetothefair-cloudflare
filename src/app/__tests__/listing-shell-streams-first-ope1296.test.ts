/**
 * OPE-1296 (decision 2, John) — /vendors, /events and /venues render their
 * title and intro at once and hold back only the results, behind a Suspense
 * boundary. A route-level `loading.tsx` in any of the three would undo that by
 * replacing the WHOLE page — header included — with a skeleton, so these tests
 * pin the shape: no route-level loading file, the results component sits
 * inside `<Suspense … fallback={<…ResultsSkeleton />}>`, and the h1 is rendered
 * by the page itself, outside that boundary. The /events sub-routes keep
 * their full-page skeleton, each from its own loading.tsx.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const APP = path.resolve(__dirname, "..");

const PAGES = [
  { route: "vendors", results: "VendorsResults", skeleton: "VendorsResultsSkeleton" },
  { route: "events", results: "EventsResults", skeleton: "EventsResultsSkeleton" },
  { route: "venues", results: "VenuesResults", skeleton: "VenuesResultsSkeleton" },
] as const;

function read(rel: string): string {
  return readFileSync(path.join(APP, rel), "utf8");
}

/** The JSX returned by the default-exported page function. */
function pageBody(src: string): string {
  const start = src.indexOf("export default async function");
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("\nasync function ", start);
  return src.slice(start, end === -1 ? undefined : end);
}

describe.each(PAGES)("/$route listing page", ({ route, results, skeleton }) => {
  const dir = `${route}/(listing)`;

  it("has no route-level loading.tsx", () => {
    expect(existsSync(path.join(APP, dir, "loading.tsx"))).toBe(false);
  });

  it("wraps only the results in a Suspense boundary with the results skeleton", () => {
    const body = pageBody(read(`${dir}/page.tsx`));
    const boundary = new RegExp(
      `<Suspense[^>]*fallback=\\{<${skeleton} />\\}>\\s*<${results} params=\\{params\\} />\\s*</Suspense>`
    );
    expect(body).toMatch(boundary);
  });

  it("renders the h1 in the shell, before the results boundary", () => {
    const body = pageBody(read(`${dir}/page.tsx`));
    const h1 = body.indexOf("<h1");
    const boundary = body.indexOf(`<${results} `);
    expect(h1).toBeGreaterThan(-1);
    expect(h1).toBeLessThan(boundary);
  });

  it("does not query D1 or auth in the shell", () => {
    const body = pageBody(read(`${dir}/page.tsx`));
    expect(body).not.toMatch(/await auth\(\)|Promise\.all\(/);
  });
});

describe("/events sub-routes keep their full-page skeleton", () => {
  const dir = path.join(APP, "events/(listing)");
  const subRoutes = readdirSync(dir).filter((d) => existsSync(path.join(dir, d, "page.tsx")));

  it("finds the sub-routes", () => {
    expect(subRoutes.length).toBeGreaterThanOrEqual(11);
  });

  it.each(subRoutes)("/events/%s has its own loading.tsx", (sub) => {
    const file = path.join(dir, sub, "loading.tsx");
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, "utf8")).toMatch(/export default EventsListingLoading/);
  });
});
