import type { ProviderDef, WireFormat } from "./types.js";

/**
 * User-defined providers (dashboard "Add custom provider").
 *
 * Records persist in the store setting `custom_providers` (JSON array,
 * NO secrets). The API key, when given, is stored separately exactly
 * like every other dashboard provider key: setting
 * `provider_key:<ENV_NAME>`, merged over process.env at refresh time.
 * It is never returned to the dashboard (only `hasKey: boolean`).
 */
export interface CustomProviderRecord {
  id: string;
  name: string;
  baseUrl: string;
  wireFormat: Extract<WireFormat, "openai" | "anthropic">;
  models: string[];
  defaultModel: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export const CUSTOM_PROVIDERS_SETTING = "custom_providers";
export const CUSTOM_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;

export function customEnvKey(id: string): string {
  return `CUSTOM_${id.toUpperCase().replace(/-/g, "_")}_API_KEY`;
}

export function slugifyProviderName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
}

export interface CustomProviderInput {
  id?: unknown;
  name?: unknown;
  baseUrl?: unknown;
  wireFormat?: unknown;
  models?: unknown;
  defaultModel?: unknown;
  enabled?: unknown;
}

export type ValidationResult =
  | { ok: true; value: Omit<CustomProviderRecord, "createdAt" | "updatedAt"> }
  | { ok: false; error: string };

/** Validate + normalize a create/update payload. Pure; unit-tested. */
export function validateCustomProvider(
  input: CustomProviderInput,
  existingIds: Set<string>,
  selfId?: string,
): ValidationResult {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > 80) return { ok: false, error: "name is required (max 80 chars)" };

  const rawId = typeof input.id === "string" && input.id.trim()
    ? input.id.trim().toLowerCase()
    : selfId ?? slugifyProviderName(name);
  if (!CUSTOM_ID_RE.test(rawId)) {
    return { ok: false, error: "id must start with a letter and contain only lowercase letters, digits and hyphens (2-48 chars)" };
  }
  if (selfId && rawId !== selfId) return { ok: false, error: "provider id cannot be changed; delete and re-add to rename" };
  if (!selfId && existingIds.has(rawId)) return { ok: false, error: `provider id "${rawId}" is already in use` };

  const rawUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: "baseUrl must be a valid http(s) URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "baseUrl must use http or https" };
  }
  if (url.username || url.password) return { ok: false, error: "baseUrl must not contain credentials" };
  // Normalize: no trailing slash, no query/fragment (paths are appended).
  url.search = "";
  url.hash = "";
  const baseUrl = url.toString().replace(/\/+$/, "");

  const wireFormat = input.wireFormat === undefined || input.wireFormat === "openai"
    ? "openai"
    : input.wireFormat === "anthropic"
      ? "anthropic"
      : null;
  if (!wireFormat) return { ok: false, error: 'wireFormat must be "openai" or "anthropic"' };

  const rawModels = Array.isArray(input.models)
    ? input.models
    : typeof input.models === "string"
      ? input.models.split(/[\n,]/)
      : [];
  const models = [...new Set(rawModels.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean))];
  if (models.length === 0) return { ok: false, error: "at least one model is required" };
  if (models.length > 200) return { ok: false, error: "at most 200 models" };
  if (models.some((m) => m.length > 200 || /\s/.test(m))) {
    return { ok: false, error: "model ids must not contain whitespace (max 200 chars)" };
  }

  const defaultModel =
    typeof input.defaultModel === "string" && input.defaultModel.trim()
      ? input.defaultModel.trim()
      : models[0]!;
  if (!models.includes(defaultModel)) {
    return { ok: false, error: "defaultModel must be one of the models" };
  }

  return {
    ok: true,
    value: {
      id: rawId,
      name,
      baseUrl,
      wireFormat,
      models,
      defaultModel,
      enabled: input.enabled !== false,
    },
  };
}

/** Parse the persisted records; corrupt entries are dropped, never fatal. */
export function parseCustomProviders(raw: string | null): CustomProviderRecord[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: CustomProviderRecord[] = [];
    for (const item of arr) {
      const r = item as Partial<CustomProviderRecord>;
      const v = validateCustomProvider(
        { id: r.id, name: r.name, baseUrl: r.baseUrl, wireFormat: r.wireFormat, models: r.models, defaultModel: r.defaultModel, enabled: r.enabled },
        new Set(out.map((x) => x.id)),
      );
      if (v.ok) {
        out.push({
          ...v.value,
          createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
          updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Registry definition for a custom provider. authType "none" = key
 * optional: always connected when enabled, Authorization sent only when
 * a key is configured (local Ollama/LM Studio need none).
 */
export function customProviderDef(rec: CustomProviderRecord): ProviderDef {
  return {
    id: rec.id,
    name: rec.name,
    baseUrl: rec.baseUrl,
    wireFormat: rec.wireFormat,
    envKey: customEnvKey(rec.id),
    models: [...rec.models],
    defaultModel: rec.defaultModel,
    costTier: 3,
    authType: "none",
    custom: true,
    enabled: rec.enabled,
  };
}
