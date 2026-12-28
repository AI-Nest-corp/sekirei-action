import assert from "node:assert/strict";
import { test } from "node:test";
import { acquireExecution, apiEndpoint, completeExecution, downloadArtifact, newerActionRelease, recordExecutionFindings, recordExecutionMetrics, sha256 } from "../src/api/client.js";

const key = "private-test-key";
const input = { url: "https://api.example.com", key, idempotencyKey: "b69dfae1-abcd-4abc-8abc-abcd12345678",
  scanType: "diff" as const, agent: "codex" as const, head: "a".repeat(40), base: "b".repeat(40),
  repository: { provider: "github" as const, host: "github.com", id: "123", full_path: "owner/repo" },
  source: { kind: "ci" as const, provider: "github" as const, host: "github.com", project_path: "ci/workflows", run_id: "456" } };
const binary = Buffer.from("test binary");
const payload = () => ({ execution: {
  execution_id: "b69dfae1-abcd-4abc-8abc-abcd12345678",
  credit_period_id: "c69dfae1-abcd-4abc-8abc-abcd12345678",
  scan_type: "diff", credits: 1, reserved_at: "2030-01-01T00:00:00Z",
  expires_at: "2030-01-01T02:00:00Z", state: "reserved", reason: null,
}, artifact: {
  skill_id: "security-scan", version: "0.7.1", agent: "codex", target: "linux-amd64", format: "binary",
  size_bytes: binary.length, sha256: sha256(binary), entrypoint: "sekirei-cli",
  download_url: "https://storage.googleapis.com/private?signature=secret", download_expires_at: "2030-01-01T00:10:00Z",
} });
const deps = (fetcher: typeof fetch) => ({ fetch: fetcher, sleep: async (_ms: number) => {}, now: () => Date.parse("2030-01-01T00:01:00Z") });
test("retries a lost acquisition response with one request and idempotency key", async () => {
  const requests: RequestInit[] = [];
  const fake = (async (_url: unknown, init: RequestInit) => {
    requests.push(init);
    if (requests.length === 1) throw new Error("response lost after commit");
    return Response.json(payload());
  }) as typeof fetch;
  const result = await acquireExecution(input, deps(fake));
  assert.equal(result.execution.execution_id, payload().execution.execution_id);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(new Headers(requests[0].headers).get("Idempotency-Key"), input.idempotencyKey);
  assert.equal(new Headers(requests[1].headers).get("Idempotency-Key"), input.idempotencyKey);
  const body = JSON.parse(String(requests[0].body));
  assert.deepEqual(body.skill, { id: "security-scan", version: "0.7.1", agent: "codex", os: "linux", arch: "amd64" });
  assert.deepEqual(body.client, { name: "sekirei-action", version: "v1.4.0" });
  assert.deepEqual(body.source, input.source);
  assert.equal(body.head_commit, input.head);
  assert.equal(body.base_commit, input.base);
  assert.equal(requests[0].redirect, "error");
  assert.ok(!String(requests[0].body).includes(key));
});
test("full scans retain their CLI version and a diff cannot accept that artifact", async () => {
  const full = { ...input, scanType: "full" as const, base: null };
  const response = payload();
  response.execution.scan_type = "full";
  response.execution.credits = 3;
  response.artifact.version = "0.5.0";
  const fetchFull = (async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.skill.version, "0.5.0");
    assert.equal(body.base_commit, undefined);
    return Response.json(response);
  }) as typeof fetch;
  assert.equal((await acquireExecution(full, deps(fetchFull))).artifact.version, "0.5.0");

  response.execution.scan_type = "diff";
  response.execution.credits = 1;
  await assert.rejects(acquireExecution(input, deps(async () => Response.json(response))), /not usable/);
});
test("retries a truncated acquisition body with the same idempotency key", async () => {
  const keys: string[] = [];
  const fake = (async (_url: unknown, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("Idempotency-Key") ?? "");
    if (keys.length === 1) return new Response(new ReadableStream({ start(controller) { controller.error(new Error("lost body")); } }));
    return Response.json(payload());
  }) as typeof fetch;
  const result = await acquireExecution(input, deps(fake));
  assert.equal(result.execution.execution_id, payload().execution.execution_id);
  assert.deepEqual(keys, [input.idempotencyKey, input.idempotencyKey]);
});
for (const status of [400, 401, 409]) test("HTTP " + status + " is never retried", async () => {
  let calls = 0;
  await assert.rejects(acquireExecution(input, deps((async () => {
    calls++; return new Response("secret server detail", { status });
  }) as typeof fetch)), new RegExp("HTTP " + status));
  assert.equal(calls, 1);
});
test("completion retries and sends only the result", async () => {
  const requests: RequestInit[] = [];
  const urls: string[] = [];
  const fake = (async (url: URL, init: RequestInit) => {
    urls.push(String(url)); requests.push(init);
    return requests.length === 1 ? new Response(null, { status: 503 }) : Response.json({});
  }) as typeof fetch;
  await completeExecution({ url: input.url, key, executionId: payload().execution.execution_id, result: "failed" }, deps(fake));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, '{"result":"failed"}');
  assert.equal(requests[0].body, requests[1].body);
  assert.match(urls[0], /\/api\/v1\/executions\/[^/]+\/completion$/);
});
test("metrics retries use the same execution ID and omit unavailable values", async () => {
  const requests: RequestInit[] = [];
  const executionId = payload().execution.execution_id;
  const fake = (async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, `/api/v1/executions/${executionId}/metrics`);
    requests.push(init);
    return requests.length === 1 ? new Response(null, { status: 503 }) : Response.json({});
  }) as typeof fetch;
  await recordExecutionMetrics({ url: input.url, key, executionId, metrics: { duration_ms: 123, output_tokens: 0 } }, deps(fake));
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.method, "PUT");
    assert.deepEqual(JSON.parse(String(request.body)), { duration_ms: 123, output_tokens: 0 });
    assert.equal(request.redirect, "error");
  }
});
test("downloads only exact binary bytes without redirects", async () => {
  const result = await acquireExecution(input, deps((async () => Response.json(payload())) as typeof fetch));
  const requests: RequestInit[] = [];
  const fake = (async (_url: unknown, init: RequestInit) => { requests.push(init); return new Response(binary); }) as typeof fetch;
  assert.deepEqual(await downloadArtifact(result, deps(fake)), binary);
  assert.equal(requests[0].redirect, "error");
  await assert.rejects(downloadArtifact(result, deps((async () => new Response("corrupt")) as typeof fetch)), /verification/);
});
test("R2 downloads bind the HTTPS host, bucket and release to the acquired binary", async () => {
  const result = await acquireExecution(input, deps(async () => Response.json(payload())));
  const host = "a".repeat(32) + ".r2.cloudflarestorage.com";
  const path = `skills/security-scan/releases/0.7.1/codex/linux-amd64/${sha256(binary)}.bin`;
  const url = `https://${host}/sekirei-skills-dev/${path}?X-Amz-Signature=private`;
  let calls = 0;
  const download = (value: string) => downloadArtifact({ ...result, artifact: { ...result.artifact, download_url: value } },
    deps(async (request, init) => {
      calls++;
      assert.equal(String(request), value);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.method, "GET");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      return new Response(binary);
    }));
  assert.deepEqual(await download(url), binary);
  assert.deepEqual(await download(url.replace("sekirei-skills-dev", "sekirei-skills")), binary);
  for (const unsafe of [
    url.replace("https:", "http:"), url.replace(host, host + ".example.com"), url.replace(host, host + ":8443"),
    url.replace(host, "user@" + host), url.replace(host, "other.r2.cloudflarestorage.com"), url + "#fragment",
    url.replace("sekirei-skills-dev", "other"), url.replace("codex", "claude"), url.replace("0.7.1", "0.7.0"),
    url.replace(sha256(binary), "b".repeat(64)), url.split("?")[0], url.replace("X-Amz-Signature", "other"),
  ]) await assert.rejects(download(unsafe), /Invalid artifact URL/);
  assert.equal(calls, 2);
});
test("uses the production API for empty CI inputs and respects explicit origins", () => {
  for (const value of ["", "  "])
    assert.equal(apiEndpoint(value).href, "https://api.sekirei.ai/api/v1/executions");
  assert.equal(apiEndpoint("https://api.example.com").href, "https://api.example.com/api/v1/executions");
});
test("rejects terminal acquisition and unsafe API origins", async () => {
  await assert.rejects(acquireExecution(input, deps((async () => Response.json({ ...payload(), execution: { ...payload().execution, state: "released" } })) as typeof fetch)), /not usable/);
  for (const url of ["http://api.example.com", "https://key@api.example.com", "https://api.example.com/?x=1", "https://api.example.com/path"])
    assert.throws(() => apiEndpoint(url));
});
test("update advice uses only newer published stable releases and fails open", async () => {
  const release = (tag_name: string) => (async () => Response.json({ tag_name })) as typeof fetch;
  assert.equal(await newerActionRelease(release("v1.5.0")), "v1.5.0");
  assert.equal(await newerActionRelease(release("v1.4.0")), null);
  assert.equal(await newerActionRelease(release("v1.0.1")), null);
  assert.equal(await newerActionRelease(release("v1.4.0-rc1")), null);
  assert.equal(await newerActionRelease((async () => { throw new Error("offline"); }) as typeof fetch), null);
});

