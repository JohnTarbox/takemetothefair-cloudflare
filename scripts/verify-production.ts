/**
 * Production verification script using Playwright.
 * Checks SEO, accessibility, visual features, and functionality.
 *
 * Usage: npx playwright test scripts/verify-production.ts
 *    Or: npx tsx scripts/verify-production.ts
 */

import { chromium, devices, type BrowserContext } from "playwright";
import {
  SMOKE_TOKEN_HEADER,
  describeWafBlock,
  isProductionUrl,
  smokeBypassToken,
} from "../e2e/smoke-bypass";
import { SYNTHETIC_COOKIE, SYNTHETIC_SOURCES } from "../src/lib/analytics/synthetic-traffic";

const BASE_URL = process.env.BASE_URL || "https://meetmeatthefair.com";

interface TestResult {
  name: string;
  status: "PASS" | "FAIL" | "WARN";
  detail: string;
}

const results: TestResult[] = [];

function pass(name: string, detail: string) {
  results.push({ name, status: "PASS", detail });
}
function fail(name: string, detail: string) {
  results.push({ name, status: "FAIL", detail });
}
function warn(name: string, detail: string) {
  results.push({ name, status: "WARN", detail });
}

/** Set when Cloudflare's WAF challenged a page load, so a failure can say so. */
let wafBlock: string | null = null;

/**
 * Send OPE-1860's bypass token (production host only, see e2e/smoke-bypass.ts),
 * and remember any page the WAF challenged. A challenge page never reaches
 * `networkidle`, so without this the run dies as a bare 30s timeout.
 */
