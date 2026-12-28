import { createHash } from "node:crypto";
import { z } from "zod";
import type { Agent, Repository, ScanType } from "../types.js";
import type { ScanMetrics } from "../agents/metrics.js";

const skillVersions = { full: "0.5.0", diff: "0.7.1" } as const;
export const ACTION_VERSION = "v1.4.0";
export const sha256 = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");
const executionsPath = "/api/v1/executions";
export function apiEndpoint(raw: string): URL {
  const url = new URL(raw.trim() || "https://api.sekirei.ai");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("api-url must be an HTTPS origin without credentials, path, query or fragment.");
  return new URL(executionsPath, url);
}
const execution = z.strictObject({
  execution_id: z.uuid(), credit_period_id: z.uuid(), scan_type: z.enum(["diff", "full"]),
  credits: z.number().int().positive(), reserved_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }), state: z.enum(["reserved", "completed", "released"]),
  reason: z.enum(["succeeded", "failed", "expired"]).nullable(),
});
const artifact = z.strictObject({
  skill_id: z.literal("security-scan"), version: z.enum([skillVersions.full, skillVersions.diff]), agent: z.enum(["codex", "claude"]),
  target: z.literal("linux-amd64"), format: z.literal("binary"),
  size_bytes: z.number().int().min(1).max(10 * 1024 * 1024), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  entrypoint: z.literal("sekirei-cli"), download_url: z.url().nullable(),
  download_expires_at: z.iso.datetime({ offset: true }).nullable(),
});
const acquisition = z.strictObject({ execution, artifact });
export type Acquisition = z.infer<typeof acquisition>;

export async function readBounded(response: Response, limit: number): Promise<Buffer> {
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
class FatalError extends Error {}

export class InsufficientCreditsError extends FatalError {
  constructor() {
    super("Sekirei のクレジットが不足しているため、スキャンを開始できませんでした。「利用状況」で残高を確認し、必要なクレジットが利用可能になってから再実行してください。");
  }
}

async function hasInsufficientCredits(response: Response): Promise<boolean> {
  try {
    const body = await readBounded(response, 4096);
    return JSON.parse(body.toString("utf8"))?.code === "insufficient_credits";
  } catch {
    // Unreadable or oversized errors must still fail without retrying or logging the body.
    return false;
  }
}

export interface ClientDependencies { fetch: typeof fetch; sleep: (ms: number) => Promise<void>; now: () => number }
const defaults: ClientDependencies = { fetch: globalThis.fetch, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: Date.now };

async function sendWithRetry(method: "POST" | "PUT", url: URL, key: string, body: string, idempotencyKey: string | null, deps: ClientDependencies): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    let wait = 1000 * 2 ** attempt;
    try {
      const response = await deps.fetch(url, {
        method, redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) }, body,
      });
      if (response.ok) return response;
      if (response.status === 409 && url.pathname === executionsPath) {
        if (await hasInsufficientCredits(response)) throw new InsufficientCreditsError();
      } else {
        await response.body?.cancel();
      }
      if (response.status !== 429 && ![500, 502, 503, 504].includes(response.status))
        throw new FatalError("Execution API failed (HTTP " + response.status + ").");
      const header = response.headers.get("retry-after");
      if (header) {
        const duration = /^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - deps.now();
        if (Number.isFinite(duration)) wait = Math.max(0, duration);
      }
      if (wait > 30_000) throw new FatalError("Server requested a retry beyond the retry budget.");
    } catch (error) { if (error instanceof FatalError) throw error; }
    if (attempt < 3) await deps.sleep(wait);
  }
  throw new Error("Execution API did not complete after four attempts. Check usage history before rerunning.");
}

type CIRun = { kind: "ci"; provider: Repository["provider"]; host: string; project_path: string; run_id: string };

