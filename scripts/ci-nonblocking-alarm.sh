#!/usr/bin/env bash
# OPE-1670 — a non-blocking CI check failed on main. Since it no longer stops a
# deploy, this is the signal: one standing GitHub issue, opened on the first
# failure and commented on after that, so GitHub emails the repo owner.
# Needs GH_TOKEN (issues: write), WHAT, and the default GITHUB_* env.
set -euo pipefail
title="Non-blocking CI tests failing on main"
run_url="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
body="**${WHAT}** failed on main at \`${GITHUB_SHA:0:8}\`: ${run_url}

This check no longer blocks a production deploy (OPE-1670, option C), so the commit may already be live. Look at the run, fix or re-tier the spec (e2e/tiers.json), and close this issue once main is green again."
num=$(gh issue list --repo "$GITHUB_REPOSITORY" --state open --search "\"${title}\" in:title" --json number,title \
  --jq "map(select(.title == \"${title}\"))[0].number // empty")
if [ -n "$num" ]; then
  gh issue comment "$num" --repo "$GITHUB_REPOSITORY" --body "$body"
  echo "::warning title=Non-blocking check failed::${WHAT} failed; commented on issue #${num}"
else
  gh issue create --repo "$GITHUB_REPOSITORY" --title "$title" --label bug --body "$body"
  echo "::warning title=Non-blocking check failed::${WHAT} failed; opened an issue"
fi
