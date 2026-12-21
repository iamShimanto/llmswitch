/**
 * Strict OpenAI-compatible egress normalization for /v1/chat/completions.
 *
 * Why: OpenAI-wire upstreams are passed through raw, and reasoning models
 * (NVIDIA Nemotron / gpt-oss, Step-5) emit chunks like
 *   delta: { role: "assistant", reasoning_content: "The" }
 * with NO `content` field at all. Lenient clients accept that; strict
 * Zod-schema clients (Antigravity IDE) model the delta as a union of
 * text-delta (requires content: string) / tool-delta variants, so a
 * reasoning-only chunk matches no variant and the whole agent dies with
 * `invalid_union`. The same class of strictness applies to tool-call
 * fragments missing index/id/type, unknown finish_reason values, and
 * the usage-only final chunk (choices: []) that this gateway forwards
 * even when the client never asked for stream_options.include_usage
 * (the gateway forces include_usage upstream for its own accounting).
 *
 * Normalization is additive: reasoning_content is preserved, content
 * defaults to "" on every delta, tool fragments are completed, and the
 * usage chunk is only forwarded when the client requested it.
 */

type Obj = Record<string, unknown>;

const VALID_FINISH = new Set([
  "stop",
  "length",
  "tool_calls",
  "content_filter",
  "function_call",
]);

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function finishReason(v: unknown, hasToolCalls: boolean): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" && VALID_FINISH.has(v)) return v;
  // Map common upstream spellings onto the OpenAI enum.
  if (v === "end_turn" || v === "eos" || v === "completed") return "stop";
  if (v === "max_tokens" || v === "MAX_TOKENS") return "length";
  if (v === "tool_use") return "tool_calls";
  return hasToolCalls ? "tool_calls" : "stop";
}

function normalizeToolCallDelta(
  raw: unknown,
  position: number,
  seen: Map<number, { id: string; name: string }>,
): Obj | null {
  if (!isObj(raw)) return null;
  const index = typeof raw.index === "number" ? raw.index : position;
  const fn = isObj(raw.function) ? raw.function : {};
  const prev = seen.get(index);
  const id = str(raw.id) || prev?.id || `call_${index}_${Math.random().toString(36).slice(2, 10)}`;
  const name = str(fn.name) ?? prev?.name ?? "";
  seen.set(index, { id, name });
  const out: Obj = {
    index,
    id,
    type: "function",
    function: {
      name,
      arguments: str(fn.arguments) ?? "",
    },
  };
  // Preserve Gemini thoughtSignature etc. when an executor attached it.
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in out) && k !== "function") out[k] = v;
  }
  return out;
}

export interface OpenAIStreamNormalizer {
  /**
   * Normalize one upstream chunk for the client. Returns null when the
   * chunk must not be forwarded (usage-only chunk the client did not
   * request).
   */
  push(chunk: unknown): Obj | null;
}

