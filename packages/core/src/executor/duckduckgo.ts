/**
 * DuckDuckGo AI Chat (duck.ai) — anonymous, keyless executor.
 *
 * Ported from OmniRoute (MIT License, https://github.com/diegosouzapw/OmniRoute,
 * open-sse/executors/duckduckgo-web.ts @ release/v3.8.53) — attribution retained.
 * This is a deliberately MINIMAL port of their flow:
 *
 *   1. GET  {base}/duckchat/v1/status   → session tokens in `x-vqd-4` /
 *      `x-vqd-hash-1` RESPONSE headers (with `x-vqd-accept: 1` on the request)
 *   2. POST {base}/duckchat/v1/chat     → SSE stream of `data:` lines whose
 *      JSON payloads carry incremental `message` (or `content`) fragments.
 *
 * The JavaScript anti-bot challenge (x-vqd-hash-1) IS solved here — the
 * solver is ported from OmniRoute's challenge.ts into ./ddgChallenge.ts
 * (node:vm sandbox + browser stubs); the SOLVED payload is sent back in the
 * x-vqd-hash-1 header of the chat call, exactly like the real client (the
 * raw challenge must never be forwarded). What this port still lacks vs
 * OmniRoute: their browser-fingerprint session pool and Playwright
 * fallback. Even with the challenge solved, Duck.ai may still 418 from
 * IPs it has hard-flagged — that surfaces as a clear anti-bot error and
 * the router's fallback chain moves on to the next provider.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { fetch as undiciFetch, ProxyAgent } from "undici";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ResolvedProvider,
} from "../providers/types.js";
import { contentText } from "../providers/types.js";
import { UpstreamError } from "../router/errors.js";
import type { ExecuteResult } from "./http.js";
import { estimatePromptTokens, estimateTextTokens } from "../usage/estimate.js";
import { makeDuckDuckGoFeSignals, solveDuckDuckGoChallenge } from "./ddgChallenge.js";


/** Browser-ish headers Duck.ai expects (mirrors OmniRoute's FAKE_HEADERS). */
const BROWSER_HEADERS: Record<string, string> = {
  accept: "*/*",
  "accept-language": "en-US,en;q=0.9",
  origin: "https://duck.ai",
  referer: "https://duck.ai/",
  "user-agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
};

/** Solve an x-vqd-hash-1 challenge payload (injectable for tests). */
export type DdgChallengeSolver = (hash1: string, opts?: { bundlePath?: string }) => Promise<string>;
const defaultSolver: DdgChallengeSolver = (hash1, opts) =>
  solveDuckDuckGoChallenge(hash1, BROWSER_HEADERS["user-agent"], opts ?? {});

/**
 * Duck.ai rejects `system`/`tool` roles — chat accepts user/assistant only.
 * System prompts are folded into a leading user turn (OmniRoute's
 * normalizeSystemRole does the equivalent).
 */
function normalizeMessages(messages: ChatMessage[]): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  let systemText = "";
  for (const m of messages) {
    if (m.role === "system") {
      const text = contentText(m.content);
      if (text) systemText += (systemText ? "\n" : "") + text;
      continue;
    }
    if (m.role === "tool") continue; // no tool channel in the anonymous chat
    out.push({ role: m.role, content: contentText(m.content) });
  }
  if (systemText) {
    const firstUser = out.find((m) => m.role === "user");
    if (firstUser) firstUser.content = `${systemText}\n\n${firstUser.content}`;
    else out.unshift({ role: "user", content: systemText });
  }
  return out;
}

/**
 * Catalog ids duck.ai has replaced (verified live via
 * /duckchat/v1/models, 2026-12-10). Persisted dashboard state
 * (discovered_models / default_model settings from before v0.1.10) still
 * names them; server.ts uses this map to stop them resurrecting in the
 * model list and to migrate a stored default onto its replacement.
 * Older ids also keep working as request aliases below, so existing
 * combos/clients don't break.
 */
export const DDG_SUPERSEDED_MODELS: Record<string, string> = {
  "gpt-5.6-luna": "gpt-6-luna",
  "claude-haiku-4-5": "claude-haiku-5-5",
};

