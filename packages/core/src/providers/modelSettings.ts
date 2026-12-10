import type { ChatCompletionRequest } from "./types.js";
import { estimatePromptTokens, estimateTextTokens } from "../usage/estimate.js";
import { ModelLimitError } from "../router/errors.js";

/**
 * Per-model admin settings (dashboard Provider detail → model row →
 * Edit settings). Applies to every model, built-in or custom.
 *
 * Storage: store setting `model_settings` — JSON map
 * `"<providerId>:<model>" -> ModelSettings`. No secrets.
 * Unset fields = current behavior unchanged.
 *
 * Enforcement (router, per attempt, resolved provider+model only — so a
 * fallback attempt never inherits/duplicates another model's prompt):
 * - systemPrompt: prepended as its own system message (translators map
 *   it to the Anthropic `system` field / OpenAI system message).
 * - maxOutputTokens: effective max_tokens = min(requested, cap); when
 *   the client sent none, the cap becomes max_tokens.
 * - maxInputTokens: estimated input over the limit → 400, no truncation.
 * - contextWindow: input alone >= context → 400; otherwise the output
 *   cap is reduced so estimated input + output fits the window.
 */
export interface ModelSettings {
  systemPrompt?: string;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextWindow?: number;
}

export const MODEL_SETTINGS_SETTING = "model_settings";
const MAX_TOKENS_CAP = 10_000_000;
const MAX_PROMPT_CHARS = 20_000;

export function modelSettingsKey(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}

export type ModelSettingsValidation =
  | { ok: true; value: ModelSettings }
  | { ok: false; error: string };

function tokenField(v: unknown, name: string): number | undefined | string {
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0 || n > MAX_TOKENS_CAP) {
    return `${name} must be a positive integer (max ${MAX_TOKENS_CAP})`;
  }
  return n;
}

/** Validate + normalize a settings payload. Empty fields = unset. */
export function validateModelSettings(input: Record<string, unknown>): ModelSettingsValidation {
  const out: ModelSettings = {};
  if (typeof input.systemPrompt === "string" && input.systemPrompt.trim()) {
    if (input.systemPrompt.length > MAX_PROMPT_CHARS) {
      return { ok: false, error: `systemPrompt is too long (max ${MAX_PROMPT_CHARS} chars)` };
    }
    out.systemPrompt = input.systemPrompt.trim();
  } else if (input.systemPrompt !== undefined && typeof input.systemPrompt !== "string") {
    return { ok: false, error: "systemPrompt must be a string" };
  }
  for (const [field, name] of [
    ["maxInputTokens", "maxInputTokens"],
    ["maxOutputTokens", "maxOutputTokens"],
    ["contextWindow", "contextWindow"],
  ] as const) {
    const v = tokenField(input[field], name);
    if (typeof v === "string") return { ok: false, error: v };
    if (v !== undefined) out[field] = v;
  }
  if (out.contextWindow !== undefined) {
    if (out.maxInputTokens !== undefined && out.maxInputTokens > out.contextWindow) {
      return { ok: false, error: "maxInputTokens must not exceed contextWindow" };
    }
    if (out.maxOutputTokens !== undefined && out.maxOutputTokens > out.contextWindow) {
      return { ok: false, error: "maxOutputTokens must not exceed contextWindow" };
    }
    if (
      out.maxInputTokens !== undefined &&
      out.maxOutputTokens !== undefined &&
      out.maxInputTokens + out.maxOutputTokens > out.contextWindow
    ) {
      return { ok: false, error: "maxInputTokens + maxOutputTokens must not exceed contextWindow" };
    }
  }
  return { ok: true, value: out };
}

export function hasModelSettings(s: ModelSettings | undefined): s is ModelSettings {
  return !!s && Object.keys(s).length > 0;
}

/** Parse the persisted map; corrupt entries are dropped, never fatal. */
export function parseModelSettings(raw: string | null): Record<string, ModelSettings> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: Record<string, ModelSettings> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const val = validateModelSettings(v as Record<string, unknown>);
      if (val.ok && hasModelSettings(val.value)) out[k] = val.value;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Apply one model's settings to an attempt body. Returns a new body
 * (input untouched, so fallback attempts start clean). Throws
 * ModelLimitError (400) when the estimated input breaks a limit.
 */
export function applyModelSettings(
  body: ChatCompletionRequest,
  providerId: string,
  model: string,
  settings: ModelSettings | undefined,
): ChatCompletionRequest {
  if (!hasModelSettings(settings)) return body;
  const label = `${providerId}:${model}`;

  let messages = body.messages;
  if (settings.systemPrompt) {
    const first = messages[0];
    const already = first?.role === "system" && first.content === settings.systemPrompt;
    if (!already) {
      messages = [{ role: "system", content: settings.systemPrompt }, ...messages];
    }
  }

  const estimatedInput = estimatePromptTokens(messages, body.tools);
  if (settings.maxInputTokens !== undefined && estimatedInput > settings.maxInputTokens) {
    throw new ModelLimitError(
      `model ${label}: estimated input ${estimatedInput} tokens exceeds max input limit ${settings.maxInputTokens}`,
    );
  }
  if (settings.contextWindow !== undefined && estimatedInput >= settings.contextWindow) {
    throw new ModelLimitError(
      `model ${label}: estimated input ${estimatedInput} tokens fills the context window ${settings.contextWindow}`,
    );
  }

  let maxTokens = body.max_tokens;
  if (settings.maxOutputTokens !== undefined) {
    maxTokens = maxTokens === undefined ? settings.maxOutputTokens : Math.min(maxTokens, settings.maxOutputTokens);
  }
  if (settings.contextWindow !== undefined && maxTokens !== undefined) {
    const room = settings.contextWindow - estimatedInput;
    if (maxTokens > room) maxTokens = room;
  }

  return {
    ...body,
    messages,
    ...(maxTokens !== undefined ? { max_tokens: Math.max(1, maxTokens) } : {}),
  };
}

/** Estimated tokens of a system prompt alone (UI hint / tests). */
export function systemPromptTokens(prompt: string): number {
  return estimateTextTokens(prompt);
}
