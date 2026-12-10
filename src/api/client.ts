import { createHash } from "node:crypto";
import { z } from "zod";
import type { Agent, Repository, ScanType } from "../types.js";

const skillVersion = "0.3.0";
const clientVersion = "v0.1.0";
const maxBinaryBytes = 10 * 1024 * 1024;
export const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex");

export function apiEndpoint(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("api-url must be an HTTPS origin without credentials, path, query or fragment.");
  return new URL("/api/v1/executions", url);
}

const execution = z.object({
  execution_id: z.uuid(), scan_type: z.enum(["diff", "full"]),
  expires_at: z.iso.datetime({ offset: true }), state: z.enum(["reserved", "completed", "released"]),
  reason: z.enum(["succeeded", "failed", "expired"]).nullable(),
});
const acquisition = z.object({
  execution,
  artifact: z.object({
    skill_id: z.literal("security-scan"), version: z.literal(skillVersion), agent: z.enum(["codex", "claude"]),
    target: z.literal("linux-amd64"), format: z.literal("binary"), entrypoint: z.literal("sekirei-cli"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), size_bytes: z.number().int().min(1).max(maxBinaryBytes),
    download_url: z.url().nullable(), download_expires_at: z.iso.datetime({ offset: true }).nullable(),
  }),
});
type Artifact = z.infer<typeof acquisition>["artifact"];
type Dependencies = { fetch: typeof fetch; sleep: (ms: number) => Promise<void>; now: () => number };
const defaults = (): Dependencies => ({
  fetch: globalThis.fetch, sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now: Date.now,
});

async function readBoundedBytes(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error("Missing response body.");
  const reader = response.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("Response exceeds size limit.");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { await reader.cancel().catch(() => {}); }
}

export async function readBounded(response: Response, limit: number): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBytes(response, limit));
}

export async function fetchSkill(input: { url: string; key: string; scanType: ScanType; repository: Repository;
  headCommit: string; baseCommit: string | null; agent: Agent; idempotencyKey: string }, deps = defaults()) {
  const body = JSON.stringify({
    scan_type: input.scanType, repository: input.repository, head_commit: input.headCommit,
    ...(input.scanType === "diff" ? { base_commit: input.baseCommit } : {}),
    skill: { id: "security-scan", version: skillVersion, agent: input.agent, os: "linux", arch: "amd64" },
    client: { name: "sekirei-action", version: clientVersion },
  });
  const result = await postJSON(apiEndpoint(input.url), input.key, body, acquisition, deps, input.idempotencyKey);
  const { execution: reserved, artifact } = result;
  if (reserved.scan_type !== input.scanType || artifact.agent !== input.agent ||
    reserved.state !== "reserved" || reserved.reason !== null || Date.parse(reserved.expires_at) <= deps.now() ||
    !artifact.download_url || !artifact.download_expires_at || Date.parse(artifact.download_expires_at) <= deps.now())
    throw new Error("API did not return a matching active execution reservation.");
  return result;
}

export async function downloadSkill(artifact: Artifact, request = globalThis.fetch): Promise<Buffer> {
  try {
    if (!artifact.download_url) throw new Error();
    const url = new URL(artifact.download_url);
    if (url.origin !== "https://storage.googleapis.com" || url.username || url.password || url.hash || !url.search)
      throw new Error();
    const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error();
    }
    const bytes = await readBoundedBytes(response, artifact.size_bytes);
    if (bytes.length !== artifact.size_bytes || sha256(bytes) !== artifact.sha256) throw new Error();
    return bytes;
  } catch {
    // Avoid logging the bearer download URL or untrusted server output.
    throw new Error("Skill binary download or SHA-256 verification failed.");
  }
}

export async function completeExecution(input: { url: string; key: string; id: string; result: "succeeded" | "failed" },
  deps = defaults()) {
  const id = z.uuid().parse(input.id);
  const url = apiEndpoint(input.url);
  url.pathname += `/${id}/completion`;
  const terminal = await postJSON(url, input.key, JSON.stringify({ result: input.result }), execution, deps);
  if (terminal.execution_id !== id || terminal.reason !== input.result ||
    terminal.state !== (input.result === "succeeded" ? "completed" : "released"))
    throw new Error("API did not confirm the execution outcome.");
}

async function postJSON<T>(endpoint: URL, key: string, body: string, schema: z.ZodType<T>, deps: Dependencies,
  idempotencyKey?: string): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let retryAfter = 1000 * 2 ** attempt;
    try {
      const response = await deps.fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) }, body,
      });
      if (response.ok) {
        const content = await readBounded(response, 64 * 1024);
        try { return schema.parse(JSON.parse(content)); }
        catch { throw new FatalError("Invalid execution API response."); }
      }
      await response.body?.cancel();
      if (response.status !== 429 && ![500, 502, 503, 504].includes(response.status))
        throw new FatalError(`Execution API failed (HTTP ${response.status}).`);
      const header = response.headers.get("retry-after");
      if (header) {
        const wait = /^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - deps.now();
        if (Number.isFinite(wait)) retryAfter = Math.max(0, wait);
      }
      if (retryAfter > 30_000) throw new FatalError("Server requested a retry beyond the retry budget.");
    } catch (error) { if (error instanceof FatalError) throw error; }
    if (attempt < 3) await deps.sleep(retryAfter);
  }
  throw new Error("Execution API did not complete after four attempts. Check the usage history before rerunning.");
}
class FatalError extends Error {}