const MODEL_ALIASES: Record<string, string> = {
  "gpt-4o-mini": "gpt-5.4-mini",
  "gpt-5-mini": "gpt-5.4-mini",
  "o3-mini": "gpt-5.4-mini",
  "gpt-5.4-nano": "gpt-5.4-mini",
  "llama-4-scout": "gpt-5.4-mini",
  "gpt-5.6-luna": "gpt-6-luna",
  "claude-3-5-haiku-20241022": "claude-haiku-5-5",
  "claude-haiku-4-5": "claude-haiku-5-5",
  "mistral-small-2501": "mistral-small-2603",
  "mistral-small-4": "mistral-small-2603",
  "gpt-oss-120b": "tinfoil/gpt-oss-120b",
  "gemma4-31b": "tinfoil/gemma4-31b",
};

/**
 * Per-model reasoningEffort from the live duck.ai catalog: gpt-oss only
 * accepts "low"; Mistral Small 4 supports none at all, so the field must
 * be OMITTED for it; every other free model accepts "none" (the upstream
 * new-chat default). Sending an unsupported value earns ERR_BAD_REQUEST.
 */
function reasoningEffort(model: string): string | null {
  if (model === "mistral-small-2603") return null;
  if (model === "tinfoil/gpt-oss-120b") return "low";
  return "none";
}

/**
 * Duck.ai's homepage embeds the live FE version as `serp_YYYYMMDD_HHMMSS_TZ`
 * (since ~Dec 2026 the trailing `-<40 hex>` suffix is gone — the old pattern
 * requiring it stopped matching, so every chat silently sent the stale
 * April-2026 fallback version and upstream 418'd ERR_CHALLENGE).
 */
const FE_VERSION_PATTERN = /serp_\d{8}_\d{6}_[A-Z]{2}(?:-[0-9a-f]{20,40})?/;
const DEFAULT_FE_VERSION = "serp_20260424_180649_ET-0bdc33b2a02ebf8f235def65d887787f694720a1";

/** Extract the live x-fe-version token from the duck.ai homepage HTML. */
export function extractDuckAiFeVersion(html: string): string | null {
  return html.match(FE_VERSION_PATTERN)?.[0] ?? null;
}

/** The live entry bundle is cache-busted: entry.duckai.<hash>.js. */
const BUNDLE_PATH_PATTERN = /\/dist\/duckai-dist\/entry\.duckai\.[0-9a-f]{8,}\.js/;

/**
 * Extract the live entry-bundle path from the duck.ai homepage HTML.
 * The solved challenge's `meta.stack` must point at this exact bundle —
 * the old hardcoded unhashed `/dist/duckai-dist/entry.duckai.js` no longer
 * exists on the live site, which upstream can reject as ERR_CHALLENGE.
 */
export function extractDuckAiBundlePath(html: string): string | null {
  return html.match(BUNDLE_PATH_PATTERN)?.[0] ?? null;
}

/** Extract text from one Duck.ai SSE payload (`message` or `content` field). */
function fragmentText(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const rec = data as Record<string, unknown>;
  if (typeof rec.message === "string") return rec.message;
  if (typeof rec.content === "string") return rec.content;
  return "";
}

/** The durable-stream block of the chat payload (fresh RSA public key, as upstream). */
function durableStream(): Record<string, unknown> {
  const { publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const jwk = publicKey.export({ format: "jwk" }) as unknown as Record<string, unknown>;
  return {
    messageId: randomUUID(),
    conversationId: randomUUID(),
    publicKey: { ...jwk, alg: "RSA-OAEP-256", ext: true, key_ops: ["encrypt"], use: "enc" },
  };
}

/** Friendlier message for Duck.ai error bodies ({type: "ERR_CHALLENGE", ...}). */
function ddgErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { type?: unknown };
    if (parsed.type === "ERR_CHALLENGE" || parsed.type === "ERR_BN_LIMIT") {
      return (
        `DuckDuckGo AI Chat anti-bot challenge (${String(parsed.type)}): the challenge was ` +
        "solved but Duck.ai still refused this session (HTTP 418) — the IP may be flagged; " +
        "retry later, or route DuckDuckGo through a clean egress proxy via the " +
        "LLMSWITCH_DDG_PROXY env var (http(s):// proxy URL)."
      );
    }
    if (typeof parsed.type === "string") return `DuckDuckGo AI Chat error: ${parsed.type}`;
  } catch {
    /* not JSON — fall through */
  }
  if (status === 418) {
    return (
      "DuckDuckGo AI Chat answered HTTP 418 (anti-bot challenge) — anonymous access is blocked " +
      "from this IP; set LLMSWITCH_DDG_PROXY to a clean egress proxy to route around it."
    );
  }
  return `DuckDuckGo AI Chat upstream ${status}: ${bodyText.slice(0, 200)}`;
}

