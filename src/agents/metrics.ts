import type { Agent } from "../types.js";

export interface ScanMetrics {
  duration_ms: number;
  models?: string[];
  input_tokens?: number;
  output_tokens?: number;
  estimated_cost_usd?: number;
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const modelID = /^[A-Za-z0-9._:/@-]{1,200}$/;

function parseObject(raw: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(raw)); }
  catch { return undefined; }
}

export function metricsFromOutput(agent: Agent, output: string, duration: number): ScanMetrics {
  const metrics: ScanMetrics = { duration_ms: duration };
  if (agent === "claude") {
    const result = parseObject(output);
    if (result?.type !== "result") return metrics;
    const usage = object(result.usage);
    const input = count(usage?.input_tokens);
    if (input !== undefined) {
      const cacheRead = count(usage?.cache_read_input_tokens);
      const cacheWrite = count(usage?.cache_creation_input_tokens);
      metrics.input_tokens = count(input + (cacheRead ?? 0) + (cacheWrite ?? 0));
    }
    metrics.output_tokens = count(usage?.output_tokens);
    const models = Object.keys(object(result.modelUsage) ?? {}).filter((id) => modelID.test(id)).sort();
    if (models.length && models.length <= 32) metrics.models = models;
    const cost = result.total_cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) metrics.estimated_cost_usd = cost;
    return metrics;
  }

  for (const line of output.split("\n")) {
    const event = parseObject(line);
    if (event?.type !== "turn.completed") continue;
    const usage = object(event.usage);
    if (!usage) continue;
    metrics.input_tokens = count(usage.input_tokens);
    metrics.output_tokens = count(usage.output_tokens);
  }
  return metrics;
}

export function mergeScanMetrics(previous: ScanMetrics | undefined, current: ScanMetrics): ScanMetrics {
  if (!previous) return current;
  const models = [...new Set([...(previous.models ?? []), ...(current.models ?? [])])].sort();
  const sum = (a: number | undefined, b: number | undefined) => a === undefined || b === undefined ? undefined : a + b;
  return {
    duration_ms: previous.duration_ms + current.duration_ms,
    models: models.length && models.length <= 32 ? models : undefined,
    input_tokens: count(sum(previous.input_tokens, current.input_tokens)),
    output_tokens: count(sum(previous.output_tokens, current.output_tokens)),
    estimated_cost_usd: sum(previous.estimated_cost_usd, current.estimated_cost_usd),
  };
}
