import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ResolvedProvider,
} from "../providers/types.js";
import {
  anthropicHeaders,
  anthropicStreamEvent,
  fromAnthropicResponse,
  toAnthropicRequest,
} from "../translator/anthropic.js";
import {
  fromGeminiResponse,
  geminiStreamEvent,
  geminiUrl,
  toGeminiRequest,
} from "../translator/gemini.js";
import { classifyError, classifyStatus, UpstreamError, summarizeUpstreamBody } from "../router/errors.js";
import { parseQuotaHeaders, type QuotaInfo } from "../quota/telemetry.js";
import type { SafeguardsForward } from "../safeguards/types.js";
import { createIdleAbort } from "./idleTimeout.js";

export interface ExecuteResult {
  response?: ChatCompletionResponse;
  /** Async generator of OpenAI-format SSE chunks (when stream=true). */
  stream?: AsyncGenerator<Record<string, unknown>>;
  providerId: string;
  model: string;
  latencyMs: number;
  /** true when served from prompt cache (no upstream call) */
  cached?: boolean;
  /** live quota info parsed from upstream rate-limit headers */
  quota?: QuotaInfo | null;
  /** DB provider-account that served the request (multi-account), if any. */
  accountId?: string | null;
  /** true when usage tokens were locally estimated (web-chat executors),
   * not reported by the upstream — logged as usage_estimated=1. */
  usageEstimated?: boolean;
  /** Safeguards verdicts an Anthropic-wire upstream returned itself
   *  (non-streaming); streaming verdicts ride on the final chunk. */
  safeguardResults?: unknown;
}

interface WireCall {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  toOpenAI: (json: any) => ChatCompletionResponse;
  streamEvent: ((data: any) => Record<string, unknown> | null) | null;
}

/** Build the wire-level request for a provider. */
function buildWireCall(
  provider: ResolvedProvider,
  model: string,
  body: ChatCompletionRequest,
  safeguards?: SafeguardsForward,
): WireCall {
  const stream = body.stream === true;
  switch (provider.wireFormat) {
    case "anthropic":
      return {
        url: `${provider.baseUrl}/v1/messages`,
        headers: {
          ...anthropicHeaders(provider.apiKey),
          // The safeguards field and its anthropic-beta value travel as
          // a pair, forwarded unchanged (Claude Code Auto Mode review).
          ...(safeguards?.beta ? { "anthropic-beta": safeguards.beta } : {}),
        },
        body: {
          ...toAnthropicRequest({ ...body, model }),
          stream,
          ...(safeguards ? { safeguards: safeguards.field } : {}),
        },
        toOpenAI: (json) => fromAnthropicResponse(json, model),
        streamEvent: stream ? (d) => anthropicStreamEvent(d, model) : null,
      };
    case "gemini":
      return {
        url: geminiUrl(provider.baseUrl, model, stream, provider.apiKey),
        headers: { "content-type": "application/json" },
        body: toGeminiRequest({ ...body, model }),
        toOpenAI: (json) => fromGeminiResponse(json, model),
        streamEvent: stream ? (d) => geminiStreamEvent(d, model) : null,
      };
    case "openai":
    default:
      return {
        url: `${provider.baseUrl}${provider.chatPath ?? "/chat/completions"}`,
        headers: {
          // Keyless providers (authType "none" with no key configured) must
          // send NO Authorization header at all — several upstreams treat a
          // malformed/empty Bearer as a *bad* key and 403 instead of
          // serving the anonymous tier (OmniRoute makes the same point for
          // OVHcloud). Only attach it when a real credential exists.
          ...(provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {}),
          "content-type": "application/json",
          // OAuth providers with client-fingerprint headers (e.g. CodeBuddy,
          // WorkBuddy) carry them on the provider def.
          ...(provider.extraHeaders ?? {}),
        },
        // Ask OpenAI-wire upstreams to send a final usage chunk on streams
        // (F1) — without it most providers never report stream usage and
        // every streamed call logs 0/0. A provider that rejects the field
        // can strip it via blockedParams; the local-count fallback in the
        // ingress handlers covers upstreams that still send nothing.
        body: {
          ...body,
          model,
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
        },
        toOpenAI: (json) => json as ChatCompletionResponse,
        streamEvent: null, // OpenAI wire is already OpenAI-shaped
      };
  }
}