/**
 * Optional egress proxy for Duck.ai calls only (LLMSWITCH_DDG_PROXY, a full
 * http(s):// proxy URL). Duck.ai 418s datacenter IPs even with a solved
 * challenge — the only way around it is a clean egress IP. Unset (the
 * default) means direct egress. An invalid value fails fast with a clear
 * config error instead of a cryptic upstream failure.
 *
 * Proxied calls go through undici's OWN fetch (not the global one): the
 * production image runs Node 22 (bundled undici 6) while this package ships
 * undici 7, and passing a foreign-major dispatcher to the global fetch is
 * fragile (it threw `invalid onRequestStart` on Node 24 with undici 8).
 * undiciFetch + its own ProxyAgent is version-consistent by construction.
 */
export function ddgProxyDispatcher(): ProxyAgent | undefined {
  const raw = (process.env.LLMSWITCH_DDG_PROXY ?? "").trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`LLMSWITCH_DDG_PROXY is set but not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`LLMSWITCH_DDG_PROXY must be an http(s):// proxy URL, got: ${raw}`);
  }
  return new ProxyAgent(url.toString());
}

/** Minimal fetch shape the executor needs (string URL + init). */
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Catalog model id that routes to Duck.ai image generation. */
export const DDG_IMAGE_MODEL = "duck-image";
/** The chat model the real duck.ai client delegates image generation to. */
const DDG_IMAGE_ORCHESTRATOR = "gpt-6-luna";

interface DdgSession {
  vqd4: string | null;
  solvedHash1: string | null;
  feVersion: string;
  fetchFn: FetchLike;
  cookieHeader: () => string;
}

/**
 * Duck.ai session setup shared by chat and image generation: homepage
 * warm-up (seed cookies + live x-fe-version), the /status token fetch,
 * and the anti-bot challenge solve. Only the SOLVED payload is kept.
 */
