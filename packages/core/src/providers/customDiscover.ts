/**
 * Model discovery for a not-yet-saved custom provider (Add form).
 *
 * The dashboard sends the typed base URL + wire format + API key to the
 * admin API; the key is used for this one upstream GET only — never
 * stored, logged or returned. Localhost/private base URLs are allowed
 * on purpose (Ollama / LM Studio); the endpoint is admin-gated like
 * the rest of /api. Credentials-in-URL are rejected and auth headers
 * are stripped when a redirect crosses hosts.
 */

export type DiscoverWire = "openai" | "anthropic";

export interface DiscoverInput {
  baseUrl?: unknown;
  wireFormat?: unknown;
  apiKey?: unknown;
}

export type DiscoverValidation =
  | { ok: true; baseUrl: string; wireFormat: DiscoverWire; apiKey: string }
  | { ok: false; error: string };

/** Validate + normalize a discovery payload. Pure; unit-tested. */
export function validateDiscoverInput(input: DiscoverInput): DiscoverValidation {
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
  if (url.username || url.password) {
    return { ok: false, error: "baseUrl must not contain credentials" };
  }
  url.search = "";
  url.hash = "";
  const baseUrl = url.toString().replace(/\/+$/, "");

  const wireFormat =
    input.wireFormat === undefined || input.wireFormat === "openai"
      ? "openai"
      : input.wireFormat === "anthropic"
        ? "anthropic"
        : null;
  if (!wireFormat) return { ok: false, error: 'wireFormat must be "openai" or "anthropic"' };

  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (apiKey.length > 4096) return { ok: false, error: "apiKey is too long" };

  return { ok: true, baseUrl, wireFormat, apiKey };
}

/** Upstream models-list URL for the wire format. */
export function discoverUrl(baseUrl: string, wireFormat: DiscoverWire): string {
  if (wireFormat === "anthropic") {
    // Anthropic base is the root; tolerate a base already ending in /v1.
    return /\/v1$/.test(baseUrl) ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
  }
  return `${baseUrl}/models`;
}

/**
 * Parse a models payload. Accepts OpenAI/Anthropic `{data:[{id}]}`,
 * `{models:[{id|name}]}`, bare arrays of ids/objects, and string items.
 * Deduped, sorted, capped; ids with whitespace are dropped.
 */
export function parseDiscoveredModels(payload: unknown, cap = 200): string[] {
  const list: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray((payload as { models?: unknown })?.models)
        ? ((payload as { models: unknown[] }).models)
        : [];
  const ids = list
    .map((m) => {
      if (typeof m === "string") return m.trim();
      if (m && typeof m === "object") {
        const o = m as { id?: unknown; name?: unknown };
        const v = typeof o.id === "string" ? o.id : typeof o.name === "string" ? o.name : "";
        return v.trim().replace(/^models\//, "");
      }
      return "";
    })
    .filter((id) => id.length > 0 && id.length <= 200 && !/\s/.test(id));
  return [...new Set(ids)].sort().slice(0, cap);
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("upstream models response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fetch the upstream model list. Throws Error with a key-free message
 * on HTTP/network/timeout failure. `fetchImpl` is injectable for tests.
 */
export async function discoverCustomModels(
  baseUrl: string,
  wireFormat: DiscoverWire,
  apiKey: string,
  opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string[]> {
  const doFetch = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  let url = discoverUrl(baseUrl, wireFormat);
  let headers: Record<string, string> = { accept: "application/json" };
  if (wireFormat === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await doFetch(url, { method: "GET", headers, redirect: "manual", signal });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new Error("upstream models request timed out");
      }
      throw new Error("could not reach upstream models endpoint");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop >= MAX_REDIRECTS) throw new Error(`upstream HTTP ${res.status}`);
      const next = new URL(loc, url);
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error("upstream redirected to a non-http(s) URL");
      }
      if (next.username || next.password) {
        throw new Error("upstream redirected to a URL with credentials");
      }
      // Never leak the API key to a different host.
      if (next.host !== new URL(url).host) {
        headers = { accept: "application/json" };
        if (wireFormat === "anthropic") headers["anthropic-version"] = "2023-06-01";
      }
      url = next.toString();
      continue;
    }
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
    const text = await readCapped(res);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error("upstream models response was not JSON");
    }
    return parseDiscoveredModels(payload);
  }
}
