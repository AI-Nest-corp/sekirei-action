import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { capture } from "../agents/cli.js";
import type { State } from "../types.js";

const location = z.strictObject({ file: z.string().min(1), start_line: z.number().int().min(1), end_line: z.number().int().min(1) });
const finding = z.strictObject({
  name: z.string().min(1).max(200), description: z.string().min(1).max(6000),
  cwe_ids: z.array(z.number().int().min(1).max(2_147_483_647)).min(1), locations: z.array(location).min(1),
});
const metric = z.string();
const assessment = z.union([
  z.strictObject({ status: z.enum(["metrics_selected"]), metrics: z.strictObject({
    AV: metric, AC: metric, AT: metric, PR: metric, UI: metric, VC: metric, VI: metric, VA: metric, SC: metric, SI: metric, SA: metric,
  }) }),
  z.strictObject({
    status: z.enum(["unassessed"]),
    error_code: z.enum(["INSUFFICIENT_EVIDENCE"]).nullable(),
    error_detail: z.string().min(1).max(6000).nullable(),
  }),
]);
export const modelOutput = z.strictObject({
  vulnerabilities: z.array(finding.extend({ cvss_assessment: assessment })).max(50),
});
export const modelSchema = z.toJSONSchema(modelOutput, { target: "draft-7" });
export const skillMetadata = z.strictObject({ cvss_version: z.string().min(1) });
const resultSchema = z.strictObject({
  cvss_version: z.string().min(1),
  vulnerabilities: z.array(finding.extend({ cvss_score: z.number().min(-1).max(10), cvss_vector: z.string().optional() })),
});
const diagnosticCode = z.enum(["ACCESS_DENIED", "SOURCE_UNAVAILABLE", "MODEL_REQUEST_FAILED", "MODEL_INVALID_OUTPUT", "CVSS_CALCULATION_FAILED"]);
export const diagnosticsSchema = z.strictObject({
  scan_status: z.enum(["completed", "partial", "failed"]),
  scan_errors: z.array(z.strictObject({ code: diagnosticCode, detail: z.string().min(1) })),
});
export type Result = z.infer<typeof resultSchema>;
export type Diagnostics = z.infer<typeof diagnosticsSchema>;

export function normalizeModelOutput(raw: unknown, instructionText: string[]) {
  const parsed = modelOutput.safeParse(raw);
  if (!parsed.success) throw new Error("AI output does not match the scan format.");
  const serialized = JSON.stringify(parsed.data);
  for (const source of instructionText) {
    const leaks = [source.trim(), ...source.split("\n").filter((line) => line.startsWith("- "))];
    if (leaks.some((text) => text.length >= 40 && serialized.includes(JSON.stringify(text).slice(1, -1)))) {
      throw new Error("AI output contains skill instructions.");
    }
  }
  return parsed.data.vulnerabilities.map((item) => {
    const { cvss_assessment } = item;
    if (cvss_assessment.status === "metrics_selected") return item;
    return {
      ...item,
      cvss_assessment: {
        status: cvss_assessment.status,
        ...(cvss_assessment.error_code ? { error_code: cvss_assessment.error_code } : {}),
        ...(cvss_assessment.error_detail ? { error_detail: cvss_assessment.error_detail } : {}),
      },
    };
  });
}

export function validateModelOutput(raw: unknown, state: State, instructionText: string[]) {
  const findings = normalizeModelOutput(raw, instructionText);
  const sources = new Map(state.scope.files.map((file) => [file.path, file.lines]));
  for (const item of findings) {
    for (const loc of item.locations) {
      const lines = sources.get(loc.file);
      if (lines === undefined || loc.start_line > loc.end_line || loc.end_line > lines) {
        throw new Error("AI finding references a location outside the supplied source.");
      }
    }
  }
  return findings;
}

export function coverageDiagnostics(state: State): Diagnostics {
  const targets = new Set(state.scope.targets);
  const scan_errors = state.scope.omitted
    .filter(({ path, reason }) => targets.has(path) && !reason.startsWith("excluded-"))
    .map(({ path, reason }) => ({ code: "SOURCE_UNAVAILABLE" as const, detail: `${path}: ${reason}` }));
  return { scan_status: scan_errors.length ? "partial" : "completed", scan_errors };
}

export function failure(code: z.infer<typeof diagnosticCode>, detail: string): Diagnostics {
  return { scan_status: "failed", scan_errors: [{ code, detail }] };
}

const cliOptions = (cwd: string) => ({ cwd, env: { LANG: "C.UTF-8" }, timeout: 30_000 });

export async function generateResult(dir: string, state: State, vulnerabilities: ReturnType<typeof validateModelOutput>) {
  const diagnostics = coverageDiagnostics(state);
  return generateResultFromIR(dir, { cvss_version: state.cvssVersion, ...diagnostics, vulnerabilities });
}

export async function generateResultFromIR(dir: string, ir: Diagnostics & { cvss_version: string; vulnerabilities: unknown[] }) {
  const diagnostics = diagnosticsSchema.parse({ scan_status: ir.scan_status, scan_errors: ir.scan_errors });
  if (diagnostics.scan_status === "failed") return { result: null, diagnostics };
  await writeFile(join(dir, "scan-ir.json"), JSON.stringify(ir), { mode: 0o600 });
  let stderr = "";
  try {
    const output = await capture(join(dir, "sekirei-cli"), ["scan", "generate", "scan-ir.json"], {
      ...cliOptions(dir), onStderr: (value) => { stderr = value; },
    });
    return { result: resultSchema.parse(JSON.parse(output)), diagnostics };
  } catch {
    // Generator errors may quote untrusted values. Publish only the reason category.
    let code: "MODEL_INVALID_OUTPUT" | "CVSS_CALCULATION_FAILED" = "MODEL_INVALID_OUTPUT";
    try {
      const generated = diagnosticsSchema.parse(JSON.parse(stderr));
      if (generated.scan_errors.some((error) => error.code === "CVSS_CALCULATION_FAILED")) code = "CVSS_CALCULATION_FAILED";
    } catch { /* The CLI may have failed before writing diagnostics. */ }
    const failed = failure(code, code === "CVSS_CALCULATION_FAILED" ? "CVSS スコアを算定できませんでした。" : "最終 JSON を生成できませんでした。");
    return { result: null, diagnostics: { ...failed, scan_errors: [...diagnostics.scan_errors, ...failed.scan_errors] } };
  }
}

export async function renderResult(dir: string, state: State, diagnostics: Diagnostics, result: Result | null, links: object[], ids: string[]) {
  await writeFile(join(dir, "scan-diagnostics.json"), JSON.stringify(diagnostics), { mode: 0o600 });
  const args = ["scan", "render", "--diagnostics", "scan-diagnostics.json", "--mode", state.scope.scanType];
  if (result) {
    await writeFile(join(dir, "render-result.json"), JSON.stringify(result), { mode: 0o600 });
    await writeFile(join(dir, "location-links.json"), JSON.stringify(links), { mode: 0o600 });
    await writeFile(join(dir, "finding-ids.json"), JSON.stringify(ids), { mode: 0o600 });
    args.push("--location-links", "location-links.json", "--finding-ids", "finding-ids.json", "render-result.json");
  }
  return capture(join(dir, "sekirei-cli"), args, cliOptions(dir));
}
