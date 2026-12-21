#!/usr/bin/env bash
# OPE-1287 — run an apt-backed install (e.g. `npx playwright install-deps
# chromium webkit`) with a per-attempt time limit, and retry on a DIFFERENT
# mirror when an attempt runs out of time.
#
# Why a different mirror and not a plain retry: every recorded timeout of the
# Playwright deps step was a slow mirror, not a stall. On 2026-12-16 (run
# 49854874742, E2E attempt 1) azure.archive.ubuntu.com delivered a steady
# ~70 KB/s (3.0 MB in 45s, 13.4 MB in 180s) against 111 MB still to fetch, so
# the same command against the same mirror could not have finished. The runner
# image points apt at `mirror+file:/etc/apt/apt-mirrors.txt`; from the second
# attempt on, this script points it straight at archive.ubuntu.com instead.
# .deb files that finished downloading stay in /var/cache/apt/archives under
# their package file names, so a retry keeps that progress whichever mirror it
# uses.
#
# Usage: bash scripts/ci-apt-mirror-fallback.sh <command> [args...]
#
# Knobs (defaults are for CI; the test overrides them):
#   APT_ATTEMPTS           attempts in total (default 3)
#   APT_ATTEMPT_SECONDS    time limit per attempt (default 270)
#   APT_FALLBACK_MIRROR    mirror for attempts 2+ (default http://archive.ubuntu.com/ubuntu/)
#   APT_SOURCES_FILES      space-separated apt source files to repoint
#   APT_SUDO               privilege prefix (default sudo; the test sets it empty)
set -uo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

attempts="${APT_ATTEMPTS:-3}"
attempt_seconds="${APT_ATTEMPT_SECONDS:-270}"
fallback_mirror="${APT_FALLBACK_MIRROR:-http://archive.ubuntu.com/ubuntu/}"
sources_files="${APT_SOURCES_FILES:-/etc/apt/sources.list.d/ubuntu.sources /etc/apt/sources.list}"
sudo_cmd="${APT_SUDO-sudo}"

switch_mirror() {
  local switched=0 f
  for f in $sources_files; do
    if [ -f "$f" ] && grep -q 'mirror+file:' "$f"; then
      $sudo_cmd sed -i "s#mirror+file:[^ ]*#${fallback_mirror}#g" "$f" && switched=1
      echo "apt-mirror-fallback: $f now points at ${fallback_mirror}"
    fi
  done
  if [ "$switched" -eq 0 ]; then
    echo "apt-mirror-fallback: no mirror+file entry found in: ${sources_files} (retrying on the same sources)"
  fi
}

# A killed attempt can leave apt-get running under sudo, or dpkg half-configured.
tidy_after_kill() {
  $sudo_cmd pkill -TERM -x apt-get 2>/dev/null || true
  sleep "${APT_TIDY_SLEEP:-3}"
  $sudo_cmd dpkg --configure -a 2>/dev/null || true
}

rc=1
for ((i = 1; i <= attempts; i++)); do
  if [ "$i" -eq 2 ]; then switch_mirror; fi
  echo "apt-mirror-fallback: attempt ${i}/${attempts}, limit ${attempt_seconds}s: $*"
  start=$(date +%s)
  timeout --kill-after=15 "$attempt_seconds" "$@"
  rc=$?
  took=$(($(date +%s) - start))
  if [ "$rc" -eq 0 ]; then
    echo "apt-mirror-fallback: attempt ${i} succeeded in ${took}s"
    exit 0
  fi
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    echo "::warning title=apt install attempt ${i} timed out::after ${took}s (limit ${attempt_seconds}s); usually a slow apt mirror (OPE-1287)"
    tidy_after_kill
  else
    echo "::warning title=apt install attempt ${i} failed::exit ${rc} after ${took}s"
  fi
done

echo "::error title=apt install failed after ${attempts} attempts::last exit ${rc}. Attempts 2+ used ${fallback_mirror}. See OPE-1287."
exit "$rc"