export function createOpenAIStreamNormalizer(opts: {
  model: string;
  includeUsage: boolean;
}): OpenAIStreamNormalizer {
  const seenToolCalls = new Map<number, { id: string; name: string }>();
  let fallbackId: string | null = null;
  return {
    push(chunk: unknown): Obj | null {
      if (!isObj(chunk)) return null;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      const usage = isObj(chunk.usage) ? chunk.usage : null;
      // Usage-only terminal chunk: OpenAI only sends it when the client
      // set stream_options.include_usage. We force it upstream for
      // accounting; forwarding it unrequested breaks strict clients.
      if (choices.length === 0) {
        if (!opts.includeUsage || !usage) return null;
        return {
          id: str(chunk.id) ?? (fallbackId ??= `chatcmpl-${Date.now()}`),
          object: "chat.completion.chunk",
          created: typeof chunk.created === "number" ? chunk.created : Math.floor(Date.now() / 1000),
          model: str(chunk.model) ?? opts.model,
          choices: [],
          usage: normalizeUsage(usage),
        };
      }
      const outChoices = choices.map((rawChoice, ci) => {
        const choice = isObj(rawChoice) ? rawChoice : {};
        const rawDelta = isObj(choice.delta) ? choice.delta : {};
        const delta: Obj = { ...rawDelta };
        if (delta.role !== undefined && typeof delta.role !== "string") delete delta.role;
        // The core fix: every delta carries content as a string.
        delta.content = str(rawDelta.content) ?? "";
        // Some providers name it `reasoning`; expose the canonical
        // reasoning_content alongside (never drop the original).
        if (typeof rawDelta.reasoning === "string" && typeof delta.reasoning_content !== "string") {
          delta.reasoning_content = rawDelta.reasoning;
        }
        // Non-canonical provider fields (Groq/NVIDIA `reasoning` +
        // `channel: "analysis"`) are folded into reasoning_content above;
        // forwarding them verbatim is what strict delta unions reject.
        delete delta.reasoning;
        delete delta.channel;
        if (delta.reasoning_content !== undefined && typeof delta.reasoning_content !== "string") {
          delete delta.reasoning_content;
        }
        if (delta.refusal !== undefined && delta.refusal !== null && typeof delta.refusal !== "string") {
          delete delta.refusal;
        }
        let hasToolCalls = false;
        if (Array.isArray(rawDelta.tool_calls) && rawDelta.tool_calls.length > 0) {
          const tcs = rawDelta.tool_calls
            .map((tc, i) => normalizeToolCallDelta(tc, i, seenToolCalls))
            .filter((tc): tc is Obj => tc !== null);
          if (tcs.length > 0) {
            delta.tool_calls = tcs;
            hasToolCalls = true;
          } else {
            delete delta.tool_calls;
          }
        } else if (rawDelta.tool_calls !== undefined) {
          delete delta.tool_calls;
        }
        return {
          index: typeof choice.index === "number" ? choice.index : ci,
          delta,
          logprobs: isObj(choice.logprobs) ? choice.logprobs : null,
          finish_reason: finishReason(choice.finish_reason, hasToolCalls),
        };
      });
      const out: Obj = {
        id: str(chunk.id) ?? (fallbackId ??= `chatcmpl-${Date.now()}`),
        object: "chat.completion.chunk",
        created: typeof chunk.created === "number" ? chunk.created : Math.floor(Date.now() / 1000),
        model: str(chunk.model) ?? opts.model,
        choices: outChoices,
      };
      if (typeof chunk.system_fingerprint === "string" || chunk.system_fingerprint === null) {
        out.system_fingerprint = chunk.system_fingerprint;
      }
      if (usage && opts.includeUsage) out.usage = normalizeUsage(usage);
      return out;
    },
  };
}

function normalizeUsage(usage: Obj): Obj {
  const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : 0;
  const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : 0;
  const out: Obj = {
    ...usage,
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens:
      typeof usage.total_tokens === "number" ? usage.total_tokens : prompt + completion,
  };
  return out;
}

/** Normalize a non-streaming chat completion for strict clients. */
export function normalizeChatResponse(raw: unknown, model: string): Obj {
  const r = isObj(raw) ? raw : {};
  const choices = Array.isArray(r.choices) ? r.choices : [];
  const outChoices = choices.map((rawChoice, ci) => {
    const choice = isObj(rawChoice) ? rawChoice : {};
    const rawMsg = isObj(choice.message) ? choice.message : {};
    const message: Obj = { ...rawMsg };
    message.role = str(rawMsg.role) ?? "assistant";
    // content: null (common on tool-call replies) -> "" for strict schemas.
    if (typeof rawMsg.content !== "string") message.content = "";
    if (typeof rawMsg.reasoning === "string" && typeof message.reasoning_content !== "string") {
      message.reasoning_content = rawMsg.reasoning;
    }
    delete message.reasoning;
    delete message.channel;
    if (message.reasoning_content !== undefined && typeof message.reasoning_content !== "string") {
      delete message.reasoning_content;
    }
    let hasToolCalls = false;
    if (Array.isArray(rawMsg.tool_calls) && rawMsg.tool_calls.length > 0) {
      const seen = new Map<number, { id: string; name: string }>();
      const tcs = rawMsg.tool_calls
        .map((tc, i) => {
          const n = normalizeToolCallDelta(tc, i, seen);
          if (!n) return null;
          const { index: _index, ...rest } = n;
          return rest;
        })
        .filter((tc): tc is Obj => tc !== null);
      if (tcs.length > 0) {
        message.tool_calls = tcs;
        hasToolCalls = true;
      } else {
        delete message.tool_calls;
      }
    } else if (rawMsg.tool_calls !== undefined) {
      delete message.tool_calls;
    }
    return {
      index: typeof choice.index === "number" ? choice.index : ci,
      message,
      logprobs: isObj(choice.logprobs) ? choice.logprobs : null,
      finish_reason: finishReason(choice.finish_reason, hasToolCalls) ?? "stop",
    };
  });
  const out: Obj = {
    ...r,
    id: str(r.id) ?? `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: typeof r.created === "number" ? r.created : Math.floor(Date.now() / 1000),
    model: str(r.model) ?? model,
    choices: outChoices,
  };
  if (out.system_fingerprint !== undefined &&
      typeof out.system_fingerprint !== "string" && out.system_fingerprint !== null) {
    delete out.system_fingerprint;
  }
  if (isObj(r.usage)) out.usage = normalizeUsage(r.usage);
  return out;
}
