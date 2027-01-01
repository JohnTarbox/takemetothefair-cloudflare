// OPE-1990 — these pages get the per-request nonce CSP (src/lib/csp.ts), so
// they must render per request: a cached page would carry no nonce and
// 'strict-dynamic' would block every script on it.
// Guarded by scripts/check-nonce-csp-routes.ts.
export const dynamic = "force-dynamic";

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