export async function acquireExecution(input: { url: string; key: string; idempotencyKey: string; scanType: ScanType;
  repository: Repository; source: CIRun; head: string; base: string | null; agent: Agent }, deps = defaults): Promise<Acquisition> {
  const skillVersion = skillVersions[input.scanType];
  const body = JSON.stringify({
    scan_type: input.scanType, repository: input.repository, source: input.source, head_commit: input.head,
    ...(input.base ? { base_commit: input.base } : {}),
    skill: { id: "security-scan", version: skillVersion, agent: input.agent, os: "linux", arch: "amd64" },
    client: { name: "sekirei-action", version: ACTION_VERSION },
  });
  let content: Buffer | undefined;
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await sendWithRetry("POST", apiEndpoint(input.url), input.key, body, input.idempotencyKey, deps);
    try {
      content = await readBounded(response, 64 * 1024);
      break;
    } catch (error) {
      if (error instanceof Error && error.message === "Response exceeds size limit.") throw new FatalError("Execution response exceeds size limit.");
      if (attempt === 3) throw new Error("Execution response body did not complete after four attempts.");
      await deps.sleep(1000 * 2 ** attempt);
    }
  }
  let result: Acquisition;
  try { result = acquisition.parse(JSON.parse(content!.toString("utf8"))); }
  catch { throw new FatalError("Invalid execution response."); }
  if (result.execution.scan_type !== input.scanType || result.execution.credits !== (input.scanType === "diff" ? 1 : 3) ||
      result.artifact.version !== skillVersion || result.artifact.agent !== input.agent || result.execution.state !== "reserved" || result.execution.reason !== null ||
      !result.artifact.download_url || !result.artifact.download_expires_at || Date.parse(result.execution.expires_at) <= deps.now() ||
      Date.parse(result.artifact.download_expires_at) <= deps.now()) throw new FatalError("Execution response is not usable.");
  return result;
}
export async function downloadArtifact(result: Acquisition, deps = defaults): Promise<Buffer> {
  const raw = result.artifact.download_url;
  if (!raw) throw new FatalError("Artifact URL is unavailable.");
  const url = new URL(raw);
  const { version, agent, target, sha256: digest } = result.artifact;
  const release = `skills/security-scan/releases/${version}/${agent}/${target}/${digest}.bin`;
  const r2 = /^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(url.host) &&
    (url.pathname === `/sekirei-skills-dev/${release}` || url.pathname === `/sekirei-skills/${release}`) &&
    !!url.searchParams.get("X-Amz-Signature");
  if (url.protocol !== "https:" || (url.host !== "storage.googleapis.com" && !r2) ||
      url.username || url.password || url.hash || !url.search)
    throw new FatalError("Invalid artifact URL.");
  let response: Response;
  try { response = await deps.fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new Error("Artifact download failed."); }
  if (!response.ok) { await response.body?.cancel(); throw new Error("Artifact download failed (HTTP " + response.status + ")."); }
  const bytes = await readBounded(response, result.artifact.size_bytes);
  if (bytes.length !== result.artifact.size_bytes || sha256(bytes) !== result.artifact.sha256)
    throw new FatalError("Artifact size or SHA-256 verification failed.");
  return bytes;
}
export async function completeExecution(input: { url: string; key: string; executionId: string; result: "succeeded" | "failed" }, deps = defaults): Promise<void> {
  const endpoint = new URL("/api/v1/executions/" + input.executionId + "/completion", apiEndpoint(input.url));
  const response = await sendWithRetry("POST", endpoint, input.key, JSON.stringify({ result: input.result }), null, deps);
  await response.body?.cancel();
}

export async function recordExecutionMetrics(input: { url: string; key: string; executionId: string; metrics: ScanMetrics },
  deps = defaults): Promise<void> {
  const id = z.uuid().parse(input.executionId);
  const endpoint = new URL("/api/v1/executions/" + id + "/metrics", apiEndpoint(input.url));
  const response = await sendWithRetry("PUT", endpoint, input.key, JSON.stringify(input.metrics), null, deps);
  await response.body?.cancel();
}

export interface ExecutionFinding {
  id: string;
  cwe_ids: number[];
  cvss_score: number;
}

export async function recordExecutionFindings(input: { url: string; key: string; executionId: string; findings: ExecutionFinding[] },
  deps = defaults): Promise<void> {
  const id = z.uuid().parse(input.executionId);
  const endpoint = new URL("/api/v1/executions/" + id + "/findings", apiEndpoint(input.url));
  const findings = input.findings.map(({ id, cwe_ids, cvss_score }) => ({ id, cwe_ids, cvss_score }));
  const response = await sendWithRetry("PUT", endpoint, input.key, JSON.stringify({ findings }), null, deps);
  await response.body?.cancel();
}

// GitHub's published stable release is advisory only. The pinned skill above
// never changes in response to this check.
export async function newerActionRelease(fetcher: typeof fetch = globalThis.fetch): Promise<string | null> {
  try {
    const response = await fetcher("https://api.github.com/repos/AI-Nest-corp/sekirei-action/releases/latest", {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "sekirei-action" },
      redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const data = JSON.parse((await readBounded(response, 4096)).toString("utf8"));
    const tag = data?.tag_name;
    if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag)) return null;
    const current = ACTION_VERSION.slice(1).split(".").map(Number);
    const latest = tag.slice(1).split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if (latest[i] > current[i]) return tag;
      if (latest[i] < current[i]) return null;
    }
    return null;
  } catch { return null; }
}
