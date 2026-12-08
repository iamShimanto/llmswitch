/**
 * Safeguards classifier configuration.
 *
 * Model setting (dashboard Settings → Security, or env
 * LLMSWITCH_SAFEGUARDS_CLASSIFIER_MODEL):
 * - "auto" (default): prefer groq:openai/gpt-oss-120b when Groq is
 *   actually connected; otherwise the requested session model.
 * - "off": review is reported `unsupported` (Claude Code falls back).
 * - an exact routable model/combo: used as-is; when it is not served
 *   the review is `unsupported` — never silently substituted.
 */

export const AUTO_CLASSIFIER_MODEL = "groq:openai/gpt-oss-120b";
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 30_000;

export type ClassifierResolution =
  | { kind: "model"; model: string }
  | { kind: "unsupported" };

interface ProviderLike {
  id: string;
  models: string[];
}

/** True when the gateway can actually route to this model/combo. */
export function isServedModel(
  model: string,
  providers: ProviderLike[],
  comboNames: string[],
): boolean {
  if (!model) return false;
  if (model === "auto" || model.startsWith("auto/")) return providers.length > 0;
  if (comboNames.includes(model)) return true;
  const colon = model.indexOf(":");
  if (colon > 0) {
    const provider = providers.find((p) => p.id === model.slice(0, colon));
    return !!provider && provider.models.includes(model.slice(colon + 1));
  }
  return providers.some((p) => p.models.includes(model));
}

export function resolveClassifierModel(
  setting: string | undefined | null,
  providers: ProviderLike[],
  requestedModel: string,
  comboNames: string[],
): ClassifierResolution {
  const value = (setting ?? "").trim();
  if (value.toLowerCase() === "off") return { kind: "unsupported" };
  if (value === "" || value.toLowerCase() === "auto") {
    const groqConnected = providers.some((p) => p.id === "groq");
    return { kind: "model", model: groqConnected ? AUTO_CLASSIFIER_MODEL : requestedModel };
  }
  return isServedModel(value, providers, comboNames)
    ? { kind: "model", model: value }
    : { kind: "unsupported" };
}

/** Dashboard value wins over env; default 30s; clamped to 1s–120s. */
export function resolveClassifierTimeoutMs(
  dashboardValue: string | undefined | null,
  envValue: string | undefined | null,
): number {
  for (const raw of [dashboardValue, envValue]) {
    const n = Number(raw);
    if (raw != null && String(raw).trim() !== "" && Number.isFinite(n) && n > 0) {
      return Math.min(120_000, Math.max(1_000, Math.floor(n)));
    }
  }
  return DEFAULT_CLASSIFIER_TIMEOUT_MS;
}