async function* sseToOpenAI(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  convert: (data: any) => Record<string, unknown> | null,
  passthrough: boolean,
  onChunk?: () => void,
): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value && value.byteLength > 0) onChunk?.();
    if (done) break;
    buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    const parts = buf.split("\n\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      for (const line of part.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const payload = t.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const data = JSON.parse(payload);
          const chunk = passthrough ? data : convert(data);
          if (chunk) yield chunk;
        } catch {
          /* ignore malformed SSE lines */
        }
      }
    }
  }
}

/**
 * Execute one chat-completion against one provider.
 * `fetchFn` is injectable for tests.
 */
export async function executeProvider(
  provider: ResolvedProvider,
  model: string,
  body: ChatCompletionRequest,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 120_000,
  safeguards?: SafeguardsForward,
): Promise<ExecuteResult> {
  const started = Date.now();
  // Safeguards are forwarded ONLY on the Anthropic wire; OpenAI-wire
  // upstreams would reject or ignore the field (the gateway classifier
  // evaluates those instead).
  const wire = buildWireCall(
    provider,
    model,
    body,
    provider.wireFormat === "anthropic" ? safeguards : undefined,
  );
  // Dashboard Param Filters: strip provider-rejected params (e.g. NVIDIA
  // NIM rejects `thinking`) from the outgoing payload.
  if (provider.blockedParams?.length && wire.body && typeof wire.body === "object") {
    for (const k of provider.blockedParams) {
      delete (wire.body as Record<string, unknown>)[k];
    }
  }
  // Streaming: timeoutMs is an IDLE timeout (reset on headers + every
  // chunk) so long generations are not aborted for total duration.
  // Non-streaming: touch() is never called, so it stays a total timeout
  // that also covers the response-body read below.
  const streaming = body.stream === true;
  const timeout = createIdleAbort(timeoutMs);

  let res: Response;
  try {
    res = await fetchFn(wire.url, {
      method: "POST",
      headers: wire.headers,
      body: JSON.stringify(wire.body),
      signal: timeout.signal,
    });
  } catch (err) {
    timeout.clear();
    if (timeout.timedOut) {
      throw new UpstreamError("timeout", 0, timeout.timeoutMessage(streaming));
    }
    throw new UpstreamError(classifyError(err), 0, `network error: ${(err as Error).message}`);
  }
  if (streaming) timeout.touch(); // headers received: idle window restarts

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    timeout.clear();
    throw new UpstreamError(
      classifyStatus(res.status),
      res.status,
      summarizeUpstreamBody(res.status, text),
    );
  }

  const latencyMs = Date.now() - started;
  const quota = parseQuotaHeaders(res.headers);

  if (streaming) {
    if (!res.body) {
      timeout.clear();
      throw new UpstreamError("server_error", res.status, "empty stream body");
    }
    const passthrough = wire.streamEvent === null;
    const convert = wire.streamEvent ?? ((d: any) => d);
    const gen = (async function* () {
      try {
        yield* sseToOpenAI(res.body!.getReader(), convert, passthrough, () => timeout.touch());
      } catch (err) {
        if (timeout.timedOut) {
          throw new UpstreamError("timeout", 0, timeout.timeoutMessage(true));
        }
        throw err;
      } finally {
        timeout.clear();
        try {
          await res.body!.cancel();
        } catch {
          /* noop */
        }
      }
    })();
    return { stream: gen, providerId: provider.id, model, latencyMs, quota };
  }

  const json = (await res.json().catch(() => null)) as any;
  timeout.clear();
  if (timeout.timedOut) {
    throw new UpstreamError("timeout", 0, timeout.timeoutMessage(false));
  }
  if (!json) throw new UpstreamError("server_error", res.status, "invalid JSON from upstream");
  const response = wire.toOpenAI(json);
  return {
    response,
    providerId: provider.id,
    model,
    latencyMs,
    quota,
    ...(response.safeguard_results !== undefined
      ? { safeguardResults: response.safeguard_results }
      : {}),
  };
}
