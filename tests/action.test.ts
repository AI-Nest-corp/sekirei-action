import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { parse } from "yaml";
import { command, capture } from "../src/agents/cli.js";
test("Action pins dependencies, always cleans up, and scopes credentials", () => {
  const action = parse(readFileSync("action.yml", "utf8"));
  assert.equal(action.inputs["api-url"].required, false);
  assert.equal(action.inputs["api-key"].required, true);
  for (const step of action.runs.steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
  const run = action.runs.steps.find((s: { id: string }) => s.id === "agent");
  assert.equal(run.env["INPUT_API-KEY"], undefined);
  assert.equal(run.env["INPUT_GITHUB-TOKEN"], undefined);
  const metrics = action.runs.steps.find((s: { name: string }) => s.name === "Record scan metrics");
  assert.match(metrics.if, /always\(\)/);
  assert.ok(metrics.env["INPUT_API-KEY"]);
  assert.equal(metrics.env["INPUT_AI-API-KEY"], undefined);
  const findings = action.runs.steps.find((s: { name: string }) => s.name === "Record scan findings");
  assert.match(findings.if, /always\(\)/);
  assert.ok(findings.env["INPUT_API-KEY"]);
  assert.equal(findings.env["INPUT_AI-API-KEY"], undefined);
  assert.equal(findings.env["INPUT_GITHUB-TOKEN"], undefined);
  const notify = action.runs.steps.find((s: { id: string }) => s.id === "notify");
  assert.match(notify.if, /always\(\)/);
  assert.equal(notify.env["SEKIREI_SCAN_OUTCOME"], "${{ steps.finalize.outcome }}");
  const summary = action.runs.steps.find((s: { name: string }) => s.name === "Write workflow run summary");
  assert.equal(summary.if, "always()");
  assert.ok(!Object.keys(summary.env).some(key => key.startsWith("INPUT_")));
  assert.match(action.runs.steps.at(-1).if, /always\(\)/);
  assert.deepEqual(Object.keys(parse(readFileSync(".github/workflows/smoke.yml", "utf8")).on), ["workflow_dispatch"]);
  assert.ok(!readFileSync("src/main.ts", "utf8").includes("core.setSecret(result.skill.content)"));
});
test("run summary publishes the report or an early-outcome message", async t => {
  const temp = await mkdtemp(join(tmpdir(), "sekirei-summary-test-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const state = join(temp, "sekirei-state");
  const summary = join(temp, "summary.md");
  await mkdir(join(state, "report"), { recursive: true });
  const publish = async (status: string, stateDir: string) => {
    await writeFile(summary, "");
    await promisify(execFile)(process.execPath, ["--import", "tsx", "src/main.ts", "summary"], {
      env: { ...process.env, RUNNER_TEMP: temp, SEKIREI_PREPARE_STATUS: status, SEKIREI_STATE_DIR: stateDir, GITHUB_STEP_SUMMARY: summary },
    });
    return readFile(summary, "utf8");
  };
  assert.match(await publish("skipped", ""), /scan skipped/);
  assert.match(await publish("failed", state), /did not produce a report/);
  const report = "**Sekirei scan incomplete**\n\n指摘 ID `123`\n";
  await writeFile(join(state, "report", "report.md"), report);
  assert.equal(await publish("failed", state), report);
});
test("provider CLI flags disable command execution and custom project settings", () => {
  const claude = command("claude", "/tmp/test", "");
  assert.ok(claude.args.includes("--bare")); assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  const codex = command("codex", "/tmp/test", "");
  assert.ok(codex.args.includes("features.shell_tool=false")); assert.ok(codex.args.includes("--ignore-user-config"));
});
test("process errors never echo raw stderr and timeouts stop the child", async () => {
  await assert.rejects(capture(process.execPath, ["-e", "console.error('secret-value');process.exit(1)"], { cwd: process.cwd(), env: {}, timeout: 5000 }), (e: unknown) => e instanceof Error && !e.message.includes("secret-value"));
  await assert.rejects(capture(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { cwd: process.cwd(), env: {}, timeout: 50 }), /time limit/);
});

test("provider failures distinguish rejected keys, access and throttling without echoing details", async () => {
  const { identifyProviderFailure } = await import("../src/agents/failure.js");
  const samples = [
    ["claude", "", "API Error: 403 permission_error; private-detail", /アクセスを拒否/],
    ["claude", "", "API Error: 402 billing_error; private-detail", /請求設定/],
    ["codex", '{"type":"error","message":"unexpected status 401 Unauthorized: private-detail"}', "", /Codex の API 認証/],
    ["codex", '{"type":"turn.failed","error":{"message":"unexpected status 403 Forbidden: private-detail"}}', "", /アクセスを拒否/],
    ["codex", '{"type":"turn.failed","error":{"message":"Quota exceeded. Check your plan and billing details. private-detail"}}', "", /請求設定/],
    ["codex", '{"type":"turn.failed","error":{"message":"HTTP 429 insufficient_quota private-detail"}}', "", /請求設定/],
    ["codex", '{"type":"turn.failed","error":{"message":"exceeded retry limit, last status: 429 Too Many Requests; private-detail"}}', "", /レート制限/],
  ] as const;
  for (const [agent, output, stderr, message] of samples) {
    const diagnosed = identifyProviderFailure(agent, output, stderr);
    assert.match(diagnosed?.message ?? "", message);
    assert.ok(!diagnosed?.message.includes("private-detail"));
  }
  assert.equal(identifyProviderFailure("claude", "", "unrecognized provider output"), undefined);
});

test("credit exhaustion is visible in the Action error and job summary", {
  skip: process.platform !== "linux" || process.arch !== "x64",
}, async t => {
  const temp = await mkdtemp(join(tmpdir(), "sekirei-credits-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const { git } = await import("../src/scan/scope.js");
  git(temp, ["init", "-b", "main"]);
  await writeFile(join(temp, "index.ts"), "export const n = 1;");
  git(temp, ["add", "index.ts"]);
  git(temp, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"]);
  const stub = join(temp, "mock.mjs");
  await writeFile(stub, `
    globalThis.fetch = async url => new URL(url).href === "https://api.sekirei.ai/api/v1/executions"
      ? Response.json({ code: "insufficient_credits", message: "private-detail" }, { status: 409 })
      : new Response(null, { status: 404 });
  `);
  const event = join(temp, "event.json");
  const output = join(temp, "output");
  const summary = join(temp, "summary");
  await Promise.all([writeFile(event, "{}"), writeFile(output, ""), writeFile(summary, "")]);
  const env = {
    PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_WORKSPACE: temp, GITHUB_OUTPUT: output,
    GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: event, GITHUB_SERVER_URL: "https://github.com",
    GITHUB_RUN_ID: "123", GITHUB_REPOSITORY_ID: "456", GITHUB_REPOSITORY: "owner/repo",
    GITHUB_SHA: git(temp, ["rev-parse", "HEAD"]).toString().trim(),
    INPUT_AGENT: "claude", "INPUT_SCAN-TYPE": "full",
    "INPUT_API-KEY": "test", "INPUT_AI-API-KEY": "test", "INPUT_GITHUB-TOKEN": "test", "INPUT_TIMEOUT-MINUTES": "1",
  };
  const node = promisify(execFile);
  const args = ["--import", "tsx", "--import", stub, "src/main.ts"];
  await assert.rejects(node(process.execPath, [...args, "prepare"], { env }), (error: { stdout: string }) => {
    assert.match(error.stdout, /::error::Sekirei のクレジットが不足.*利用状況.*再実行/);
    assert.doesNotMatch(error.stdout, /private-detail/);
    return true;
  });
  const outputs = await readFile(output, "utf8");
  assert.doesNotMatch(outputs, /execution-id|ready<</);
  const state = outputs.match(/state-dir<<[^\n]+\n([^\n]+)/)?.[1];
  assert.ok(state);
  await node(process.execPath, [...args, "summary"], {
    env: { PATH: env.PATH, RUNNER_TEMP: temp, SEKIREI_STATE_DIR: state, SEKIREI_PREPARE_STATUS: "failed", GITHUB_STEP_SUMMARY: summary },
  });
  const text = await readFile(summary, "utf8");
  assert.match(text, /Sekirei のクレジットが不足.*利用状況.*再実行/);
  assert.doesNotMatch(text, /private-detail/);
});
