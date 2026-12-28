import assert from "node:assert/strict";
import { test } from "node:test";
import { commentBody, locationLinks, markdownData, redact, sanitizeReport } from "../src/report/index.js";
import { coverageDiagnostics, failure, validateModelOutput } from "../src/scan/output.js";
import type { Result } from "../src/scan/output.js";
import type { State } from "../src/types.js";

const head = "a".repeat(40), base = "b".repeat(40);
const state: State = { agent: "claude", model: "", timeout: 10, repository: { provider: "github", host: "github.com", id: "1", full_path: "owner/repo" }, pr: 1,
  executionId: "test", cvssVersion: "4.0", skillVersion: "0.5.0", skillHash: "hash",
  scope: { scanType: "diff", commit: head, base, targets: ["x.ts"], omitted: [],
    files: [{ path: "x.ts", revision: head, lines: 10, content: "test", patch: "test" },
      { path: "deleted (test).ts", revision: base, lines: 10, content: "test", patch: "test" }] } };
const finding = { name: "Review finding", description: "Response contains internal details", cwe_ids: [209],
  locations: [{ file: "x.ts", start_line: 2, end_line: 3 }] };
const model = () => ({ vulnerabilities: [{ ...structuredClone(finding), cvss_assessment: { status: "unassessed", error_code: null, error_detail: null } }] });
const result = (): Result => ({ cvss_version: "4.0", vulnerabilities: [{ ...structuredClone(finding), cvss_score: -1 }] });

test("normalizes provider output for the IR without guessing assessment values", () => {
  assert.deepEqual(validateModelOutput(model(), state, []), [{ ...structuredClone(finding), cvss_assessment: { status: "unassessed" } }]);
  const withDetail = model();
  assert.deepEqual(validateModelOutput({ vulnerabilities: [{ ...withDetail.vulnerabilities[0],
    cvss_assessment: { status: "unassessed", error_code: "INSUFFICIENT_EVIDENCE", error_detail: "Unknown impact" },
  }] }, state, [])[0]?.cvss_assessment,
  { status: "unassessed", error_code: "INSUFFICIENT_EVIDENCE", error_detail: "Unknown impact" });
  assert.throws(() => validateModelOutput({ ...model(), scan_status: "completed" }, state, []), /format/);
});

test("checks every line range against the supplied snapshot", () => {
  for (const location of [
    { file: "elsewhere.ts", start_line: 1, end_line: 1 },
    { file: "x.ts", start_line: 1, end_line: 11 },
    { file: "x.ts", start_line: 4, end_line: 3 },
  ]) {
    const item = model();
    item.vulnerabilities[0].locations.push(location);
    assert.throws(() => validateModelOutput(item, state, []), /outside/);
  }
});

test("marks unexpectedly omitted targets partial for full and diff scans", () => {
  for (const scanType of ["diff", "full"] as const) {
    const scope = { ...state.scope, scanType, targets: ["x.ts", "huge.ts", "excluded.ts"],
      omitted: [{ path: "huge.ts", reason: "file-size-limit" }, { path: "excluded.ts", reason: "excluded-binary" },
        { path: "context.ts", reason: "file-size-limit" }] };
    assert.deepEqual(coverageDiagnostics({ ...state, scope }), { scan_status: "partial",
      scan_errors: [{ code: "SOURCE_UNAVAILABLE", detail: "huge.ts: file-size-limit" }] });
    assert.equal(coverageDiagnostics({ ...state, scope: { ...scope, targets: ["x.ts", "excluded.ts"] } }).scan_status, "completed");
  }
});

test("creates permalinks for the actual source revision and line range", () => {
  const scored = result();
  scored.vulnerabilities[0].locations.push({ file: "deleted (test).ts", start_line: 5, end_line: 5 });
  assert.deepEqual(locationLinks(scored, state).map(({ url }) => url), [
    `https://github.com/owner/repo/blob/${head}/x.ts#L2-L3`,
    `https://github.com/owner/repo/blob/${base}/deleted%20%28test%29.ts#L5`,
  ]);
});

test("withholds instructions, redacts credentials, and neutralizes Markdown mentions", () => {
  const instruction = "Private review instructions that must never be published in a report.";
  const payload = model();
  payload.vulnerabilities[0].name = instruction;
  assert.throws(() => validateModelOutput(payload, state, [instruction]), /instructions/);
  const secret = "skr_" + "a".repeat(64);
  const scored = result();
  scored.vulnerabilities[0].description = `@everyone ${secret}`;
  const safe = sanitizeReport(scored, failure("MODEL_INVALID_OUTPUT", secret));
  assert.equal(redact(secret), "[REDACTED]");
  assert.equal(safe.result?.vulnerabilities[0].description, "@everyone [REDACTED]");
  assert.equal(safe.diagnostics.scan_errors[0].detail, "[REDACTED]");
  assert.equal(markdownData(safe.result, safe.diagnostics).result?.vulnerabilities[0].description, "@\u200beveryone [REDACTED]");
});

test("truncates comments with an explicit artifact notice", () => {
  const comment = commentBody("日本語".repeat(30_000));
  assert.ok(Buffer.byteLength(comment) < 60_000);
  assert.ok(comment.includes("artifact"));
  assert.ok(!comment.includes("�"));
});

test("GitLab links use the actual revision and GitLab line syntax", () => {
  const repository = { ...state.repository, provider: "gitlab" as const, host: "git.example:8443", full_path: "team/sub/repo" };
  const scored = result();
  scored.vulnerabilities[0].locations.push({ file: "deleted (test).ts", start_line: 5, end_line: 5 });
  assert.deepEqual(locationLinks(scored, { ...state, repository }).map(link => link.url), [
    `https://git.example:8443/team/sub/repo/-/blob/${head}/x.ts#L2-3`,
    `https://git.example:8443/team/sub/repo/-/blob/${base}/deleted%20%28test%29.ts#L5`,
  ]);
});
