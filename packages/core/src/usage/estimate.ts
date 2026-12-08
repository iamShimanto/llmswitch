import { estimateTokens } from "../compression/index.js";
import type { ChatCompletionRequest, ChatMessage } from "../providers/types.js";

/**
 * Local token estimation — used ONLY when an upstream does not report
 * real usage (most streamed responses). The rule is documented here and
 * in USER_MANUAL, and every row written from an estimate is flagged
 * `usage_estimated = 1` in usage_log, so estimates are never mistaken
 * for upstream-reported counts.
 *
 * Rule: ~4 characters per token (the same rough estimator the
 * compression module uses), plus 4 tokens of per-message framing
 * overhead (role + separators). Tool definitions count toward the
 * prompt (they ride in the request); tool-call arguments and
 * reasoning text count toward the completion. Estimates are
 * deliberately conservative (chars/4 overcounts terse text, undercounts
 * dense code) — they exist so a streamed request logs *something*
 * plausible instead of a silent 0/0.
 */

/** Rough token count for a blob of text (~4 chars/token). */
export function estimateTextTokens(text: string): number {
  return estimateTokens(text.length);
}

function messageText(m: ChatMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (p?.type === "text" ? (p.text ?? "") : p?.type === "image_url" ? "[image]" : ""))
      .join("");
  }
  return "";
}

/** Estimate prompt tokens for a chat request (messages + tool defs). */
export function estimatePromptTokens(
  messages: ChatCompletionRequest["messages"],
  tools?: ChatCompletionRequest["tools"],
): number {
  let chars = 0;
  for (const m of messages ?? []) chars += messageText(m).length + 16; // +4 tokens framing
  if (tools?.length) chars += JSON.stringify(tools).length;
  return estimateTokens(chars);
}

/** Estimate completion tokens for streamed output text + tool args + reasoning. */
export function estimateCompletionTokens(parts: {
  content?: string;
  toolArgs?: string;
  reasoning?: string;
}): number {
  const chars = (parts.content ?? "").length + (parts.toolArgs ?? "").length + (parts.reasoning ?? "").length;
  return estimateTokens(chars);
}

/**
 * Reasoning tokens on a non-stream response: the upstream-reported
 * `completion_tokens_details.reasoning_tokens` when present, else a
 * local estimate from the reasoning text (same rule as the stream
 * fallback above). Never returns the reasoning text itself.
 */
export function reasoningTokensOfResponse(r: unknown): number {
  const obj = r as {
    usage?: unknown;
    choices?: Array<{ message?: { reasoning_content?: unknown } }>;
  } | null;
  if (!obj || typeof obj !== "object") return 0;
  const reported = reasoningTokensOf(obj.usage);
  if (reported > 0) return reported;
  const reasoningText = obj.choices?.[0]?.message?.reasoning_content;
  return typeof reasoningText === "string" ? estimateTextTokens(reasoningText) : 0;
}

/** Read `completion_tokens_details.reasoning_tokens` when an upstream reports it. */
export function reasoningTokensOf(usage: unknown): number {
  const details = (usage as { completion_tokens_details?: { reasoning_tokens?: unknown } } | null)
    ?.completion_tokens_details;
  const n = details?.reasoning_tokens;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Shape of an upstream usage object (OpenAI wire). */
export interface UpstreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

export interface ResolvedStreamUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** true when any of the numbers were locally estimated, not upstream-reported */
  usageEstimated: boolean;
}

/**
 * Resolve final usage for a streamed response. Prefers the upstream's
 * reported usage chunk; falls back to local estimates (never silent 0
 * on a successful stream — a stream that produced text did use tokens).
 * Reasoning tokens come from the usage details when reported, else from
 * the streamed reasoning text (counted for the column only — the text
 * itself is never surfaced).
 */
export function resolveStreamUsage(opts: {
  upstream?: UpstreamUsage | null;
  promptEstimate: number;
  completionText: string;
  toolArgsText: string;
  reasoningText: string;
}): ResolvedStreamUsage {
  const up = opts.upstream;
  const hasUpstream =
    !!up && (typeof up.prompt_tokens === "number" || typeof up.completion_tokens === "number");
  if (hasUpstream) {
    const reasoning = reasoningTokensOf(up);
    return {
      promptTokens: up.prompt_tokens ?? opts.promptEstimate,
      completionTokens: up.completion_tokens ?? estimateCompletionTokens({ content: opts.completionText, toolArgs: opts.toolArgsText, reasoning: opts.reasoningText }),
      reasoningTokens: reasoning > 0 ? reasoning : estimateTextTokens(opts.reasoningText),
      usageEstimated: up.prompt_tokens === undefined || up.completion_tokens === undefined,
    };
  }
  return {
    promptTokens: opts.promptEstimate,
    completionTokens: estimateCompletionTokens({ content: opts.completionText, toolArgs: opts.toolArgsText, reasoning: opts.reasoningText }),
    reasoningTokens: estimateTextTokens(opts.reasoningText),
    usageEstimated: true,
  };
}
