#!/usr/bin/env bash
# Post-deploy production smoke test (OPE-1860). Run by .github/workflows/deploy.yml
# after the main app deploys.
#
# Two checks, unchanged in substance from the inline step this replaced:
#   1. /events renders at least one event link.
#   2. /venues/abbot-square renders content, not the error UI.
#
# What OPE-1860 adds:
#   * When SMOKE_BYPASS_TOKEN is set, every request carries it as `X-Smoke-Token`.
#     The zone's crawler-challenge WAF rule (072dbdf1…, AS14618 / SG / MY) skips
#     requests that carry the right value, so a GitHub runner that lands on
#     Amazon's network is no longer challenged. Nobody else's traffic changes.
#   * A failure prints the HTTP status, `cf-mitigated` and `cf-ray`, so a WAF
#     challenge reads as a WAF challenge rather than as a broken deploy.
#
# The token is never echoed: it is passed to curl only, and GitHub masks secrets
# in logs anyway.
#
# SMOKE_BASE_URL exists for the local test (src/lib/__tests__/post-deploy-smoke-ope1860.test.ts);
# the workflow never sets it.
set -eu

BASE="${SMOKE_BASE_URL:-https://meetmeatthefair.com}"
TMP="${SMOKE_TMP_DIR:-/tmp}"

hdr=()
if [ -n "${SMOKE_BYPASS_TOKEN:-}" ]; then
  hdr=(-H "X-Smoke-Token: ${SMOKE_BYPASS_TOKEN}")
else
  echo "::warning title=Smoke bypass token not set::SMOKE_BYPASS_TOKEN is empty; a runner on a challenged network (e.g. Amazon AS14618) will get 403."
fi

# fetch <path> <outfile>: GET the page; fail loudly with status + WAF headers on
# a transport error or any HTTP status >= 400 (the old `curl -f` threshold).
fetch() {
  local path="$1" out="$2" headers="$TMP/smoke-headers.txt" code
  if ! code=$(curl -sS --max-time 30 -o "$out" -D "$headers" -w '%{http_code}' "${hdr[@]}" "${BASE}${path}"); then
    echo "FAIL: ${path}: curl could not complete the request"
    exit 1
  fi
  if [ "$code" -ge 400 ] || [ "$code" = "000" ]; then
    local mitigated ray
    mitigated=$(grep -i '^cf-mitigated:' "$headers" | head -n1 | cut -d: -f2- | tr -d '\r ' || true)
    ray=$(grep -i '^cf-ray:' "$headers" | head -n1 | cut -d: -f2- | tr -d '\r ' || true)
    echo "FAIL: ${path} returned HTTP ${code}; cf-mitigated=${mitigated:-none}; cf-ray=${ray:-none}"
    if [ -n "$mitigated" ]; then
      echo "::error title=Smoke test blocked by Cloudflare WAF::${path} got HTTP ${code} with cf-mitigated=${mitigated} (cf-ray ${ray:-none}). The site may be fine: the runner was challenged. Check the firewall log for that ray, and that SMOKE_BYPASS_TOKEN matches the WAF rule's skip clause."
    fi
    head -c 2000 "$out" || true
    echo
    exit 1
  fi
}

echo "Smoke: /events renders event links"
fetch '/events' "$TMP/smoke-events.html"
if ! grep -qE 'href="/events/[a-z0-9-]+"' "$TMP/smoke-events.html"; then
  echo "FAIL: /events rendered no event links"
  head -c 2000 "$TMP/smoke-events.html"
  exit 1
fi

echo "Smoke: known-good venue returns content, not the error UI"
fetch '/venues/abbot-square' "$TMP/smoke-venue.html"
if grep -q 'Service temporarily unavailable' "$TMP/smoke-venue.html"; then
  echo "FAIL: /venues/abbot-square rendered the error UI"
  head -c 2000 "$TMP/smoke-venue.html"
  exit 1
fi

echo "Smoke passed."
