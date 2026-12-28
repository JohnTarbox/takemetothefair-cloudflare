/**
 * OPE-1365 — the per-page admin guard for `src/app/admin/**\/page.tsx`.
 *
 * Why every page needs this even though `src/app/admin/layout.tsx` already
 * checks the role: the App Router decides which segments to render from the
 * client-supplied `Next-Router-State-Tree` header. A request with `RSC: 1` and
 * a state tree that says "the /admin layout is already mounted" renders ONLY
 * the page segment — the layout (and its redirect) never runs. Reproduced
 * locally against `next dev` on 2026-10-15: signed out, `/admin/claims` with
 * such a tree returned 200 with the claimant's email in the RSC payload while
 * the plain GET 307'd to /login. A layout is navigation chrome, not an
 * authorization boundary; the page has to check for itself.
 *
 * Mirrors the layout's rule exactly so the two never disagree: the NextAuth
 * session must have `role === "ADMIN"`, or the request is redirected to
 * /login. (The read-only Claude Bearer token this once also accepted was
 * retired on 2026-12-27, OPE-1091 / OPE-1924.)
 *
 * CI guard: `src/lib/__tests__/
 * admin-pages-require-admin.test.ts` fails if any server-component admin page
 * stops calling this.
 */
import { redirect } from "next/navigation";
import type { Session } from "next-auth";
import { auth } from "@/lib/auth";

export const ADMIN_LOGIN_REDIRECT = "/login?callbackUrl=/admin";

/**
 * Returns the admin session. Never returns for anyone else — `redirect()` throws.
 */
export async function requireAdmin(): Promise<Session> {
  const session = await auth();
  if (!session || session.user?.role !== "ADMIN") {
    redirect(ADMIN_LOGIN_REDIRECT);
  }
  return session;
}
