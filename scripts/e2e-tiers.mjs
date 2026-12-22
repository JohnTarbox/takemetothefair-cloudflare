#!/usr/bin/env node
/**
 * OPE-1670 — print one E2E tier's spec paths (space-separated) for ci.yml.
 *
 *   node scripts/e2e-tiers.mjs critical   # blocks a deploy
 *   node scripts/e2e-tiers.mjs extended   # runs, alarms, never blocks
 *
 * Exits 1 if any e2e/*.spec.ts is missing from e2e/tiers.json, listed twice, or
 * listed but gone. ci.yml calls this from the BLOCKING step, so a new spec that
 * nobody tiered fails CI instead of silently never running.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const E2E = join(ROOT, "e2e");

export function checkTiers(tiers, specsOnDisk) {
  const problems = [];
  const seen = new Map();
  for (const tier of ["critical", "extended", "excluded"]) {
    for (const f of tiers[tier] ?? []) {
      if (seen.has(f)) problems.push(`${f} is listed in both ${seen.get(f)} and ${tier}`);
      seen.set(f, tier);
      if (!specsOnDisk.includes(f)) problems.push(`${f} is listed in ${tier} but not in e2e/`);
    }
  }
  for (const f of specsOnDisk) {
    if (!seen.has(f)) problems.push(`${f} is in no tier — add it to e2e/tiers.json`);
  }
  return problems;
}

function main() {
  const tier = process.argv[2];
  if (tier !== "critical" && tier !== "extended") {
    console.error("usage: node scripts/e2e-tiers.mjs critical|extended");
    process.exit(2);
  }
  const tiers = JSON.parse(readFileSync(join(E2E, "tiers.json"), "utf8"));
  const specs = readdirSync(E2E).filter((f) => f.endsWith(".spec.ts"));
  const problems = checkTiers(tiers, specs);
  if (problems.length) {
    for (const p of problems) console.error(`e2e-tiers: ${p}`);
    process.exit(1);
  }
  if (!tiers[tier].length) {
    console.error(`e2e-tiers: the ${tier} tier is empty`);
    process.exit(1);
  }
  process.stdout.write(tiers[tier].map((f) => `e2e/${f}`).join(" "));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
