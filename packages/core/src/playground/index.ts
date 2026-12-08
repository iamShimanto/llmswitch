import type {
  ChatCompletionRequest,
  ResolvedProvider,
} from "../providers/types.js";
import type { ExecuteResult } from "../executor/http.js";
import type { RouteOptions } from "../router/index.js";
import { reasoningTokensOfResponse } from "../usage/estimate.js";

export interface FanoutResult {
  providerId: string;
  model: string;
  ok: boolean;
  text?: string;
  error?: string;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  /** True when token counts were locally estimated, not upstream-reported. */
  usageEstimated?: boolean;
  /** True when the model returned no final text — `text` is a reasoning excerpt. */
  reasoningOnly?: boolean;
}

/**
 * Reasoning models (e.g. DeepSeek-style) return `message.content: null`
 * with the thinking in `reasoning_content` / `reasoning`. Without a
 * fallback the Playground and the inspector show an empty reply even
 * though the call succeeded.
 */
export function reasoningText(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const m = msg as Record<string, unknown>;
  for (const k of ["reasoning_content", "reasoning"]) {
    if (typeof m[k] === "string" && (m[k] as string).trim()) return m[k] as string;
  }
  return "";
}

/** Display text for a chat message: final content, else a reasoning excerpt. */
export function displayText(msg: unknown): { text: string; reasoningOnly: boolean } {
  const m = msg as { content?: unknown } | null;
  const content = typeof m?.content === "string" ? m.content : "";
  if (content) return { text: content, reasoningOnly: false };
  const reasoning = reasoningText(msg);
  return { text: reasoning ? `[reasoning] ${reasoning}` : "", reasoningOnly: reasoning !== "" };
}

/** The slice of the Router the fan-out needs (structural — testable). */
export interface FanoutRouter {
  route(body: ChatCompletionRequest, opts?: RouteOptions): Promise<ExecuteResult>;
}

/**
 * Fan-out: run the same prompt against N providers in parallel and collect
 * results. Powers the playground compare.
 *
 * IMPORTANT: this goes through the real ROUTER with a pinned
 * `provider:model`, not the generic executor — dedicated-executor
 * providers (Antigravity, DuckDuckGo, Copilot, cookie web-chat…) only
 * dispatch correctly through the router. The generic path made compare
 * fail for exactly those providers while their Test buttons worked.
 * A silent fallback to another provider counts as a failure for the
 * provider that was asked for.
 */
export async function fanout(
  providers: ResolvedProvider[],
  body: ChatCompletionRequest,
  router: FanoutRouter,
  timeoutMs = 120_000,
): Promise<FanoutResult[]> {
  const jobs = providers.map(async (p): Promise<FanoutResult> => {
    const started = Date.now();
    try {
      const result = await router.route(
        { ...body, model: `${p.id}:${p.defaultModel}`, stream: false },
        { strategy: "priority", bypassCache: true, timeoutMs },
      );
      const latencyMs = Date.now() - started;
      if (result.providerId !== p.id) {
        return {
          providerId: p.id,
          model: p.defaultModel,
          ok: false,
          error: `provider ${p.id} failed — request fell back to ${result.providerId}`,
          latencyMs,
        };
      }
      const msg = result.response?.choices[0]?.message;
      const { text, reasoningOnly } = displayText(msg);
      return {
        providerId: p.id,
        model: p.defaultModel,
        ok: true,
        text,
        reasoningOnly: reasoningOnly || undefined,
        latencyMs,
        promptTokens: result.response?.usage.prompt_tokens,
        completionTokens: result.response?.usage.completion_tokens,
        reasoningTokens: result.response ? reasoningTokensOfResponse(result.response) : 0,
        usageEstimated: result.usageEstimated === true || undefined,
      };
    } catch (err) {
      return {
        providerId: p.id,
        model: p.defaultModel,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        latencyMs: Date.now() - started,
      };
    }
  });
  return Promise.all(jobs);
}
