import assert from "node:assert/strict";
import { test } from "node:test";
import { capture } from "../src/agents/cli.js";
import { metricsFromOutput } from "../src/agents/metrics.js";

test("Claude metrics use actual models, total input and estimated USD", () => {
  const output = JSON.stringify({
    type: "result",
    usage: { input_tokens: 12, cache_read_input_tokens: 20, cache_creation_input_tokens: 8, output_tokens: 9 },
    modelUsage: { "model-b": {}, "model-a": {} },
    total_cost_usd: 0.000125,
    structured_output: { example: "private result" },
  });
  assert.deepEqual(metricsFromOutput("claude", output, 750), {
    duration_ms: 750, input_tokens: 40, output_tokens: 9,
    models: ["model-a", "model-b"], estimated_cost_usd: 0.000125,
  });
});

test("Codex metrics use completion totals without duplicating cached input", () => {
  const output = 'not JSON\n{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":90,"output_tokens":0}}';
  assert.deepEqual(metricsFromOutput("codex", output, 1420), {
    duration_ms: 1420, input_tokens: 100, output_tokens: 0,
  });
  assert.deepEqual(metricsFromOutput("codex", "", 123), { duration_ms: 123 });
});

test("failed and timed-out processes still report a measured duration", async () => {
  for (const [script, timeout] of [["process.exit(4)", 5_000], ["setTimeout(()=>{},30_000)", 50]] as const) {
    const durations: number[] = [];
    await assert.rejects(capture(process.execPath, ["-e", script], {
      cwd: process.cwd(), env: {}, timeout,
      onComplete: (_output, duration) => durations.push(duration),
    }));
    assert.equal(durations.length, 1);
    assert.ok(durations[0] >= 0);
  }
});
