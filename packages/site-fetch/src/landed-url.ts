/**
 * OPE-1250 — what a redirect actually landed on, when that is a Google wrapper.
 *
 * A share.google link does not always redirect to an article. Sharing a Google
 * IMAGE result lands on `google.com/imgres?…&imgrefurl=<page the image is on>`:
 * the page that matters is `imgrefurl`, and everything else on the wrapper is
 * Google's "related images" for OTHER events. Other Google hops
 * (`/share.google?q=…`, `/sorry/…`) name no page at all.
 */

function googleUrl(url: string): URL | null {
  try {
    const u = new URL(url);
    return /^(www\.)?google\.com$/.test(u.hostname.toLowerCase()) ? u : null;
  } catch {
    return null;
  }
}

/** True for a Google image-result page: its own links are unrelated results. */
export function isGoogleImageResult(url: string): boolean {
  return googleUrl(url)?.pathname === "/imgres";
}

/**
 * The page a redirect chain stands for: the page an image result came from, the
 * landed URL itself, or undefined when the landing names no page.
 */
export function pageBehindLandedUrl(landed: string | undefined): string | undefined {
  if (!landed) return undefined;
  const g = googleUrl(landed);
  if (!g) return landed;
  if (g.pathname === "/imgres") {
    const ref = g.searchParams.get("imgrefurl");
    return ref && /^https?:\/\//i.test(ref) && URL.canParse(ref) ? ref : undefined;
  }
  if (g.pathname === "/share.google" || g.pathname.startsWith("/sorry")) return undefined;
  return landed;
}
