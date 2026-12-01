/**
 * OPE-1743 — deploy.yml's `record-deploy` job. Its first prod run (46723467343)
 * went green and wrote NOTHING: RUN_STARTED came from `github.run_started_at`,
 * which is not a populated context value, so the validator refused the row and
 * `continue-on-error` swallowed it. The start time is now read from the Actions
 * API (the stored fact). This pins that, and the job's shape.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const yml = readFileSync(join(process.cwd(), ".github/workflows/deploy.yml"), "utf8");
const start = yml.indexOf("\n  record-deploy:");
const job = yml.slice(start); // record-deploy is the last job in the file

describe("OPE-1743 — record-deploy", () => {
  it("exists and runs after every deploy job, on any outcome", () => {
    expect(start).toBeGreaterThan(0);
    expect(job).toContain("needs: [gate, d1-migrate, deploy-worker, deploy-mcp-server]");
    expect(job).toContain("if: always() && needs.gate.outputs.decision == 'deploy'");
  });

  it("reads the run start from the Actions API, not the empty github.run_started_at context", () => {
    expect(job).not.toContain("${{ github.run_started_at");
    expect(job).toContain(
      'gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN_ID" --jq .run_started_at'
    );
    expect(job).toMatch(/actions: read/);
    expect(job).toMatch(/GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  });
});
