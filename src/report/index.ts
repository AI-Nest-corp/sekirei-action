import type { State } from "../types.js";
import type { Diagnostics, Result } from "../scan/output.js";

export function redact(text: string): string {
  return text
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|skr_[A-Za-z0-9_-]{16,})\b/g, "[REDACTED]")
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]");
}
export function sanitizeReport(result: Result | null, diagnostics: Diagnostics) {
  const safeResult = result && {
    ...result,
    vulnerabilities: result.vulnerabilities.map((finding) => ({
      ...finding,
      name: redact(finding.name),
      description: redact(finding.description),
      locations: finding.locations.map((location) => ({ ...location, file: redact(location.file) })),
    })),
  };
  const safeDiagnostics = {
    ...diagnostics,
    scan_errors: diagnostics.scan_errors.map((error) => ({ ...error, detail: redact(error.detail) })),
  };
  return { result: safeResult, diagnostics: safeDiagnostics };
}

export function markdownData(result: Result | null, diagnostics: Diagnostics) {
  const muteMentions = (value: string) => value.replace(/@/g, "@\u200b");
  return {
    result: result && {
      ...result,
      vulnerabilities: result.vulnerabilities.map((finding) => ({
        ...finding, name: muteMentions(finding.name), description: muteMentions(finding.description),
      })),
    },
    diagnostics: { ...diagnostics, scan_errors: diagnostics.scan_errors.map((error) => ({ ...error, detail: muteMentions(error.detail) })) },
  };
}

export function locationLinks(result: Result | null, state: State) {
  const revisions = new Map(state.scope.files.map(({ path, revision }) => [path, revision]));
  return (result?.vulnerabilities ?? []).flatMap(({ locations }) => locations.flatMap((location) => {
    const revision = revisions.get(location.file);
    if (!revision || redact(location.file) !== location.file) return [];
    const path = location.file.split("/").map((part) => encodeURIComponent(part)
      .replace(/[!'()*]/g, (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase())).join("/");
    const first = `#L${location.start_line}`;
    const gitlab = state.repository.provider === "gitlab";
    const range = location.start_line === location.end_line ? first : `${first}-${gitlab ? "" : "L"}${location.end_line}`;
    const blob = gitlab ? "/-/blob/" : "/blob/";
    return [{ ...location, url: `https://${state.repository.host}/${state.repository.full_path}${blob}${revision}/${path}${range}` }];
  }));
}

export function commentBody(markdown: string): string {
  const marker = "<!-- sekirei-security-review -->\n";
  const limit = 55_000;
  if (Buffer.byteLength(markdown) <= limit) return marker + markdown;
  const truncated = new TextDecoder("utf-8", { fatal: false }).decode(Buffer.from(markdown).subarray(0, limit)).replace(/\uFFFD$/, "");
  return marker + truncated + "\n\n※ 長文のため省略しました。完全なレポートはこの実行のSekirei artifactを確認してください。";
}