test("findings retry the same UUIDs and send only the storage contract", async () => {
  const bodies: unknown[] = [];
  const findings = [{ id: "5ff45f4d-9dda-4b15-a3b5-47f502ebdea2", cwe_ids: [209, 20], cvss_score: -1 }];
  const executionId = payload().execution.execution_id;
  const fake = (async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, `/api/v1/executions/${executionId}/findings`);
    assert.equal(init.method, "PUT");
    bodies.push(JSON.parse(init.body as string));
    return bodies.length === 1 ? new Response(null, { status: 503 }) : new Response(null, { status: 204 });
  }) as typeof fetch;
  const findingsWithExtra = findings.map((finding) => ({ ...finding, repository: "owner/repo", description: "kept in GitHub" }));
  await recordExecutionFindings({ url: input.url, key, executionId, findings: findingsWithExtra }, deps(fake));
  assert.deepEqual(bodies, [{ findings }, { findings }]);
});

test("credit exhaustion explains how to retry without echoing the API message", async () => {
  let calls = 0;
  await assert.rejects(acquireExecution(input, deps(async () => {
    calls++;
    return Response.json({ code: "insufficient_credits", message: "private server detail" }, { status: 409 });
  })), (error: Error) => {
    assert.match(error.message, /Sekirei のクレジットが不足/);
    assert.match(error.message, /利用状況.*再実行/);
    assert.doesNotMatch(error.message, /private server detail/);
    return true;
  });
  assert.equal(calls, 1);
});