async function openDdgSession(
  base: string,
  fetchFn: typeof fetch,
  ctrl: AbortController,
  solve: DdgChallengeSolver,
): Promise<DdgSession> {
  const jar = new Map<string, string>();
  // Fail fast on a misconfigured proxy (throws before any upstream call).
  // When a proxy is set, all Duck.ai calls go through undici's own fetch
  // with the ProxyAgent (see ddgProxyDispatcher); otherwise the injected
  // fetch is used unchanged (keeps the unit-test seams working).
  const dispatcher = ddgProxyDispatcher();
  const doFetch: FetchLike = dispatcher
    ? ((url, init) =>
        undiciFetch(
          url,
          { ...(init ?? {}), dispatcher } as Parameters<typeof undiciFetch>[1],
        ) as unknown as Promise<Response>)
    : (url, init) => fetchFn(url, init);
  const harvest = (res: Response) => {
    try {
      for (const sc of res.headers.getSetCookie()) {
        const pair = sc.split(";")[0];
        const eq = pair.indexOf("=");
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    } catch {
      /* older runtimes without getSetCookie */
    }
  };
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  let feVersion = DEFAULT_FE_VERSION;
  let bundlePath: string | null = null;
  try {
    const home = await doFetch(`${base}/`, { headers: { ...BROWSER_HEADERS }, signal: ctrl.signal });
    harvest(home);
    const html = await home.text().catch(() => "");
    feVersion = extractDuckAiFeVersion(html) ?? feVersion;
    bundlePath = extractDuckAiBundlePath(html);
  } catch {
    /* warm-up is best-effort */
  }
  const statusRes = await doFetch(`${base}/duckchat/v1/status`, {
    method: "GET",
    headers: {
      ...BROWSER_HEADERS,
      "x-vqd-accept": "1",
      "cache-control": "no-store",
      ...(jar.size ? { cookie: cookieHeader() } : {}),
    },
    signal: ctrl.signal,
  });
  harvest(statusRes);
  if (!statusRes.ok) {
    const text = await statusRes.text().catch(() => "");
    throw new UpstreamError(
      statusRes.status === 429 || statusRes.status === 418 ? "rate_limited" : "server_error",
      statusRes.status,
      ddgErrorMessage(statusRes.status, text),
    );
  }
  const vqd4 = statusRes.headers.get("x-vqd-4");
  const vqdHash1 = statusRes.headers.get("x-vqd-hash-1");
  let solvedHash1: string | null = null;
  if (vqdHash1) {
    try {
      // Pass the live bundle path so meta.stack points at the bundle the
      // site actually serves today (the solver's unhashed default is stale).
      solvedHash1 = await solve(vqdHash1, bundlePath ? { bundlePath } : undefined);
    } catch (err) {
      throw new UpstreamError(
        "server_error",
        418,
        `DuckDuckGo challenge solve failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!vqd4 && !solvedHash1) {
    throw new UpstreamError(
      "server_error",
      statusRes.status,
      "DuckDuckGo AI Chat status response carried no VQD session token — anonymous session refused (anti-bot?).",
    );
  }
  return { vqd4, solvedHash1, feVersion, fetchFn: doFetch, cookieHeader };
}

function ddgChatHeaders(session: DdgSession): Record<string, string> {
  return {
    ...BROWSER_HEADERS,
    accept: "text/event-stream",
    "content-type": "application/json",
    ...(session.vqd4 ? { "x-vqd-4": session.vqd4 } : {}),
    ...(session.solvedHash1 ? { "x-vqd-hash-1": session.solvedHash1 } : {}),
    "x-fe-signals": makeDuckDuckGoFeSignals(),
    "x-fe-version": session.feVersion,
    "x-ddg-journey-id": randomUUID().replaceAll("-", ""),
    ...(session.cookieHeader() ? { cookie: session.cookieHeader() } : {}),
  };
}

function sniffImageMime(b64: string): string {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("iVBOR")) return "image/png";
  if (b64.startsWith("UklGR")) return "image/webp";
  return "image/jpeg";
}

/**
 * Generate one image through Duck.ai's anonymous flow: a chat turn with
 * `canDelegateImageGeneration` — the orchestrator model invokes its
 * GenerateImage tool and the SSE stream carries the picture as base64
 * in `generate-image` ui-component events (a partial preview first,
 * then the final `status: "success"` payload).
 */
export async function executeDuckDuckGoImage(
  provider: ResolvedProvider,
  prompt: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 150_000,
  solve: DdgChallengeSolver = defaultSolver,
): Promise<{ b64: string; mime: string }> {
  const base = provider.baseUrl.replace(/\/$/, "");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const session = await openDdgSession(base, fetchFn, ctrl, solve);
    const payload = {
      model: DDG_IMAGE_ORCHESTRATOR,
      metadata: {
        toolChoice: { NewsSearch: false, VideosSearch: false, LocalSearch: false, WeatherForecast: false },
      },
      messages: [{ role: "user", content: prompt }],
      canUseTools: true,
      reasoningEffort: "none",
      canUseApproxLocation: null,
      canDelegateImageGeneration: true,
      durableStream: durableStream(),
    };
    const chatRes = await session.fetchFn(`${base}/duckchat/v1/chat`, {
      method: "POST",
      headers: ddgChatHeaders(session),
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!chatRes.ok) {
      const text = await chatRes.text().catch(() => "");
      throw new UpstreamError(
        chatRes.status === 429 || chatRes.status === 418 ? "rate_limited" : "server_error",
        chatRes.status,
        ddgErrorMessage(chatRes.status, text),
      );
    }
    const raw = await chatRes.text();
    let successB64: string | null = null;
    let lastB64: string | null = null;
    const textFrags: string[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(data) as Record<string, unknown>;
      } catch {
        continue; // [PING], [CHAT_TITLE:...] and friends are not JSON
      }
      const frag = fragmentText(rec);
      if (frag) textFrags.push(frag);
      if (rec.name === "generate-image") {
        const d = rec.data as { b64Image?: unknown; status?: unknown } | undefined;
        if (typeof d?.b64Image === "string" && d.b64Image) {
          lastB64 = d.b64Image;
          if (d.status === "success") successB64 = d.b64Image;
        }
      }
    }
    const b64 = successB64 ?? lastB64;
    if (!b64) {
      const said = textFrags.join("").trim();
      throw new UpstreamError(
        "server_error",
        502,
        `duck.ai did not generate an image${said ? ` — it replied: ${said.slice(0, 240)}` : ""}`,
      );
    }
    return { b64, mime: sniffImageMime(b64) };
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError("server_error", 0, `duckduckgo network error: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute one chat against Duck.ai's anonymous endpoint.
 * `fetchFn` is injectable for tests, mirroring executeProvider.
 */
export async function executeDuckDuckGoChat(
  provider: ResolvedProvider,
  model: string,
  body: ChatCompletionRequest,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 120_000,
  solve: DdgChallengeSolver = defaultSolver,
): Promise<ExecuteResult> {
  const started = Date.now();
  const base = provider.baseUrl.replace(/\/$/, "");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // The image model rides the same session flow; the picture comes
    // back as a markdown data URL in the chat reply.
    if (model === DDG_IMAGE_MODEL) {
      const prompt = contentText([...body.messages].reverse().find((m) => m.role === "user")?.content);
      const img = await executeDuckDuckGoImage(provider, prompt, fetchFn, timeoutMs, solve);
      const promptTokens = estimateTextTokens(prompt);
      const response: ChatCompletionResponse = {
        id: "chatcmpl-ddg",
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: `![generated image](data:${img.mime};base64,${img.b64})` },
            finish_reason: "stop",
          },
        ],
        // Web UI reports no token counts — estimate the prompt locally
        // (never a silent 0/0); images have no text completion.
        usage: { prompt_tokens: promptTokens, completion_tokens: 0, total_tokens: promptTokens },
      };
      return { response, providerId: provider.id, model, latencyMs: Date.now() - started, quota: null, usageEstimated: true };
    }

    const session = await openDdgSession(base, fetchFn, ctrl, solve);

    // 2) chat
    const wireModel = MODEL_ALIASES[model] ?? model;
    const payload = {
      model: wireModel,
      metadata: {
        toolChoice: { NewsSearch: false, VideosSearch: false, LocalSearch: false, WeatherForecast: false },
      },
      messages: normalizeMessages(body.messages),
      canUseTools: false,
      ...(reasoningEffort(wireModel) ? { reasoningEffort: reasoningEffort(wireModel) } : {}),
      canUseApproxLocation: null,
      canDelegateImageGeneration: null,
      durableStream: durableStream(),
    };
    const chatRes = await session.fetchFn(`${base}/duckchat/v1/chat`, {
      method: "POST",
      headers: ddgChatHeaders(session),
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!chatRes.ok) {
      const text = await chatRes.text().catch(() => "");
      throw new UpstreamError(
        chatRes.status === 429 || chatRes.status === 418 ? "rate_limited" : "server_error",
        chatRes.status,
        ddgErrorMessage(chatRes.status, text),
      );
    }

    const raw = await chatRes.text();
    const fragments: string[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const data = t.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const frag = fragmentText(JSON.parse(data));
        if (frag) fragments.push(frag);
      } catch {
        /* ignore malformed SSE lines */
      }
    }
    const latencyMs = Date.now() - started;
    const fullText = fragments.join("");

    if (body.stream === true) {
      const gen = (async function* () {
        for (const frag of fragments) {
          yield {
            id: "chatcmpl-ddg",
            object: "chat.completion.chunk",
            model,
            choices: [{ index: 0, delta: { content: frag }, finish_reason: null }],
          };
        }
        yield {
          id: "chatcmpl-ddg",
          object: "chat.completion.chunk",
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
      })();
      return { stream: gen, providerId: provider.id, model, latencyMs, quota: null };
    }

    const promptTokens = estimatePromptTokens(body.messages);
    const completionTokens = estimateTextTokens(fullText);
    const response: ChatCompletionResponse = {
      id: "chatcmpl-ddg",
      model,
      choices: [
        { index: 0, message: { role: "assistant", content: fullText }, finish_reason: "stop" },
      ],
      // DuckDuckGo's web UI reports no token counts — estimate locally
      // (never a silent 0/0).
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    };
    return { response, providerId: provider.id, model, latencyMs, quota: null, usageEstimated: true };
  } catch (err) {
    if (err instanceof UpstreamError) throw err;
    throw new UpstreamError("server_error", 0, `duckduckgo network error: ${(err as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}
