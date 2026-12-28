export type Agent = "claude" | "codex";
export type ScanType = "diff" | "full";
export interface Repository { provider: "github" | "gitlab"; host: string; id: string; full_path: string }
export interface Scope {
  scanType: ScanType;
  commit: string;
  base: string | null;
  files: { path: string; content: string; patch: string | null; lines: number; revision: string }[];
  omitted: { path: string; reason: string }[];
  targets: string[];
}
export interface State {
  agent: Agent;
  model: string;
  timeout: number;
  repository: Repository;
  pr: number | null;
  scope: Scope;
  diffPlan?: { scan_id: string; units: number };
  executionId: string;
  cvssVersion: string;
  skillVersion: string;
  skillHash: string;
}