async function prepareContext(context: BrowserContext): Promise<void> {
  const token = smokeBypassToken(BASE_URL, process.env.SMOKE_BYPASS_TOKEN);
  if (token) {
    await context.route("**/*", (route) => {
      const req = route.request();
      if (!isProductionUrl(req.url())) return route.continue();
      return route.continue({ headers: { ...req.headers(), [SMOKE_TOKEN_HEADER]: token } });
    });
  }
  context.on("response", (res) => {
    if (wafBlock || !res.request().isNavigationRequest()) return;
    wafBlock = describeWafBlock(res.url(), res.status(), res.headers());
  });
}

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1536, height: 864 },
    // Playwright's own desktop UA, which moves with the installed browser. This
    // was a hardcoded Chrome/120 until the zone's "Outdated Chrome 120-126
    // crawler challenge" WAF rule (2026-12-20) started challenging it, which
    // failed the 2026-12-21 run on a healthy site.
    userAgent: devices["Desktop Chrome"].userAgent,
  });
  await prepareContext(context);
  // OPE-1498 — this spoofs a desktop Windows UA, so without the marker its
  // beacon rows (filter_applied etc.) read as a visitor's. Cookie, not header:
  // see src/lib/analytics/synthetic-traffic.ts.
  await context.addCookies([
    { name: SYNTHETIC_COOKIE, value: SYNTHETIC_SOURCES.productionVerify, url: BASE_URL },
  ]);

  try {
    // ── Homepage Tests ─────────────────────────────────────────
    console.log("\n--- Homepage ---");
    const homepage = await context.newPage();
    await homepage.goto(BASE_URL, { waitUntil: "networkidle" });

    // og:image
    const ogImage = await homepage.locator('meta[property="og:image"]').getAttribute("content");
    if (ogImage) {
      pass("og:image (homepage)", ogImage);
    } else {
      fail("og:image (homepage)", "Missing og:image meta tag");
    }

    // Canonical
    const canonical = await homepage.locator('link[rel="canonical"]').getAttribute("href");
    if (canonical) {
      pass("Canonical URL (homepage)", canonical);
    } else {
      fail("Canonical URL (homepage)", "Missing canonical link tag");
    }

    // Theme class on <html>.
    //
    // This asserted `bg-cream` until 2026-08-20 and had been failing ever
    // since the 2026-06-07 design-system token migration removed that class.
    // A permanently-failing assertion is not a check, it is noise that trains
    // everyone to ignore the report — and this workflow ran with
    // `continue-on-error: true`, so nobody saw it fail for two months.
    //
    // What actually matters now is that a theme is resolved at all, because an
    // unthemed <html> is the visible symptom of the token system not loading.
    const htmlClass = await homepage.locator("html").getAttribute("class");
    if (htmlClass && /\b(light|dark)\b/.test(htmlClass)) {
      pass("Theme class on <html>", `class="${htmlClass}"`);
    } else {
      fail("Theme class on <html>", `no light/dark class: "${htmlClass}"`);
    }

    // Heading hierarchy
    const headings = await homepage.evaluate(() => {
      return Array.from(document.querySelectorAll("h1, h2, h3, h4, h5, h6")).map((h) => ({
        level: parseInt(h.tagName[1]),
        text: h.textContent?.trim().substring(0, 50) || "",
      }));
    });
    const hasH1 = headings.some((h) => h.level === 1);
    const h3AfterH1 = headings.findIndex(
      (h, i) => h.level === 3 && i > 0 && headings[i - 1].level === 1
    );
    if (hasH1 && h3AfterH1 === -1) {
      pass(
        "Heading hierarchy (homepage)",
        headings.map((h) => `h${h.level}: ${h.text}`).join(" | ")
      );
    } else {
      fail("Heading hierarchy (homepage)", `h3 follows h1 without h2 at index ${h3AfterH1}`);
    }

    // Footer social links (OPE-171): Facebook is ours and must be present; the
    // Instagram handle is NOT ours and must be gone site-wide.
    const fbLink = await homepage.locator('a[href*="facebook.com/meetmeatthefair"]').count();
    const igLink = await homepage.locator('a[href*="instagram.com/meetmeatthefair"]').count();
    if (fbLink > 0 && igLink === 0) {
      pass("Footer social links", `Facebook: ${fbLink}, Instagram removed (${igLink})`);
    } else {
      fail(
        "Footer social links",
        `expected Facebook present + Instagram absent — Facebook: ${fbLink}, Instagram: ${igLink}`
      );
    }

    // Footer social links have aria-labels
    const fbLabel = await homepage
      .locator('a[href*="facebook.com"] [aria-label], a[aria-label*="Facebook"]')
      .count();
    if (fbLabel > 0) {
      pass("Social links aria-labels", "Present");
    } else {
      warn("Social links aria-labels", "Consider adding aria-label for accessibility");
    }

    await homepage.close();

    // ── Events Page Tests ──────────────────────────────────────
    console.log("--- Events Page ---");
    const eventsPage = await context.newPage();
    await eventsPage.goto(`${BASE_URL}/events`, { waitUntil: "networkidle" });

    // aria-current on active nav
    const ariaCurrent = await eventsPage.locator('a[href="/events"][aria-current="page"]').count();
    if (ariaCurrent > 0) {
      pass("aria-current on Events nav", `Found ${ariaCurrent} link(s)`);
    } else {
      fail("aria-current on Events nav", "No aria-current='page' on Events link");
    }

    // Active nav link styling (blue)
    const eventsLinkClass = await eventsPage
      .locator('nav a[href="/events"]')
      .first()
      .getAttribute("class");
    if (eventsLinkClass?.includes("text-royal")) {
      pass("Active nav link styling", "text-royal applied");
    } else {
      fail("Active nav link styling", `class="${eventsLinkClass}"`);
    }

    // Inactive nav links should NOT have blue
    const venuesLinkClass = await eventsPage
      .locator('nav a[href="/venues"]')
      .first()
      .getAttribute("class");
    if (venuesLinkClass?.includes("text-gray-600")) {
      pass("Inactive nav link styling", "text-gray-600 on Venues link");
    } else {
      warn("Inactive nav link styling", `class="${venuesLinkClass}"`);
    }

    // Event card category colors
    const categoryBadges = await eventsPage.evaluate(() => {
      const badges = document.querySelectorAll(".rounded-full.text-xs.font-medium");
      const classes = new Set<string>();
      badges.forEach((b) => {
        const cl = b.className;
        if (cl.includes("bg-amber-light")) classes.add("amber");
        if (cl.includes("bg-brand-blue-light")) classes.add("purple");
        if (cl.includes("bg-amber-100")) classes.add("amber");
        if (cl.includes("bg-green-100")) classes.add("green");
        if (cl.includes("bg-gray-100")) classes.add("gray");
      });
      return Array.from(classes);
    });
    if (categoryBadges.length > 1) {
      pass("Event card category colors", categoryBadges.join(", "));
    } else {
      warn("Event card category colors", `Only found: ${categoryBadges.join(", ") || "none"}`);
    }

    // No internal tags visible
    const internalTags = await eventsPage.locator('text="#imported"').count();
    const sourceTags = await eventsPage.locator('text="#fairsandfestivals"').count();
    if (internalTags === 0 && sourceTags === 0) {
      pass("No internal tags on events page", "Clean");
    } else {
      fail(
        "Internal tags visible",
        `#imported: ${internalTags}, #fairsandfestivals: ${sourceTags}`
      );
    }

    await eventsPage.close();

    // ── Venues Page Tests ──────────────────────────────────────
    console.log("--- Venues Page ---");
    const venuesPage = await context.newPage();
    await venuesPage.goto(`${BASE_URL}/venues`, { waitUntil: "networkidle" });

    // Venue card state colors
    const stateColors = await venuesPage.evaluate(() => {
      const cards = document.querySelectorAll(".aspect-video");
      const colors = new Set<string>();
      cards.forEach((c) => {
        const cl = c.className;
        if (cl.includes("bg-blue-50")) colors.add("ME/blue");
        if (cl.includes("bg-green-50")) colors.add("VT/green");
        if (cl.includes("bg-amber-50")) colors.add("NH/amber");
        if (cl.includes("bg-purple-50")) colors.add("MA/purple");
        if (cl.includes("bg-rose-50")) colors.add("CT/rose");
        if (cl.includes("bg-cyan-50")) colors.add("RI/cyan");
        if (cl.includes("bg-gray-100")) colors.add("default/gray");
      });
      return Array.from(colors);
    });
    if (stateColors.length > 1) {
      pass("Venue card state colors", stateColors.join(", "));
    } else {
      fail("Venue card state colors", `Only found: ${stateColors.join(", ") || "none"}`);
    }

    // State badges on venue cards
    const stateBadges = await venuesPage.evaluate(() => {
      const badges = document.querySelectorAll(".absolute.top-3.left-3 span");
      const states = new Set<string>();
      badges.forEach((b) => {
        const text = b.textContent?.trim();
        if (text && text.length === 2) states.add(text);
      });
      return Array.from(states);
    });
    if (stateBadges.length > 0) {
      pass("Venue state badges", stateBadges.join(", "));
    } else {
      warn("Venue state badges", "No state badges found");
    }

    await venuesPage.close();

    // ── Event Detail Page Tests ────────────────────────────────
    console.log("--- Event Detail Page ---");
    const detailPage = await context.newPage();
    await detailPage.goto(`${BASE_URL}/events/2026-orono-easter-craft-and-vendor-fair`, {
      waitUntil: "networkidle",
    });

    // No internal tags on detail page
    const detailInternalTags = await detailPage.evaluate(() => {
      const allText = document.body.innerText;
      const issues: string[] = [];
      if (allText.includes("#imported")) issues.push("#imported");
      if (allText.includes("#fairsandfestivals")) issues.push("#fairsandfestivals");
      if (allText.includes("#url-import")) issues.push("#url-import");
      if (allText.includes("#community-suggestion")) issues.push("#community-suggestion");
      if (allText.includes("#vendor-submission")) issues.push("#vendor-submission");
      return issues;
    });
    if (detailInternalTags.length === 0) {
      pass("No internal tags on detail page", "Clean");
    } else {
      fail("Internal tags on detail page", detailInternalTags.join(", "));
    }

    // Description not truncated
    const description = await detailPage.evaluate(() => {
      const desc = document.querySelector(".whitespace-pre-wrap");
      return desc?.textContent?.trim() || "";
    });
    if (description && !description.endsWith("...")) {
      pass("Description not truncated", `${description.substring(0, 80)}...`);
    } else if (description.endsWith("...")) {
      fail(
        "Description truncated",
        `Ends with "...": ${description.substring(description.length - 40)}`
      );
    } else {
      warn("Description check", "Could not find description element");
    }

    // Category badge colors on detail page
    const detailBadgeColors = await detailPage.evaluate(() => {
      const badges = document.querySelectorAll(".rounded-full.text-xs.font-medium");
      const colors: string[] = [];
      badges.forEach((b) => {
        const cl = b.className;
        const text = b.textContent?.trim();
        if (text && !["Featured", "Tentative", "Verified"].includes(text)) {
          if (cl.includes("bg-amber-light")) colors.push(`${text}=amber`);
          else if (cl.includes("bg-brand-blue-light")) colors.push(`${text}=blue`);
          else if (cl.includes("bg-amber-100")) colors.push(`${text}=amber`);
          else if (cl.includes("bg-gray-100")) colors.push(`${text}=gray`);
          else colors.push(`${text}=other`);
        }
      });
      return colors;
    });
    if (detailBadgeColors.length > 0) {
      pass("Detail page category colors", detailBadgeColors.join(", "));
    } else {
      warn("Detail page category colors", "No category badges found");
    }

    await detailPage.close();

    // ── Scroll Shadow Test ─────────────────────────────────────
    console.log("--- Scroll Shadow ---");
    const scrollPage = await context.newPage();
    await scrollPage.goto(BASE_URL, { waitUntil: "networkidle" });

    // Check header before scroll
    const headerBefore = await scrollPage.locator("header").first().getAttribute("class");
    const hadShadowBefore = headerBefore?.includes("shadow-sm");

    // Scroll down
    await scrollPage.evaluate(() => window.scrollTo(0, 200));
    await scrollPage.waitForTimeout(300);

    const headerAfter = await scrollPage.locator("header").first().getAttribute("class");
    const hasShadowAfter = headerAfter?.includes("shadow-sm");

    if (!hadShadowBefore && hasShadowAfter) {
      pass("Nav shadow on scroll", "Shadow appears after scrolling");
    } else if (hasShadowAfter) {
      warn("Nav shadow on scroll", "Shadow present but was also present before scroll");
    } else {
      fail("Nav shadow on scroll", `Before: ${hadShadowBefore}, After: ${hasShadowAfter}`);
    }

    await scrollPage.close();

    // ── Dynamic OG Image Test ──────────────────────────────────
    console.log("--- Dynamic OG Image ---");
    const ogPage = await context.newPage();
    await ogPage.goto(`${BASE_URL}/events/2026-orono-easter-craft-and-vendor-fair`, {
      waitUntil: "networkidle",
    });
    const eventOgImage = await ogPage
      .locator('meta[property="og:image"]')
      .getAttribute("content")
      .catch(() => null);
    if (eventOgImage) {
      pass("Event OG image", eventOgImage);
      // Verify the OG image URL returns 200
      const ogResponse = await ogPage.goto(eventOgImage);
      if (ogResponse && ogResponse.status() === 200) {
        const contentType = ogResponse.headers()["content-type"] || "";
        pass("OG image loads", `Status 200, type: ${contentType}`);
      } else {
        fail("OG image loads", `Status: ${ogResponse?.status()}`);
      }
    } else {
      fail("Event OG image", "No og:image meta tag found");
    }
    await ogPage.close();

    // ── Desktop Pagination Tests ───────────────────────────────
    console.log("--- Desktop Pagination ---");

    // Test main events page pagination
    const paginationPage = await context.newPage();
    await paginationPage.goto(`${BASE_URL}/events`, {
      waitUntil: "networkidle",
    });

    // Check pagination exists and links are correct
    const mainNextHref = await paginationPage
      .locator('a:has-text("»")')
      .first()
      .getAttribute("href")
      .catch(() => null);
    if (mainNextHref && mainNextHref.startsWith("/events?")) {
      pass("Events pagination next link", mainNextHref);
    } else if (mainNextHref) {
      fail("Events pagination next link", `Wrong path: ${mainNextHref}`);
    } else {
      warn("Events pagination next link", "No next link found (may have ≤1 page)");
    }

    // Click next and verify page 2 loads with events
    if (mainNextHref) {
      // ⚠️ waitForURL, NOT waitForLoadState("networkidle").
      //
      // This asserted on `page.url()` after `networkidle`, and reported three
      // pagination FAILures for months. Pagination was never broken: verified
      // 2026-08-20 that `/events?page=2` returns 200, serves different HTML from
      // page 1, keeps its query string in the browser, and renders different
      // events. `networkidle` simply never settles on this site — Turnstile and
      // analytics keep connections open — so the URL was read before the
      // navigation it was waiting for had committed.
      //
      // A canary that cries wolf gets muted, and this one was: the workflow ran
      // with `continue-on-error: true`, so three false alarms every Monday cost
      // nothing and told nobody anything.
      await paginationPage.locator('a:has-text("»")').first().click();
      await paginationPage.waitForURL(/[?&]page=2/, { timeout: 15000 }).catch(() => {});
      const page2Url = paginationPage.url();
      const page2HasEvents = await paginationPage.evaluate(() => {
        return document.querySelectorAll(".aspect-video").length > 0;
      });
      if (page2Url.includes("page=2") && page2HasEvents) {
        pass("Events page 2 loads correctly", `URL: ${page2Url}`);
      } else {
        fail("Events page 2 loads correctly", `URL: ${page2Url}, hasEvents: ${page2HasEvents}`);
      }
    }
    await paginationPage.close();

    // Test state page pagination (Maine has 151+ events, so definitely paginated)
    const statePagPage = await context.newPage();
    await statePagPage.goto(`${BASE_URL}/events/maine`, {
      waitUntil: "networkidle",
    });

    const stateNextHref = await statePagPage
      .locator('a:has-text("»")')
      .first()
      .getAttribute("href")
      .catch(() => null);
    if (stateNextHref && stateNextHref.startsWith("/events/maine?")) {
      pass("State page pagination next link", stateNextHref);
    } else if (stateNextHref) {
      fail(
        "State page pagination next link",
        `Wrong path (should be /events/maine?...): ${stateNextHref}`
      );
    } else {
      warn("State page pagination next link", "No next link found");
    }

    // Click next and verify we stay on state page with events
    if (stateNextHref) {
      await statePagPage.locator('a:has-text("»")').first().click();
      // See the waitForURL note on the events pagination check above.
      await statePagPage.waitForURL(/[?&]page=2/, { timeout: 15000 }).catch(() => {});
      const statePage2Url = statePagPage.url();
      const statePage2H1 = await statePagPage
        .locator("h1")
        .first()
        .textContent()
        .catch(() => "");
      const statePage2HasEvents = await statePagPage.evaluate(() => {
        return document.querySelectorAll(".aspect-video").length > 0;
      });
      if (
        statePage2Url.includes("/events/maine") &&
        statePage2Url.includes("page=2") &&
        statePage2HasEvents &&
        statePage2H1?.includes("Maine")
      ) {
        pass("State page 2 loads correctly", `URL: ${statePage2Url}`);
      } else {
        fail(
          "State page 2 loads correctly",
          `URL: ${statePage2Url}, h1: ${statePage2H1}, hasEvents: ${statePage2HasEvents}`
        );
      }
    }
    await statePagPage.close();

    // ── Mobile UX Tests ────────────────────────────────────────
    console.log("--- Mobile UX (375px) ---");
    const mobileContext = await browser.newContext({
      viewport: { width: 375, height: 812 },
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    });
    await prepareContext(mobileContext);

    // Mobile homepage
    const mobileHome = await mobileContext.newPage();
    await mobileHome.goto(BASE_URL, { waitUntil: "networkidle" });

    // Check mobile menu button is visible
    const menuBtn = await mobileHome.locator('button[aria-label*="menu"]').isVisible();
    if (menuBtn) {
      pass("Mobile menu button", "Visible");
    } else {
      fail("Mobile menu button", "Not visible on mobile viewport");
    }

    // Check desktop nav is hidden
    const desktopNav = await mobileHome.locator(".hidden.md\\:flex").first().isVisible();
    if (!desktopNav) {
      pass("Desktop nav hidden on mobile", "Correctly hidden");
    } else {
      fail("Desktop nav hidden on mobile", "Still visible on 375px viewport");
    }

    // Check hero content is readable (not overflowing)
    const heroOverflow = await mobileHome.evaluate(() => {
      const hero = document.querySelector("section");
      if (!hero) return false;
      return hero.scrollWidth > hero.clientWidth;
    });
    if (!heroOverflow) {
      pass("Hero no horizontal overflow (mobile)", "Content fits viewport");
    } else {
      fail("Hero horizontal overflow (mobile)", "Content wider than viewport");
    }

    // Check CTA buttons are full-width on mobile
    const ctaWidth = await mobileHome.evaluate(() => {
      const btn = document.querySelector('a[href="/events"] button');
      if (!btn) return 0;
      return btn.getBoundingClientRect().width;
    });
    if (ctaWidth > 300) {
      pass("CTA button width (mobile)", `${Math.round(ctaWidth)}px — full width`);
    } else if (ctaWidth > 0) {
      warn("CTA button width (mobile)", `${Math.round(ctaWidth)}px — may be too narrow`);
    } else {
      warn("CTA button width (mobile)", "Could not measure");
    }

    // Take mobile screenshot
    await mobileHome.screenshot({ path: "/tmp/mmatf-mobile-home.png" });
    pass("Mobile homepage screenshot", "Saved to /tmp/mmatf-mobile-home.png");
    await mobileHome.close();

    // Mobile events page
    const mobileEvents = await mobileContext.newPage();
    await mobileEvents.goto(`${BASE_URL}/events`, { waitUntil: "networkidle" });

    // Check cards stack in single column
    const cardLayout = await mobileEvents.evaluate(() => {
      const cards = document.querySelectorAll('[class*="aspect-video"]');
      if (cards.length < 2) return "insufficient";
      const first = cards[0].getBoundingClientRect();
      const second = cards[1].getBoundingClientRect();
      // If second card is below first (not beside), they're stacking
      return second.top > first.bottom ? "stacked" : "side-by-side";
    });
    if (cardLayout === "stacked") {
      pass("Event cards stack on mobile", "Single column layout");
    } else {
      fail("Event cards stack on mobile", `Layout: ${cardLayout}`);
    }

    // Check no horizontal scroll on events page
    const eventsOverflow = await mobileEvents.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    if (!eventsOverflow) {
      pass("No horizontal scroll (mobile events)", "Content fits viewport");
    } else {
      fail("Horizontal scroll (mobile events)", "Page wider than viewport");
    }

    await mobileEvents.screenshot({ path: "/tmp/mmatf-mobile-events.png" });
    pass("Mobile events screenshot", "Saved to /tmp/mmatf-mobile-events.png");

    // Mobile pagination: check no horizontal overflow on pagination
    const mobilePagOverflow = await mobileEvents.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    if (!mobilePagOverflow) {
      pass("Mobile pagination no overflow", "Pagination fits viewport");
    } else {
      fail("Mobile pagination overflow", "Pagination wider than viewport");
    }

    // Mobile pagination: check next link works
    const mobileNextHref = await mobileEvents
      .locator('a:has-text("»")')
      .first()
      .getAttribute("href")
      .catch(() => null);
    if (mobileNextHref) {
      await mobileEvents.locator('a:has-text("»")').first().click();
      // See the waitForURL note on the events pagination check above.
      await mobileEvents.waitForURL(/[?&]page=2/, { timeout: 15000 }).catch(() => {});
      const mobilePage2Url = mobileEvents.url();
      const mobilePage2HasEvents = await mobileEvents.evaluate(() => {
        return document.querySelectorAll(".aspect-video").length > 0;
      });
      const mobilePage2Overflow = await mobileEvents.evaluate(() => {
        return document.documentElement.scrollWidth > document.documentElement.clientWidth;
      });
      if (mobilePage2Url.includes("page=2") && mobilePage2HasEvents && !mobilePage2Overflow) {
        pass("Mobile pagination page 2", `URL: ${mobilePage2Url}, no overflow`);
      } else {
        fail(
          "Mobile pagination page 2",
          `URL: ${mobilePage2Url}, events: ${mobilePage2HasEvents}, overflow: ${mobilePage2Overflow}`
        );
      }
    } else {
      warn("Mobile pagination", "No next link found");
    }
    await mobileEvents.close();

    // Mobile state page pagination
    const mobileStatePage = await mobileContext.newPage();
    await mobileStatePage.goto(`${BASE_URL}/events/maine`, {
      waitUntil: "networkidle",
    });
    const mobileStateNextHref = await mobileStatePage
      .locator('a:has-text("»")')
      .first()
      .getAttribute("href")
      .catch(() => null);
    if (mobileStateNextHref && mobileStateNextHref.startsWith("/events/maine?")) {
      pass("Mobile state pagination link", mobileStateNextHref);
    } else if (mobileStateNextHref) {
      fail("Mobile state pagination link", `Wrong path: ${mobileStateNextHref}`);
    } else {
      warn("Mobile state pagination link", "No next link found");
    }
    await mobileStatePage.close();

    // Mobile event detail page
    const mobileDetail = await mobileContext.newPage();
    await mobileDetail.goto(`${BASE_URL}/events/2026-orono-easter-craft-and-vendor-fair`, {
      waitUntil: "networkidle",
    });

    const detailOverflow = await mobileDetail.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    if (!detailOverflow) {
      pass("No horizontal scroll (mobile detail)", "Content fits viewport");
    } else {
      fail("Horizontal scroll (mobile detail)", "Page wider than viewport");
    }

    // Check touch targets are at least 44px (icon-only buttons and nav targets)
    const smallTargets = await mobileDetail.evaluate(() => {
      const small: string[] = [];
      document.querySelectorAll("a, button").forEach((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && (rect.width < 44 || rect.height < 44)) {
          const text = el.textContent?.trim() || "";
          const hasSvg = !!el.querySelector("svg");
          // Only flag icon-only targets (no text, just an icon)
          // Text links and buttons with text labels are acceptable under 44px
          if (text.length === 0 && hasSvg) {
            const label = el.getAttribute("aria-label") || "no label";
            small.push(`${label} (${Math.round(rect.width)}x${Math.round(rect.height)})`);
          }
        }
      });
      return small;
    });
    if (smallTargets.length === 0) {
      pass("Touch targets >= 44px (mobile detail)", "All icon-only targets adequate");
    } else {
      warn(
        "Touch targets (mobile detail)",
        `${smallTargets.length} icon-only target(s) under 44px: ${smallTargets.join(", ")}`
      );
    }

    await mobileDetail.screenshot({ path: "/tmp/mmatf-mobile-detail.png" });
    pass("Mobile detail screenshot", "Saved to /tmp/mmatf-mobile-detail.png");
    await mobileDetail.close();
    await mobileContext.close();
  } finally {
    await browser.close();
  }

  // ── Static asset caching (OPE-476) ─────────────────────────
  //
  // Informational rather than gating: this workflow runs weekly with
  // `continue-on-error: true`. The gate is scripts/check-static-asset-cache.ts
  // in ci.yml, which fails the PR that edits `public/_headers`. This confirms
  // the rule survives the round trip through the build into Workers Static
  // Assets — which the source guard, reading only the repo, cannot see.
  console.log("\n--- Static asset caching ---");
  try {
    // Discover a real hashed asset from the served HTML rather than hardcoding
    // one: every filename under /_next/static/ changes on each build, so a
    // literal path would 404 the day after it was written.
    const html = await (await fetch(BASE_URL)).text();
    const assetPath = /\/_next\/static\/[\w./-]+\.(?:js|css|woff2)/.exec(html)?.[0];

    if (!assetPath) {
      warn("Static asset cache header", "No /_next/static/ asset found in homepage HTML to probe");
    } else {
      const assetUrl = `${BASE_URL}${assetPath}`;
      const cc = (await fetch(assetUrl, { method: "HEAD" })).headers.get("cache-control") ?? "";
      const maxAge = Number(/max-age=(\d+)/.exec(cc)?.[1] ?? 0);

      if (/\bimmutable\b/.test(cc) && maxAge >= 31_536_000) {
        pass("Static asset cache header", `${assetPath} -> ${cc}`);
      } else if (/must-revalidate/.test(cc) && maxAge === 0) {
        // The exact Workers Static Assets default — i.e. `_headers` is not
        // reaching this prefix at all, which is the OPE-476 regression.
        fail(
          "Static asset cache header",
          `${assetPath} -> "${cc}" — the Workers Static Assets default. The ` +
            `/_next/static/* rule in public/_headers is not being applied.`
        );
      } else {
        fail(
          "Static asset cache header",
          `${assetPath} -> "${cc}" (expected immutable, max-age >= 1y)`
        );
      }

      // The other half of the invariant, and the more dangerous direction:
      // HTML is not content-addressed, so a long cache there would pin a stale
      // page in browsers with no way to invalidate it.
      const htmlCc =
        (await fetch(`${BASE_URL}/about`, { method: "HEAD" })).headers.get("cache-control") ?? "";
      if (/\bimmutable\b/.test(htmlCc)) {
        fail("Page HTML is not immutable", `/about -> "${htmlCc}" — HTML must stay revalidatable`);
      } else {
        pass("Page HTML is not immutable", `/about -> ${htmlCc || "(no cache-control)"}`);
      }
    }
  } catch (err) {
    warn(
      "Static asset cache header",
      `Probe failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // ── Print Results ──────────────────────────────────────────
  console.log("\n" + "=".repeat(70));
  console.log("PRODUCTION VERIFICATION RESULTS");
  console.log("=".repeat(70));

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const warned = results.filter((r) => r.status === "WARN").length;

  for (const r of results) {
    const icon = r.status === "PASS" ? "OK" : r.status === "FAIL" ? "FAIL" : "WARN";
    console.log(`  [${icon}] ${r.name}`);
    console.log(`        ${r.detail}`);
  }

  console.log("=".repeat(70));
  console.log(`  ${passed} passed, ${failed} failed, ${warned} warnings`);
  console.log("=".repeat(70));

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  if (wafBlock) console.error(`::error title=Blocked by Cloudflare WAF::${wafBlock}`);
  console.error("Script failed:", err);
  process.exit(1);
});
