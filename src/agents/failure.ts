import type { Agent } from "../types.js";

export class ProviderFailure extends Error {}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function readObject(input: string) {
  try { return record(JSON.parse(input)); }
  catch { return undefined; }
}

function messagesFromOutput(agent: Agent, output: string): string[] {
  if (agent === "claude") {
    const response = readObject(output);
    if (!response || response.structured_output) return [];
    return [response.result, ...(Array.isArray(response.errors) ? response.errors : [])]
      .filter((value): value is string => typeof value === "string");
  }
  return output.split("\n").flatMap((line) => {
    const response = readObject(line);
    if (response?.type === "error" && typeof response.message === "string") return [response.message];
    if (response?.type !== "turn.failed") return [];
    const error = record(response.error);
    return typeof error?.message === "string" ? [error.message] : [];
  });
}

export function identifyProviderFailure(agent: Agent, output: string, stderr: string): ProviderFailure | undefined {
  const text = [stderr, ...messagesFromOutput(agent, output)].join("\n");
  const provider = agent === "claude" ? "Claude" : "Codex";
  // Match provider failure signals, then report only fixed text.
  if (/\b(?:API Error|HTTP(?: status)?|status(?: code)?)\s*:?\s*401\b|authentication_error|invalid (?:x-)?api[ -]key|please run \/login/i.test(text))
    return new ProviderFailure(`${provider} の API 認証に失敗しました。Action の ai-api-key に有効な API キーを設定してください。`);
  if (/\b(?:API Error|HTTP(?: status)?|status(?: code)?)\s*:?\s*403\b|permission_error/i.test(text))
    return new ProviderFailure(`${provider} API がアクセスを拒否しました。API キーとモデルの利用権限を確認してください。`);
  if (/\b(?:API Error|HTTP(?: status)?|status(?: code)?)\s*:?\s*402\b|billing_error|credit balance is too low|\bquota exceeded\b|exceeded your current quota|\b(?:insufficient_quota|credit_balance_exhausted|(?:api_key|organization|project)_spend_limit_exceeded|organization_usage_limit_exceeded)\b/i.test(text))
    return new ProviderFailure(`${provider} API の請求設定または利用残高を確認してください。`);
  if (/\b(?:API Error|HTTP(?: status)?|status(?: code)?)\s*:?\s*429\b|\b(?:rate_limit_error|rate_limit_exceeded|slow_down)\b/i.test(text))
    return new ProviderFailure(`${provider} API のレート制限に達しました。時間をおいて再実行してください。`);
  return undefined;
}
