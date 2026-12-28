import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";
import { ACTION_VERSION, sha256 } from "../src/api/client.js";
import { gitLabContext, publishNote } from "../src/ci/gitlab.js";
import { redact } from "../src/report/index.js";

const mr = {
  CI_SERVER_URL: "https://gitlab.com", CI_API_V4_URL: "https://gitlab.com/api/v4",
  CI_PROJECT_DIR: "/builds/Team/sub/repo", CI_PROJECT_PATH: "Team/sub/repo", CI_PROJECT_ID: "12",
  CI_JOB_ID: "34", CI_PIPELINE_SOURCE: "merge_request_event", CI_COMMIT_SHA: "a".repeat(40),
  CI_MERGE_REQUEST_IID: "56", CI_MERGE_REQUEST_PROJECT_ID: "12", CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "12",
  CI_MERGE_REQUEST_EVENT_TYPE: "detached", CI_MERGE_REQUEST_DIFF_BASE_SHA: "b".repeat(40),
};

test("GitLab projects and jobs preserve subgroup paths, port and mount point", () => {
  const ci = gitLabContext(mr, "diff");
  assert.deepEqual(ci.repository, { provider: "gitlab", host: "gitlab.com", id: "12", full_path: "Team/sub/repo" });
  assert.equal(ci.runID, "34");
  assert.equal(ci.base, mr.CI_MERGE_REQUEST_DIFF_BASE_SHA);
  assert.equal(ci.head, mr.CI_COMMIT_SHA);
  const server = "https://git.example:8443/gitlab";
  const env = { ...mr, CI_SERVER_URL: server, CI_API_V4_URL: server + "/api/v4" };
  const self = gitLabContext(env, "diff");
  assert.equal(self.repository.host, "git.example:8443");
  assert.equal(self.repository.full_path, "gitlab/Team/sub/repo");
  assert.equal(self.notesURL, server + "/api/v4/projects/12/merge_requests/56/notes");
  const full = gitLabContext({ ...env, CI_PIPELINE_SOURCE: "web" }, "full");
  assert.equal(full.base, null);
  assert.equal(full.notesURL, undefined);
});

test("GitLab rejects forks, mixed origins, invalid project paths and synthetic merges", () => {
  for (const change of [
    { CI_MERGE_REQUEST_PROJECT_ID: "13" }, { CI_MERGE_REQUEST_SOURCE_PROJECT_ID: "13" },
    { CI_MERGE_REQUEST_EVENT_TYPE: "merged_result" }, { CI_MERGE_REQUEST_EVENT_TYPE: "merge_train" },
    { CI_PIPELINE_SOURCE: "web" }, { CI_API_V4_URL: "https://evil.example/api/v4" },
    { CI_PROJECT_PATH: "org/../repo" }, { CI_PROJECT_PATH: "org//repo" }, { CI_MERGE_REQUEST_IID: "1/notes" },
    { CI_JOB_ID: "00" }, { CI_PROJECT_ID: "0" }, { CI_MERGE_REQUEST_DIFF_BASE_SHA: "" },
    ...["http://gitlab.com", "https://user@gitlab.com", "https://git.example/../nested", "https://github.com"].map(
      server => ({ CI_SERVER_URL: server, CI_API_V4_URL: server + "/api/v4" })),
  ]) assert.throws(() => gitLabContext({ ...mr, ...change }, "diff"));
});

test("GitLab posts one note, prevents quick actions and does not follow redirects", async t => {
  const url = gitLabContext(mr, "diff").notesURL!;
  const calls = t.mock.method(globalThis, "fetch", async (target: string, init: RequestInit) => {
    assert.equal(target, url);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("PRIVATE-TOKEN"), "private");
    assert.doesNotMatch(JSON.parse(String(init.body)).body, /^\s*\//m);
    return new Response("private detail", { status: 403 });
  });
  await assert.rejects(publishNote(url, "Review\n/close\n  /merge", "private"), /HTTP 403/);
  assert.equal(calls.mock.calls.length, 1);
  assert.equal(redact("glpat-" + "a".repeat(24)), "[REDACTED]");
});

test("GitLab template pins its runner, validates shell syntax and uploads only reports", () => {
  const docs = parseAllDocuments(readFileSync("templates/scan.yml", "utf8"));
  for (const doc of docs) assert.deepEqual(doc.errors, []);
  const inputs = docs[0].toJS().spec.inputs;
  const job = docs[1].toJS()["sekirei-$[[ inputs.scan-type ]]"];
  assert.equal(inputs.runner.default, `https://raw.githubusercontent.com/AI-Nest-corp/sekirei-action/${ACTION_VERSION}/dist/main.cjs`);
  assert.equal(job.variables.GIT_DEPTH, "0");
  assert.equal(job.artifacts.when, "always");
  assert.deepEqual(job.artifacts.paths, ["report.md", "report.json", "result.json"].map(file => "sekirei-reports-$CI_JOB_ID/" + file));
  const script = job.script[0];
  execFileSync("sh", ["-n"], { input: script });
  assert.ok(script.includes(`release='${ACTION_VERSION}'`));
  assert.ok(script.includes(`digest='${sha256(readFileSync("dist/main.cjs"))}'`));
  assert.ok(script.indexOf("sha256sum") < script.indexOf('node "$work/runner.cjs"'));
});
