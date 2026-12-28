import * as core from "@actions/core";
import { mkdtemp, readFile, rm, realpath } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { z } from "zod";
import { completeExecution, newerActionRelease } from "./api/client.js";
import { publishComment } from "./ci/github.js";
import { runGitLab } from "./ci/gitlab.js";
import { commentBody } from "./report/index.js";
import { finalize, install, options, prepareScan, run, sendFindings, sendMetrics } from "./review.js";
import type { State } from "./types.js";

const input = (name: string, required = true) => core.getInput(name, { required });
const env = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required.`); return value; };
function secret(name: string) {
  const value = input(name);
  core.setSecret(value);
  return value;
}
const api = () => ({ url: input("api-url", false), key: secret("api-key") });

async function stateDir() {
  const dir = await realpath(env("SEKIREI_STATE_DIR"));
  const temp = await realpath(env("RUNNER_TEMP"));
  if (dirname(dir) !== temp || !basename(dir).startsWith("sekirei-")) throw new Error("Invalid state directory.");
  return dir;
}
async function prepare() {
  core.setOutput("status", "failed");
  const newer = await newerActionRelease();
  if (newer) core.notice("A newer Sekirei Action release is available: " + newer + ". Update the uses: tag when ready.");
  const settings = options.parse({
    agent: input("agent"), scanType: input("scan-type"), model: input("model", false), timeout: input("timeout-minutes"),
  });
  secret("ai-api-key");
  secret("github-token");
  const eventName = env("GITHUB_EVENT_NAME");
  if (!["pull_request", "workflow_dispatch", "push", "schedule"].includes(eventName)) throw new Error("Unsupported event. pull_request_target is not supported.");
  const event = JSON.parse(await readFile(env("GITHUB_EVENT_PATH"), "utf8"));
  const repository = {
    provider: "github" as const, host: new URL(env("GITHUB_SERVER_URL")).host,
    id: env("GITHUB_REPOSITORY_ID"), full_path: env("GITHUB_REPOSITORY").toLowerCase(),
  };
  if (!/^\d+$/.test(repository.id) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository.full_path)) throw new Error("Invalid repository context.");
  const pr = event.pull_request;
  if (eventName === "pull_request" && (!pr || String(pr.head?.repo?.id) !== repository.id || String(pr.base?.repo?.id) !== repository.id))
    throw new Error("Fork pull requests are not supported.");
  if (settings.scanType === "diff" && eventName !== "pull_request") throw new Error("diff scans require a pull_request event.");
  const workspace = env("GITHUB_WORKSPACE");
  const root = await mkdtemp(join(await realpath(env("RUNNER_TEMP")), "sekirei-"));
  core.setOutput("state-dir", root);
  const state = await prepareScan(root, api(), settings, {
    repository, workspace, runID: env("GITHUB_RUN_ID"), head: pr?.head.sha ?? env("GITHUB_SHA"),
    base: pr?.base.sha ?? null, pr: pr?.number ?? null,
  }, id => core.setOutput("execution-id", id));
  if (!state) {
    core.setOutput("status", "skipped"); core.setOutput("ready", "false"); core.setOutput("findings-count", "0");
    return;
  }
  core.setOutput("ready", "true");
  core.setOutput("artifact-name", `sekirei-${state.executionId}`);
  core.setOutput("report-path", join(root, "report"));
}

async function publish(root: string, state: State) {
  core.setOutput("status", "failed");
  const report = await finalize(root, state, env("SEKIREI_AGENT_OUTCOME") === "success");
  if (report.count !== undefined) core.setOutput("findings-count", String(report.count));
  if (state.scope.scanType === "diff" && state.pr) {
    await publishComment(state.repository, state.pr, commentBody(report.markdown), secret("github-token"), env("GITHUB_API_URL"));
  }
  if (report.failure) throw new Error(report.failure);
  core.setOutput("status", "completed");
}

async function writeRunSummary() {
  let report: string | undefined;
  if (process.env.SEKIREI_STATE_DIR) {
    try {
      const root = await stateDir();
      report = await readFile(join(root, "report/report.md"), "utf8");
    } catch {
      // An early failure can leave a state directory without a report.
    }
  }
  const fallback = process.env.SEKIREI_PREPARE_STATUS === "skipped"
    ? "**Sekirei scan skipped**\n\nスキャン対象のファイルがありませんでした。\n"
    : "**Sekirei scan did not produce a report**\n\n詳細は実行ログを確認してください。\n";
  await core.summary.addRaw(report || fallback).write();
}

async function main() {
  const phase = process.argv[2];
  if (phase === "gitlab") return runGitLab();
  if (phase === "prepare") return prepare();
  if (phase === "summary") return writeRunSummary();
  if (phase === "notify") {
    const id = env("SEKIREI_EXECUTION_ID");
    const result = env("SEKIREI_SCAN_OUTCOME") === "success" ? "succeeded" : "failed";
    return completeExecution({ ...api(), executionId: id, result });
  }
  const root = await stateDir();
  if (phase === "cleanup") return rm(join(root, "private"), { recursive: true, force: true });
  const state = JSON.parse(await readFile(join(root, "private/state.json"), "utf8")) as State;
  if (phase === "install") return install(root, state);
  if (phase === "run") return run(root, state, secret("ai-api-key"), core.warning);
  if (phase === "metrics") return sendMetrics(root, state, api(), core.warning);
  if (phase === "findings") return sendFindings(root, state, api(), core.warning);
  if (phase === "finalize") return publish(root, state);
  throw new Error("Unknown phase.");
}
main().catch((error: unknown) => {
  // Never print raw CLI output, API responses or schema-validation values.
  const message = error instanceof z.ZodError ? "Invalid Action input." : error instanceof Error ? error.message : "Action failed.";
  if (process.argv[2] === "gitlab") {
    console.error(error instanceof z.ZodError ? "Invalid Sekirei configuration." : message);
    process.exitCode = 1;
    return;
  }
  core.setOutput("status", "failed"); core.setFailed(message);
});
