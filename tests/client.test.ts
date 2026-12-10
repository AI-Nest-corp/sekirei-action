import assert from "node:assert/strict";
import { test } from "node:test";
import { apiEndpoint, completeExecution, downloadSkill, fetchSkill, sha256 } from "../src/api/client.js";

const input = { url: "https://api.example.com", key: "private-test-key", scanType: "diff" as const,
  repository: { provider: "github" as const, host: "github.com", id: "123", full_path: "owner/repo" },
  headCommit: "a".repeat(40), baseCommit: "b".repeat(40), agent: "codex" as const,
  idempotencyKey: "e04ccfa0-0149-4a99-9a24-b21d1de06b6a" };
const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0xfa, 0xff]);
const now = () => Date.parse("2026-12-10T00:00:00Z");
const expires = "2026-12-10T00:05:00Z";
const payload = () => ({
  execution: { execution_id: "b69dfae1-abcd-4abc-8abc-abcd12345678", scan_type: "diff", expires_at: expires, state: "reserved", reason: null },
  artifact: { skill_id: "security-scan" as const, version: "0.3.0" as const, agent: "codex" as const,
    target: "linux-amd64" as const, format: "binary" as const, entrypoint: "sekirei-cli" as const,
    size_bytes: bytes.length, sha256: sha256(bytes),
    download_url: "https://storage.googleapis.com/private/skill.bin?signature=private", download_expires_at: expires },
});
const sleep = async () => {};

test("retries a lost reservation response with identical body and idempotency key", async () => {
  const requests: RequestInit[] = [];
  const fake = (async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, "/api/v1/executions");
    requests.push(init);
    if (requests.length === 1) throw new Error("response lost after commit");
    return Response.json(payload());
  }) as typeof fetch;
  const result = await fetchSkill(input, { fetch: fake, sleep, now });
  assert.equal(result.execution.execution_id, payload().execution.execution_id);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body, requests[1].body);
  assert.equal(new Headers(requests[0].headers).get("Idempotency-Key"), input.idempotencyKey);
  assert.equal(new Headers(requests[1].headers).get("Idempotency-Key"), input.idempotencyKey);
  assert.equal(requests[0].redirect, "error");
  const body = JSON.parse(String(requests[0].body));
  assert.deepEqual(body.skill, { id: "security-scan", version: "0.3.0", agent: "codex", os: "linux", arch: "amd64" });
  assert.equal(body.head_commit, input.headCommit);
  assert.equal(body.base_commit, input.baseCommit);
  assert.ok(!String(requests[0].body).includes(input.key));
});

for (const status of [400, 401, 409]) test(`HTTP ${status} is never retried`, async () => {
  let calls = 0;
  await assert.rejects(fetchSkill(input, { fetch: (async () => { calls++; return new Response("secret server detail", { status }); }) as typeof fetch, sleep, now }), new RegExp(`HTTP ${status}`));
  assert.equal(calls, 1);
});

test("honors Retry-After and bounds attempts", async () => {
  const waits: number[] = [];
  let calls = 0;
  await assert.rejects(fetchSkill(input, { fetch: (async () => {
    calls++; return new Response(null, { status: 429, headers: { "Retry-After": "2" } });
  }) as typeof fetch, sleep: async (n) => { waits.push(n); }, now }), /four attempts/);
  assert.equal(calls, 4); assert.deepEqual(waits, [2000, 2000, 2000]);
});

test("downloads verified bytes and sends no API-key header to GCS", async () => {
  const fake = (async (url: URL, init: RequestInit) => {
    assert.equal(url.hostname, "storage.googleapis.com");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).has("Authorization"), false);
    return new Response(bytes);
  }) as typeof fetch;
  assert.deepEqual(await downloadSkill(payload().artifact, fake), bytes);
});

test("rejects corrupt or oversized downloads and unexpected hosts", async () => {
  const artifact = payload().artifact;
  for (const content of [Buffer.alloc(bytes.length), Buffer.alloc(bytes.length + 1)]) {
    await assert.rejects(downloadSkill(artifact, (async () => new Response(content)) as typeof fetch), /verification/);
  }
  let called = false;
  await assert.rejects(downloadSkill({ ...artifact, download_url: "https://unrelated.example/skill?signature=private" },
    (async () => { called = true; return new Response(bytes); }) as typeof fetch), /verification/);
  assert.equal(called, false);
});

test("sends the same completion on retry and confirms the outcome", async () => {
  const { execution } = payload();
  const requests: RequestInit[] = [];
  const fake = (async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, `/api/v1/executions/${execution.execution_id}/completion`);
    requests.push(init);
    return requests.length === 1 ? new Response(null, { status: 503 }) :
      Response.json({ ...execution, state: "released", reason: "failed" });
  }) as typeof fetch;
  await completeExecution({ url: input.url, key: input.key, id: execution.execution_id, result: "failed" }, { fetch: fake, sleep, now });
  assert.deepEqual(requests.map(({ body }) => JSON.parse(String(body))), [{ result: "failed" }, { result: "failed" }]);
});

test("rejects credentials, non-HTTPS and redirect-like API origins", () => {
  for (const url of ["http://api.example.com", "https://key@api.example.com", "https://api.example.com/?x=1", "https://api.example.com/path"])
    assert.throws(() => apiEndpoint(url));
});
