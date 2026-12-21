/**
 * OPE-1287 — the Playwright deps step timed out again after the .deb cache
 * (11-10 Smoke ×2, 12-16 E2E). The 12-16 log shows a slow mirror, not a stall:
 * azure.archive.ubuntu.com at ~70 KB/s with 111 MB to fetch. So the step now
 * runs through scripts/ci-apt-mirror-fallback.sh: each attempt is time-limited,
 * and attempts 2+ point apt at archive.ubuntu.com instead of the image's
 * `mirror+file:` list.
 *
 * This runs the REAL script with a fake installer (whose behaviour per attempt
 * is scripted) and a temporary apt sources file, so it checks what the step
 * will actually do: time out, switch mirror, retry, and fail loudly when every
 * attempt fails.
 */
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const SCRIPT = join(process.cwd(), "scripts/ci-apt-mirror-fallback.sh");
const CI_YML = join(process.cwd(), ".github/workflows/ci.yml");

const SOURCES = `Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: noble noble-updates noble-backports noble-security
Components: main universe restricted multiverse
`;

/** A fake installer: attempt N does plan[N-1] — "ok", "fail" (exit 1) or "hang" (sleep). */
function setup(plan: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "apt-fallback-"));
  const sources = join(dir, "ubuntu.sources");
  writeFileSync(sources, SOURCES);
  const counter = join(dir, "attempts");
  writeFileSync(counter, "0");
  const fake = join(dir, "fake-install.sh");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
n=$(( $(cat "${counter}") + 1 )); echo "$n" > "${counter}"
plan=(${plan.join(" ")})
step="\${plan[$((n-1))]:-fail}"
echo "fake attempt $n: $step (sources: $(grep URIs "${sources}"))"
case "$step" in ok) exit 0 ;; hang) sleep 30 ;; *) exit 1 ;; esac
`
  );
  chmodSync(fake, 0o755);
  return { dir, sources, counter, fake };
}

function run(
  fake: string,
  sources: string,
  extraEnv: Record<string, string> = {}
): Promise<{ code: number; out: string }> {
  // A plain record, not NodeJS.ProcessEnv: the app augments ProcessEnv with
  // required keys (the TS2740 that broke #1966's first CI run).
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    APT_SUDO: "",
    APT_ATTEMPT_SECONDS: "1",
    APT_TIDY_SLEEP: "0",
    APT_SOURCES_FILES: sources,
    APT_FALLBACK_MIRROR: "http://archive.example.test/ubuntu/",
    ...extraEnv,
  };
  return new Promise((resolve) => {
    execFile(
      "bash",
      [SCRIPT, fake, "install-deps", "chromium"],
      { env: env as NodeJS.ProcessEnv },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code: typeof code === "number" ? code : 1, out: stdout + stderr });
      }
    );
  });
}

describe("scripts/ci-apt-mirror-fallback.sh", () => {
  it("first attempt succeeds → exit 0, one attempt, apt sources untouched", async () => {
    const t = setup(["ok"]);
    const r = await run(t.fake, t.sources);
    expect(r.code).toBe(0);
    expect(readFileSync(t.counter, "utf8").trim()).toBe("1");
    expect(readFileSync(t.sources, "utf8")).toBe(SOURCES);
  });

  it("attempt 1 runs out of time → attempt 2 runs on the fallback mirror and succeeds", async () => {
    const t = setup(["hang", "ok"]);
    const r = await run(t.fake, t.sources);
    expect(r.code).toBe(0);
    expect(r.out).toContain("apt install attempt 1 timed out");
    expect(readFileSync(t.counter, "utf8").trim()).toBe("2");
    // The fake saw the switched mirror on attempt 2.
    expect(r.out).toContain(
      "fake attempt 2: ok (sources: URIs: http://archive.example.test/ubuntu/)"
    );
    expect(readFileSync(t.sources, "utf8")).not.toContain("mirror+file:");
  }, 20_000);

  it("every attempt fails → non-zero exit, a named ::error, and exactly APT_ATTEMPTS tries", async () => {
    const t = setup(["hang", "fail", "hang"]);
    const r = await run(t.fake, t.sources);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("::error title=apt install failed after 3 attempts");
    expect(readFileSync(t.counter, "utf8").trim()).toBe("3");
  }, 30_000);

  it("no mirror+file entry → says so and retries on the same sources", async () => {
    const t = setup(["fail", "ok"]);
    writeFileSync(t.sources, "deb http://archive.ubuntu.com/ubuntu noble main\n");
    const r = await run(t.fake, t.sources);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no mirror+file entry found");
  });
});

describe("ci.yml wires every Playwright install step through the fallback", () => {
  it("every `playwright install` step (browsers + deps, both jobs) runs via the wrapper, with room for its three attempts", () => {
    const wf = parse(readFileSync(CI_YML, "utf8")) as {
      jobs: Record<string, { steps?: { run?: string; "timeout-minutes"?: number }[] }>;
    };
    const depsSteps = Object.entries(wf.jobs).flatMap(([job, j]) =>
      (j.steps ?? [])
        .filter((s) => typeof s.run === "string" && /playwright\s+install/.test(s.run))
        .map((s) => ({ job, run: s.run as string, timeout: s["timeout-minutes"] }))
    );
    // Positive landmark: browsers + deps in each of the two jobs.
    expect(depsSteps.map((s) => s.job).sort()).toEqual(["e2e", "e2e", "smoke", "smoke"]);
    for (const s of depsSteps) {
      expect(s.run.startsWith("bash scripts/ci-apt-mirror-fallback.sh ")).toBe(true);
      // 3 attempts x 270s = 13.5 min; the step limit must not cut the third short.
      expect(s.timeout).toBeGreaterThanOrEqual(15);
    }
  });
});
