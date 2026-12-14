import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDiffPlan, reviewDiff } from "../src/scan/diff.js";
import { collectDiffScope, git } from "../src/scan/scope.js";
import { identifyProviderFailure } from "../src/agents/failure.js";
import type { Scope } from "../src/types.js";

const scanID = "a".repeat(32), attemptID = "b".repeat(32);
const scope: Scope = {
  scanType: "diff", commit: "c".repeat(40), base: "d".repeat(40),
  files: [], omitted: [], targets: ["routes.ts"],
};
const changed = { path: "routes.ts", start_line: 1, end_line: 2, side: "head", source: "changed route" };
const context = { path: "auth.ts", start_line: 1, end_line: 1, side: "head", source: "requested context" };
const request = { ...context, reason: "referenced by changed route" };
const { path, start_line, end_line, reason } = request;

test("diff review retrieves only requested context and submits through the CLI", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sekirei-diff-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const steps: string[] = [];
  let round = 0;
  const result = await reviewDiff({
    dir, scope, plan: { scan_id: scanID, units: 1 }, instructions: [], prompt: "Review", timeout: 10_000,
    warn: assert.fail,
    review: async (prompt) => {
      ++round;
      assert.match(prompt, /changed route/);
      assert.doesNotMatch(prompt, /unrelated source/);
      if (round === 1) {
        assert.doesNotMatch(prompt, /requested context/);
        return { context_requests: [{ path, start_line, end_line, reason }], vulnerabilities: [] };
      }
      assert.match(prompt, /requested context/);
      return { context_requests: [], vulnerabilities: [] };
    },
    cli: async (args) => {
      steps.push(args[0]);
      switch (args[0]) {
        case "next": return { status: "assigned", unit_id: 1, attempt_id: attemptID, ranges: [changed] };
        case "context":
          assert.deepEqual(args.slice(1), [scanID, "--attempt", attemptID, "--path", path, "--start", "1", "--end", "1", "--reason", reason]);
          return context;
        case "submit":
          assert.deepEqual(JSON.parse(await readFile(args.at(-1)!, "utf8")), { vulnerabilities: [] });
          return { status: "accepted" };
        case "result": return { cvss_version: "4.0", scan_status: "completed", scan_errors: [], vulnerabilities: [] };
        default: assert.fail();
      }
    },
  });
  assert.deepEqual(steps, ["next", "context", "submit", "result"]);
  assert.deepEqual(result.files.map(({ path, revision }) => [path, revision]), [["routes.ts", scope.commit], ["auth.ts", scope.commit]]);
  assert.equal(result.ir.scan_status, "completed");
});

test("invalid context does not read source or submit an incomplete unit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sekirei-diff-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const steps: string[] = [];
  const result = await reviewDiff({
    dir, scope, plan: { scan_id: scanID, units: 1 }, instructions: [], prompt: "", timeout: 10_000,
    warn: (message) => assert.match(message, /did not finish/),
    review: async () => ({
      context_requests: [{ path: "../secret", start_line: 1, end_line: 1, reason: "invalid" }], vulnerabilities: [],
    }),
    cli: async (args) => {
      steps.push(args[0]);
      if (args[0] === "next") return { status: "assigned", unit_id: 1, attempt_id: attemptID, ranges: [changed] };
      if (args[0] === "result") return { cvss_version: "4.0", scan_status: "failed", scan_errors: [], vulnerabilities: [] };
      return assert.fail();
    },
  });
  assert.deepEqual(steps, ["next", "result"]);
  assert.equal(result.ir.scan_status, "failed");
});

test("provider rejection explains the failure in the log and replaces the pending-unit diagnostic", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sekirei-diff-provider-error-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sentinel = "private-provider-response";
  const failure = identifyProviderFailure("claude", JSON.stringify({
    type: "result", is_error: true, result: `API Error: 401 invalid x-api-key (${sentinel})`,
  }), "");
  assert.ok(failure);
  const warnings: string[] = [];
  const result = await reviewDiff({
    dir, scope, plan: { scan_id: scanID, units: 1 }, instructions: [], prompt: "", timeout: 10_000,
    warn: (message) => warnings.push(message),
    review: async () => { throw failure; },
    cli: async (args) => {
      if (args[0] === "next") return { status: "assigned", unit_id: 1, attempt_id: attemptID, ranges: [changed] };
      if (args[0] === "result") return { cvss_version: "4.0", scan_status: "failed", vulnerabilities: [],
        scan_errors: [{ code: "MODEL_REQUEST_FAILED", detail: "unit 1 (active): routes.ts:1-2" }] };
      return assert.fail("unexpected CLI request");
    },
  });
  assert.match(warnings[0], /Claude.*API 認証.*ai-api-key/);
  assert.equal(result.providerFailure, warnings[0]);
  assert.equal(result.ir.scan_errors[0].detail, "レビュー単位 1 · " + warnings[0]);
  assert.ok(!JSON.stringify({ result, warnings }).includes(sentinel));
});

test("Action diff flow with a built Sekirei CLI", { skip: !process.env.SEKIREI_TEST_CLI }, async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "sekirei-diff-real-repo-"));
  const dir = await mkdtemp(join(tmpdir(), "sekirei-diff-real-state-"));
  t.after(() => Promise.all([rm(repo, { recursive: true, force: true }), rm(dir, { recursive: true, force: true })]));
  await cp(process.env.SEKIREI_TEST_CLI!, join(dir, "sekirei-cli"));
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Fixture"]); git(repo, ["config", "user.email", "test@example.invalid"]);
  const commit = () => {
    git(repo, ["add", "."]); git(repo, ["commit", "-m", "fixture"]);
    return git(repo, ["rev-parse", "HEAD"]).toString().trim();
  };
  await writeFile(join(repo, "routes.ts"), "import './auth';\nconsole.log('old');\n");
  await writeFile(join(repo, "auth.ts"), "export const check = true;\n");
  await writeFile(join(repo, "unrelated.ts"), "export const untouched = true;\n");
  const base = commit();
  await writeFile(join(repo, "routes.ts"), "import './auth';\nconsole.log('new');\n");
  const scope = collectDiffScope(repo, commit(), base);
  const plan = await createDiffPlan(dir, repo, scope);
  assert.equal(plan.units, 1);
  let pass = 0;
  const reviewed = await reviewDiff({
    dir, scope, plan, instructions: [], prompt: "", timeout: 10_000, warn: assert.fail,
    review: async (prompt) => {
      assert.doesNotMatch(prompt, /untouched/);
      if (pass++ === 0) return { vulnerabilities: [], context_requests: [{ path, start_line, end_line, reason }] };
      assert.match(prompt, /export const check/);
      return { vulnerabilities: [], context_requests: [] };
    },
  });
  assert.equal(reviewed.ir.scan_status, "completed");
  assert.deepEqual(reviewed.files.map((file) => file.path), ["routes.ts", "auth.ts"]);
});
