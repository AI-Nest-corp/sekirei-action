import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeExecution } from "../api/client.js";
import { commentBody } from "../report/index.js";
import { finalize, install, options, prepareScan, run, sendFindings, sendMetrics, type Context } from "../review.js";
import type { ScanType, State } from "../types.js";

const id = /^[1-9][0-9]{0,19}$/;
const segment = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const sha = /^[a-f0-9]{40}$/;
function required(env: NodeJS.ProcessEnv, name: string) {
  const value = env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

export function gitLabContext(env: NodeJS.ProcessEnv, scanType: ScanType): Context & { notesURL?: string } {
  const read = (name: string) => required(env, name);
  const server = read("CI_SERVER_URL").replace(/\/$/, "");
  const url = new URL(server);
  const prefix = url.pathname === "/" ? "" : url.pathname.slice(1) + "/";
  if (url.protocol !== "https:" || url.hostname === "github.com" || url.hostname.length > 253 ||
      url.hostname.split(".").some(label => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      server !== url.origin + (prefix ? url.pathname : "") || read("CI_API_V4_URL") !== server + "/api/v4")
    throw new Error("Invalid GitLab HTTPS server or API URL.");
  const path = read("CI_PROJECT_PATH");
  const project = read("CI_PROJECT_ID"), runID = read("CI_JOB_ID"), head = read("CI_COMMIT_SHA");
  const fullPath = prefix + path;
  if (!id.test(project) || !id.test(runID) || !sha.test(head) || fullPath.length > 200 ||
      !path.includes("/") || !fullPath.split("/").every(part => segment.test(part)))
    throw new Error("Invalid GitLab project or job context.");
  const context: Context = {
    repository: { provider: "gitlab", host: url.host, id: project, full_path: fullPath },
    workspace: read("CI_PROJECT_DIR"), runID, head, base: null, pr: null,
  };
  const event = read("CI_PIPELINE_SOURCE");
  if (event !== "merge_request_event") {
    if (scanType !== "full" || !["web", "schedule", "push"].includes(event))
      throw new Error("Use a merge request pipeline for diff, or a web, schedule or push pipeline for full.");
    return context;
  }
  if (read("CI_MERGE_REQUEST_SOURCE_PROJECT_ID") !== project || read("CI_MERGE_REQUEST_PROJECT_ID") !== project)
    throw new Error("Fork merge requests are not supported.");
  if (scanType !== "diff" || read("CI_MERGE_REQUEST_EVENT_TYPE") !== "detached")
    throw new Error("Use a detached merge request pipeline for diff scans.");
  const iid = read("CI_MERGE_REQUEST_IID"), base = read("CI_MERGE_REQUEST_DIFF_BASE_SHA");
  if (!id.test(iid) || !Number.isSafeInteger(Number(iid)) || !sha.test(base))
    throw new Error("Invalid merge request context.");
  return { ...context, base, pr: Number(iid), notesURL: `${server}/api/v4/projects/${project}/merge_requests/${iid}/notes` };
}

export async function publishNote(url: string, markdown: string, token: string) {
  // GitLab interprets slash commands in notes. Never run commands from model or repository text.
  const body = commentBody(markdown).replace(/^([ \t]*)\//gm, "$1&#47;");
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    body: JSON.stringify({ body }),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`MR comment failed (HTTP ${response.status}). See job artifacts.`);
}

async function saveReports(root: string, output: string) {
  for (const file of ["report.md", "report.json", "result.json"]) {
    try {
      await copyFile(join(root, "report", file), join(output, file), constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function runGitLab(env = process.env) {
  const settings = options.parse({
    agent: env.SEKIREI_AGENT ?? "claude", scanType: env.SEKIREI_SCAN_TYPE ?? "diff",
    model: env.SEKIREI_MODEL ?? "", timeout: env.SEKIREI_TIMEOUT_MINUTES ?? "10",
  });
  const context = gitLabContext(env, settings.scanType);
  const api = { url: required(env, "SEKIREI_API_URL"), key: required(env, "SEKIREI_API_KEY") };
  const aiKey = required(env, "SEKIREI_AI_API_KEY");
  const output = join(context.workspace, "sekirei-reports-" + context.runID);
  // Never write through a checked-in symlink or merge artifacts with repository files.
  await mkdir(output, { mode: 0o700 });
  const root = await mkdtemp(join(tmpdir(), "sekirei-"));
  let executionId: string | undefined;
  let state: State | null = null;
  let completed = false;
  try {
    state = await prepareScan(root, api, settings, context, id => { executionId = id; });
    if (!state) {
      console.log("Sekirei scan skipped: no review targets.");
      return;
    }
    let agentSucceeded = false;
    try {
      await install(root, state);
      await run(root, state, aiKey, console.warn);
      agentSucceeded = true;
    } finally {
      const report = await finalize(root, state, agentSucceeded);
      if (context.notesURL && env.SEKIREI_GITLAB_TOKEN)
        await publishNote(context.notesURL, report.markdown, env.SEKIREI_GITLAB_TOKEN);
      if (report.failure && agentSucceeded) throw new Error(report.failure);
      if (agentSucceeded) console.log(`Sekirei scan completed: ${report.count} findings.`);
    }
    completed = true;
  } finally {
    try {
      if (executionId) await completeExecution({ ...api, executionId, result: completed ? "succeeded" : "failed" });
    } finally {
      try {
        if (state) {
          await sendMetrics(root, state, api, console.warn);
          await sendFindings(root, state, api, console.warn);
        }
        await saveReports(root, output);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
}
