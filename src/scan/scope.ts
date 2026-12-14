import { execFileSync } from "node:child_process";
import type { ScanType, Scope } from "../types.js";

const sha = /^[a-f0-9]{40}$/;
export function git(cwd: string, args: string[]): Buffer {
  return execFileSync("git", ["--no-pager", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
  });
}
export function changedPaths(raw: Buffer): string[] {
  const fields = raw.toString("utf8").split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length - 1;) {
    const status = fields[i++];
    const first = fields[i++];
    if (!status || first === undefined) throw new Error("Invalid Git diff.");
    paths.push(first);
    if (/^[RC]/.test(status)) {
      const second = fields[i++];
      if (second === undefined) throw new Error("Invalid Git rename.");
      paths.push(second);
    }
  }
  return [...new Set(paths)];
}
function excluded(path: string): boolean {
  return /(^|\/)(node_modules|vendor|dist|build|coverage|\.git|\.next|\.cloudflare)\//.test(path) ||
    /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/.test(path) ||
    /\.(min\.(js|css)|map|png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|mp4|mp3)$/i.test(path);
}
function scanBase(cwd: string, scanType: ScanType, commit: string, baseSha: string | null) {
  if (!sha.test(commit) || (baseSha !== null && !sha.test(baseSha))) throw new Error("Invalid commit.");
  if (git(cwd, ["rev-parse", "HEAD"]).toString().trim() !== commit)
    throw new Error("Checkout must match the target head commit. Set checkout ref to the PR head SHA.");
  const base = scanType === "diff"
    ? git(cwd, ["merge-base", baseSha ?? "", commit]).toString().trim() : null;
  if (base !== null && !sha.test(base)) throw new Error("Could not resolve merge-base. Use fetch-depth: 0.");
  return base;
}

export function collectDiffScope(cwd: string, commit: string, baseSha: string): Scope {
  const base = scanBase(cwd, "diff", commit, baseSha);
  if (!base) throw new Error("A comparison commit is required for diff planning.");
  const targets = changedPaths(git(cwd, ["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", base, commit, "--"]));
  return { scanType: "diff", commit, base, targets, files: [], omitted: [] };
}

export function collectScope(cwd: string, scanType: ScanType, commit: string, baseSha: string | null): Scope {
  if (scanType === "diff") return collectDiffScope(cwd, commit, baseSha ?? "");
  scanBase(cwd, "full", commit, baseSha);
  const current = new Map(git(cwd, ["ls-tree", "-rz", "--full-tree", commit]).toString("utf8")
    .split("\0").filter(Boolean).map((row) => {
      const [meta, ...rest] = row.split("\t");
      const [mode, type, oid] = meta.split(" ");
      return [rest.join("\t"), { mode, type, oid }] as const;
    }));
  const scope: Scope = { scanType, commit, base: null, files: [], omitted: [], targets: [...current.keys()] };
  let bytes = 0;
  for (const path of scope.targets) {
    const item = current.get(path);
    let reason = "";
    if (/[\x00-\x1f\x7f]/.test(path) || path.startsWith("/") || path.split("/").includes("..")) reason = "unsupported-path";
    else if (excluded(path)) reason = "excluded-generated-or-dependency";
    else if (!item || item.type !== "blob" || !["100644", "100755"].includes(item.mode)) reason = "excluded-symlink-or-submodule";
    else if (scope.files.length >= 100) reason = "file-count-limit";
    else if (Number(git(cwd, ["cat-file", "-s", item.oid]).toString()) > 48 * 1024) reason = "file-size-limit";
    if (reason) { scope.omitted.push({ path, reason }); continue; }
    const data = git(cwd, ["cat-file", "blob", item!.oid]);
    if (data.includes(0)) { scope.omitted.push({ path, reason: "excluded-binary" }); continue; }
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(data); }
    catch { scope.omitted.push({ path, reason: "unsupported-encoding" }); continue; }
    const size = data.length;
    if (bytes + size > 256 * 1024) { scope.omitted.push({ path, reason: "total-size-limit" }); continue; }
    bytes += size;
    const lines = content === "" ? 0 : content.split("\n").length - Number(content.endsWith("\n"));
    scope.files.push({ path, content, patch: null, lines, revision: commit });
  }
  return scope;
}
