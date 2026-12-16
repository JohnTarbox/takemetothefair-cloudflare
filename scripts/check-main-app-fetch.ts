#!/usr/bin/env tsx
/**
 * OPE-1832 — the MCP Worker must not call the main app with a bare `fetch()`.
 *
 * Both Workers are on one zone. A public `fetch("https://meetmeatthefair.com/…")`
 * made while the MCP Worker serves an inbound request returned HTTP 401
 * (OPE-258) and HTTP 522 (OPE-1684, OPE-1823), while the same call over the
 * MAIN_APP service binding worked. Tests cannot see it: they stub `fetch`.
 *
 * Flags `fetch(x, …)` in mcp-server/src when `x` contains MAIN_APP_URL, or is a
 * variable whose initializer does. A call with a service-binding branch beside
 * it (`env.MAIN_APP ? env.MAIN_APP.fetch(…) : fetch(…)`) is allowed.
 *
 * Usage: npx tsx scripts/check-main-app-fetch.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Files allowed a bare call, with the reason. */
export const ALLOWED: Record<string, string> = {
  "mcp-server/src/main-app-fetch.ts": "the helper itself: its fallback is the public URL",
  "mcp-server/src/helpers.ts":
    "tries the binding first, public URL only when it is missing or failed",
  "mcp-server/src/pending-pings.ts": "tries the binding first, public URL only when it is missing",
};

/** Lines of bare main-app fetches in one file. Exported for the test. */
export function bareMainAppFetches(source: string, name = "x.ts"): number[] {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const inits: Array<{ name: string; pos: number; text: string }> = [];
  const lines: number[] = [];
  const collect = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
      inits.push({ name: n.name.text, pos: n.pos, text: n.initializer.getText(sf) });
    ts.forEachChild(n, collect);
  };
  collect(sf);
  // The nearest earlier declaration of that name, one step deep.
  const usesMainApp = (arg: ts.Expression): boolean => {
    const text = arg.getText(sf);
    if (text.includes("MAIN_APP_URL")) return true;
    const root = text.match(/^[A-Za-z_$][\w$]*/)?.[0];
    const decl = inits.filter((d) => d.name === root && d.pos < arg.pos).at(-1);
    return !!decl && decl.text.includes("MAIN_APP_URL");
  };
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "fetch" &&
      n.arguments[0] &&
      usesMainApp(n.arguments[0])
    ) {
      let p: ts.Node = n.parent;
      while (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p)) p = p.parent;
      const bound = ts.isConditionalExpression(p) && /\bMAIN_APP\b/.test(p.condition.getText(sf));
      if (!bound) lines.push(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(full);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [full] : [];
  });
}

function main() {
  const files = tsFiles(join(ROOT, "mcp-server/src"));
  const offenders: string[] = [];
  let mentions = 0;
  for (const f of files) {
    const rel = relative(ROOT, f);
    const source = readFileSync(f, "utf8");
    if (!source.includes("MAIN_APP_URL")) continue;
    mentions++;
    if (rel in ALLOWED) continue;
    for (const line of bareMainAppFetches(source, rel)) offenders.push(`${rel}:${line}`);
  }
  console.log(`Scanned ${files.length} MCP files; ${mentions} mention MAIN_APP_URL.`);
  if (mentions === 0) {
    console.error("Nothing mentions MAIN_APP_URL: the scan is looking in the wrong place.");
    process.exit(1);
  }
  if (offenders.length > 0) {
    console.error(`${offenders.length} bare fetch() call(s) to the main app:\n`);
    for (const o of offenders) console.error(`  ${o}`);
    console.error("\nUse mainAppFetchUrl(env, url, init) from mcp-server/src/main-app-fetch.ts.");
    process.exit(1);
  }
  console.log("OK: every main-app call goes through the service binding.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