test("unknown conflicts and unreadable error bodies remain generic and are not retried", async () => {
  for (const response of [
    Response.json({ code: "idempotency_conflict", message: "insufficient_credits" }, { status: 409 }),
    Response.json({ code: "credit_period_unavailable" }, { status: 409 }),
    Response.json({ code: "invoice_payment_overdue" }, { status: 409 }),
    Response.json({ code: "insufficient_credits", message: "x".repeat(4096) }, { status: 409 }),
    new Response("not json", { status: 409 }),
    new Response(null, { status: 409 }),
    new Response(new ReadableStream({ start(controller) { controller.error(new Error("private detail")); } }), { status: 409 }),
    Response.json({ code: "insufficient_credits" }, { status: 401 }),
  ]) {
    let calls = 0;
    await assert.rejects(acquireExecution(input, deps(async () => { calls++; return response; })),
      { message: `Execution API failed (HTTP ${response.status}).` });
    assert.equal(calls, 1);
  }
});

test("completion conflicts never report insufficient credits", async () => {
  await assert.rejects(completeExecution({ url: input.url, key, executionId: payload().execution.execution_id, result: "failed" },
    deps(async () => Response.json({ code: "insufficient_credits" }, { status: 409 }))),
    { message: "Execution API failed (HTTP 409)." });
});
