import express, { type Request, type Response, type Express } from "express";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { chatToResponses, responsesToChat, ResponsesStreamTranslator } from "./responses.js";
import {
  beginSseResponse,
  safeStreamEnd,
  safeStreamWrite,
  sendTerminalRouteError,
  startSseHeartbeat,
  terminalErrorMiddleware,
} from "./streamResponse.js";
import { resolveStreamIdleTimeoutMs } from "../executor/idleTimeout.js";
import { fetchPageText, mapSiteLinks, webSearch } from "../search/index.js";
import { RoutingEventLog } from "../router/events.js";
import { antigravityAccountQuotas } from "../quota/antigravityQuota.js";
import { oauthAccountQuotas } from "../quota/oauthQuota.js";
import { AUTO_TEMPLATES, autoTemplate, buildAutoTargets } from "../combos/autoCatalog.js";
import type { Alerter } from "../alerts/index.js";
import { costUsd, priceInfo, pricingCatalog, setPriceOverrides } from "../billing/prices.js";
import type { PromptCache } from "../cache/index.js";
import { compressText, isCompressionMode } from "../compression/index.js";
import type { Inspector } from "../inspect/index.js";
import { replayEntry } from "../inspect/index.js";
import { truncateMessages } from "../inspect/index.js";
import { redactEnabled, redactPii } from "../privacy/redact.js";
import { randomUUID } from "node:crypto";
import { fanout, displayText } from "../playground/index.js";
import {
  mintMuseApiKey,
  pollMuseDeviceToken,
  readMuseCodeSession,
  requestMuseDeviceCode,
  saveMuseCodeSession,
} from "../oauth/museCodeDevice.js";
import { SkillRegistry } from "../skills/index.js";
import { runCombo, validateCombo, validateAnyCombo, type Combo } from "../combos/index.js";
import { anthropicHeaders, fromAnthropicRequest, toAnthropicResponse, toAnthropicStopReason } from "../translator/anthropic.js";
import { createOpenAIStreamNormalizer, normalizeChatResponse } from "../translator/openaiCompat.js";
import { WEBCHAT_PROVIDER_IDS, WEBCHAT_IMAGE_PROVIDER_IDS, executeWebChatImage } from "../executor/webchat.js";
import { executeDuckDuckGoImage } from "../executor/duckduckgo.js";
import { executeAntigravityImageEdit } from "../executor/antigravity.js";
import {
  CODEX_MODELS_URL,
  CODEX_ORIGINATOR,
  codexClientVersion,
  codexTestError,
  parseCodexModelsPayload,
  resolveCodexCreds,
  type CodexCreds,
} from "../executor/codexOAuth.js";
import { classifyError, classifyStatus, isModelLimit, isVisionNotSupported, UpstreamError } from "../router/errors.js";
import {
  estimatePromptTokens,
  reasoningTokensOfResponse,
  resolveStreamUsage,
  type ResolvedStreamUsage,
} from "../usage/estimate.js";
import type { AppConfig } from "../config.js";
import { contentText, type ResolvedProvider } from "../providers/types.js";
import {
  CUSTOM_PROVIDERS_SETTING,
  customEnvKey,
  parseCustomProviders,
  validateCustomProvider,
  type CustomProviderRecord,
} from "../providers/custom.js";
import { discoverCustomModels, validateDiscoverInput } from "../providers/customDiscover.js";
import {
  MODEL_SETTINGS_SETTING,
  hasModelSettings,
  modelSettingsKey,
  parseModelSettings,
  validateModelSettings,
  type ModelSettings,
} from "../providers/modelSettings.js";
import { createRouter, type Router } from "../router/index.js";
import { getCoreVersion } from "../version.js";
import {
  availableResults,
  buildTranscript,
  parseSafeguardsRequest,
  resolveClassifierModel,
  resolveClassifierTimeoutMs,
  runSafeguardsClassifier,
  unsupportedResults,
  validateSafeguardResults,
  type PendingToolCall,
  type SafeguardResult,
  type SafeguardsRequest,
  type ToolUseVerdict,
} from "../safeguards/index.js";
import { isStrategyName, type StrategyName } from "../router/strategies.js";
import type { Store } from "../store/db.js";
import { registerMitmRoutes } from "../mitm/routes.js";
import { registerAntigravityOAuthRoutes } from "../oauth/antigravity.js";
import { CLAUDE_OAUTH_FLOW, CODEX_OAUTH_FLOW, registerProviderOAuthRoutes } from "../oauth/providerOAuth.js";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** OpenAI multimodal content parts (vision requests). */
const ContentPart = z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({
    type: z.literal("image_url"),
    image_url: z.object({ url: z.string().min(1), detail: z.string().optional() }),
  }),
]);

const ChatMessageBody = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  // Plain text OR an array of text/image parts (multimodal). Arrays used
  // to die here with "expected string, received array" — the schema was
  // the vision blocker; wire translators now convert parts natively.
  content: z.union([z.string(), z.array(ContentPart), z.null()]),
  // Tool linkage is part of the conversation, not noise to strip:
  // translators map these to native function-call formats per wire.
  tool_calls: z
    .array(
      z.object({
        id: z.string().optional(),
        type: z.string().optional(),
        function: z
          .object({ name: z.string(), arguments: z.string().optional() })
          .optional(),
      }),
    )
    .optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
});

const ChatBody = z.object({
  model: z.string().min(1),
  messages: z.array(ChatMessageBody).min(1),
  max_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  stream: z.boolean().optional(),
  tools: z
    .array(
      z.object({
        type: z.literal("function"),
        function: z.object({
          name: z.string(),
          description: z.string().optional(),
          parameters: z.unknown().optional(),
        }),
      }),
    )
    .optional(),
  tool_choice: z.unknown().optional(),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
});

/** Parse the provider ids the router attempted from its
 * "all providers failed (tried: a, b)" message. */
function attemptedProviders(message: string): string[] {
  const m = message.match(/\(tried: ([^)]*)\)/);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((s) => s.trim().replace(/\s*\(breaker open\)$/, ""))
    .filter(Boolean);
}

/** Error-row attribution for a failed route call: the first provider the
 * router actually tried ("-" when nothing was attempted, e.g. no
 * providers connected), the model the client asked for, and a failure
 * class for the usage_log.error_kind column. The router wraps the last
 * upstream failure in a plain Error, so classifyError() alone would
 * say "unknown" — the wrapped message still carries the upstream
 * status (`upstream 410 Gone`), which classifies the same way. */
function failedAttempt(
  err: unknown,
  requestedModel: string,
): { provider: string; model: string; errorKind: string } {
  const message = err instanceof Error ? err.message : String(err);
  const tried = attemptedProviders(message);
  if (isVisionNotSupported(err)) {
    return { provider: tried[0] ?? "-", model: requestedModel, errorKind: "vision_not_supported" };
  }
  if (isModelLimit(err)) {
    return { provider: tried[0] ?? "-", model: requestedModel, errorKind: "model_limit_exceeded" };
  }
  if (/no providers connected/.test(message)) {
    return { provider: "-", model: requestedModel, errorKind: "no_providers" };
  }
  let kind = classifyError(err);
  if (kind === "unknown") {
    const statusMatch = message.match(/upstream (\d{3})\b/);
    if (statusMatch) kind = classifyStatus(Number(statusMatch[1]));
  }
  return { provider: tried[0] ?? "-", model: requestedModel, errorKind: kind };
}

export interface RouteDeps {
  config: AppConfig;
  providers: ResolvedProvider[];
  store: Store;
  router: Router;
  cache: PromptCache;
  semantic?: import("../cache/semantic.js").SemanticCache;
  alerter: Alerter;
  inspector: Inspector;
  routingLog: RoutingEventLog;
  /** Outbound fetch (Google OAuth etc.). Defaults to global fetch; tests inject a mock. */
  fetchFn?: typeof fetch;
  /** Dashboard login sessions — used to gate the /proxy login window. */
  dashboardSessions?: { valid: (token: string | undefined | null) => boolean };
  /** Re-resolve connected providers after credential changes (OAuth connect, key add…). */
  refreshProviders?: () => void;
  /** Full provider registry (catalog pages). */
  registry?: import("../providers/registry.js").ProviderRegistry;
}

export function registerRoutes(app: Express, deps: RouteDeps): void {
  const { config, providers, store, router, cache, alerter, inspector, routingLog } = deps;

  // ---- Runtime settings overrides (dashboard-editable; env vars are the defaults) ----
  function effStrategy(): StrategyName {
    const o = store.getSetting("strategy");
    return o && isStrategyName(o) ? o : config.strategy;
  }
  function effPiiRedact(): boolean {
    const o = store.getSetting("pii_redact");
    if (o === "0") return false;
    if (o === "1") return true;
    return redactEnabled();
  }
  function effBudgetAction(): string {
    return (store.getSetting("budget_action") ?? process.env.BUDGET_ACTION ?? "warn").toLowerCase();
  }
  function effCompressionDefault(): string | undefined {
    const o = store.getSetting("compression_default");
    return o && isCompressionMode(o) ? o : undefined;
  }

  // ---- Claude Code safeguards (Auto Mode server-side review) ----
  function effSafeguardsClassifierModel(): string {
    const db = store.getSetting("safeguards_classifier_model");
    if (db != null && db.trim() !== "") return db;
    return process.env.LLMSWITCH_SAFEGUARDS_CLASSIFIER_MODEL ?? "auto";
  }
  /** Streaming upstream IDLE timeout (dashboard > env > 300s default). */
  function effStreamIdleTimeoutMs(): number {
    return resolveStreamIdleTimeoutMs(
      store.getSetting("stream_idle_timeout_ms"),
      process.env.LLMSWITCH_STREAM_IDLE_TIMEOUT_MS,
    );
  }
  /** SSE heartbeat cadence; env override exists for tests/tuning. */
  function effSseHeartbeatMs(): number {
    const n = Number(process.env.LLMSWITCH_SSE_HEARTBEAT_MS);
    return Number.isFinite(n) && n >= 10 ? Math.floor(n) : 15_000;
  }
  function effSafeguardsTimeoutMs(): number {
    return resolveClassifierTimeoutMs(
      store.getSetting("safeguards_classifier_timeout_ms"),
      process.env.LLMSWITCH_SAFEGUARDS_CLASSIFIER_TIMEOUT_MS,
    );
  }

  function unavailableResults(pending: PendingToolCall[]): SafeguardResult[] {
    const verdicts: Record<string, ToolUseVerdict> = {};
    for (const call of pending) verdicts[call.id] = { type: "unavailable", reason: "error" };
    return availableResults(verdicts);
  }

  /**
   * Produce safeguard_results for one /v1/messages response. Native
   * Anthropic verdicts are preserved and skip the classifier; every
   * other upstream gets real gateway-classifier verdicts. Failures map
   * to unavailable/unsupported — never a faked not_flagged, and a
   * logging failure never breaks the response (v0.1.6 contract).
   */
  async function evaluateSafeguards(args: {
    request: SafeguardsRequest;
    originalBody: Record<string, unknown>;
    pending: PendingToolCall[];
    requestedModel: string;
    keyId: string | null;
    strategy: StrategyName;
    nativeResults?: unknown;
    onWait?: () => void;
  }): Promise<SafeguardResult[]> {
    const native = validateSafeguardResults(args.nativeResults);
    if (native) return native;
    const resolution = resolveClassifierModel(
      effSafeguardsClassifierModel(),
      providers,
      args.requestedModel,
      store.listCombos().filter((c) => c.enabled !== false).map((c) => c.name),
    );
    if (resolution.kind === "unsupported") return unsupportedResults();
    if (args.pending.length === 0) return availableResults({});

    const verdicts: Record<string, ToolUseVerdict> = {};
    const toClassify: PendingToolCall[] = [];
    for (const call of args.pending) {
      if (call.truncated) {
        verdicts[call.id] = { type: "unavailable", reason: "truncated" };
      } else if (JSON.stringify(call.input ?? {}).length > 8000) {
        verdicts[call.id] = { type: "unavailable", reason: "input_too_long" };
      } else {
        toClassify.push(call);
      }
    }
    if (toClassify.length === 0) return availableResults(verdicts);

    args.onWait?.();
    const classifierModel = resolution.model;
    const startedClassifier = Date.now();
    const outcome = await runSafeguardsClassifier({
      route: (body, opts) =>
        router.route(body, {
          strategy: args.strategy,
          bypassCache: opts.bypassCache,
          timeoutMs: opts.timeoutMs,
          cacheNamespace: args.keyId ?? "",
        }),
      model: classifierModel,
      context: args.request.context,
      transcript: buildTranscript(args.originalBody),
      pending: toClassify,
      timeoutMs: effSafeguardsTimeoutMs(),
    });
    Object.assign(verdicts, outcome.verdicts);

    // Separate usage row under the same gateway key + inspector entry.
    try {
      const elapsed = Date.now() - startedClassifier;
      if (outcome.usage) {
        const cost = costUsd(
          outcome.usage.providerId,
          outcome.usage.model,
          outcome.usage.promptTokens,
          outcome.usage.completionTokens,
        );
        store.logUsage({
          keyId: args.keyId, provider: outcome.usage.providerId, model: outcome.usage.model,
          accountId: outcome.usage.accountId,
          requestedModel: classifierModel,
          promptTokens: outcome.usage.promptTokens,
          completionTokens: outcome.usage.completionTokens,
          latencyMs: outcome.usage.latencyMs, status: "ok", costUsd: cost,
          cached: false, usageEstimated: outcome.usage.usageEstimated,
        });
        inspector.record({
          keyId: args.keyId, provider: outcome.usage.providerId,
          accountId: outcome.usage.accountId, model: outcome.usage.model,
          strategy: args.strategy, status: "ok",
          latencyMs: outcome.usage.latencyMs, cached: false,
          promptTokens: outcome.usage.promptTokens,
          completionTokens: outcome.usage.completionTokens, costUsd: cost,
          request: truncateMessages(outcome.requestBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: `[safeguards classifier] ${JSON.stringify(outcome.verdicts).slice(0, 400)}`,
          fullBody: outcome.requestBody,
        });
      } else {
        const prefix = classifierModel.includes(":") ? classifierModel.split(":")[0]! : "-";
        store.logUsage({
          keyId: args.keyId,
          provider: providers.some((p) => p.id === prefix) ? prefix : "-",
          model: classifierModel, requestedModel: classifierModel,
          promptTokens: 0, completionTokens: 0, latencyMs: elapsed,
          status: "error", errorKind: outcome.failure ?? "error",
        });
        inspector.record({
          keyId: args.keyId,
          provider: providers.some((p) => p.id === prefix) ? prefix : "-",
          accountId: null, model: classifierModel,
          strategy: args.strategy, status: "error",
          latencyMs: elapsed, cached: false,
          promptTokens: 0, completionTokens: 0, costUsd: 0,
          request: truncateMessages(outcome.requestBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: `[safeguards classifier] ${outcome.failure ?? "error"}: ${(outcome.errorMessage ?? "").slice(0, 300)}`,
          fullBody: outcome.requestBody,
        });
      }
    } catch {
      /* logging must never break the response */
    }
    return availableResults(verdicts);
  }

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ status: "ok", version: getCoreVersion(), providers: providers.map((p) => p.id) });
  });

  // OpenAI-compatible model list
  app.get("/v1/models", (_req: Request, res: Response) => {
    const comboModels = store
      .listCombos()
      .filter((c) => (c.kind === "router" || c.targets) && c.enabled !== false)
      .map((c) => ({
        id: c.name,
        object: "model",
        owned_by: "llmswitch-combo",
        ...(c.config?.contextLength ? { context_length: c.config.contextLength } : {}),
      }));
    const autoModels = AUTO_TEMPLATES.map((t) => ({
      id: t.id,
      object: "model",
      owned_by: "llmswitch-auto",
    }));
    const allModelSettings = parseModelSettings(store.getSetting(MODEL_SETTINGS_SETTING));
    const data = [
      { id: "auto", object: "model", owned_by: "llmswitch" },
      ...autoModels,
      ...comboModels,
      ...providers.flatMap((p) =>
        p.models.map((m) => {
          const s = allModelSettings[modelSettingsKey(p.id, m)];
          const ctx = s?.contextWindow ?? p.contextWindow;
          return {
            id: `${p.id}:${m}`,
            object: "model",
            owned_by: p.id,
            ...(ctx ? { context_length: ctx } : {}),
            ...(s?.maxInputTokens ? { max_input_tokens: s.maxInputTokens } : {}),
            ...(s?.maxOutputTokens ? { max_output_tokens: s.maxOutputTokens } : {}),
          };
        }),
      ),
    ];
    res.json({ object: "list", data });
  });

  // OpenAI-compatible chat completions
  app.post("/v1/chat/completions", async (req: Request, res: Response) => {
    const started = Date.now();
    const parsed = ChatBody.safeParse(req.body);
    if (!parsed.success) {
      // Rejected rows count as requests but not as upstream errors (F7).
      const reqModel = typeof (req.body as Record<string, unknown> | null)?.model === "string"
        ? String((req.body as Record<string, unknown>).model)
        : "-";
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: "-",
        model: reqModel,
        requestedModel: reqModel,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        status: "rejected",
        errorKind: "bad_request",
      });
      res.status(400).json({ error: { message: parsed.error.message, type: "bad_request" } });
      return;
    }
    let body = parsed.data;

    let strategy: StrategyName = effStrategy();
    const h = req.header("x-llmswitch-strategy");
    if (isStrategyName(h)) strategy = h;
    const sessionId = req.header("x-llmswitch-session") || undefined;
    const bypassCache = req.header("x-llmswitch-cache") === "off";
    const compressHeader = req.header("x-llmswitch-compress") ?? effCompressionDefault();

    // ---- budget enforcement (per key, calendar month) ----
    if (req.apiKey?.budgetUsd != null) {
      const spent = store.monthSpend(req.apiKey.id);
      if (spent >= req.apiKey.budgetUsd) {
        const action = effBudgetAction();
        if (action === "block") {
          store.logUsage({
            keyId: req.apiKey?.id ?? null,
            provider: "-",
            model: body.model,
            requestedModel: body.model,
            promptTokens: 0,
            completionTokens: 0,
            latencyMs: Date.now() - started,
            status: "rejected",
            errorKind: "budget_exceeded",
          });
          res.status(402).json({
            error: {
              message: `monthly budget $${req.apiKey.budgetUsd} exceeded (spent $${spent.toFixed(4)})`,
              type: "budget_exceeded",
            },
          });
          return;
        }
        res.setHeader("x-llmswitch-budget-warning", `spent $${spent.toFixed(4)} of $${req.apiKey.budgetUsd}`);
      }
    }
    // ---- global monthly budget cap (dashboard Settings) ----
    const gcap = parseFloat(store.getSetting("global_budget_usd") ?? "");
    if (Number.isFinite(gcap) && gcap > 0) {
      const gspent = store.totalMonthSpend();
      if (gspent >= gcap) {
        const gaction = effBudgetAction();
        if (gaction === "block") {
          store.logUsage({
            keyId: req.apiKey?.id ?? null,
            provider: "-",
            model: body.model,
            requestedModel: body.model,
            promptTokens: 0,
            completionTokens: 0,
            latencyMs: Date.now() - started,
            status: "rejected",
            errorKind: "budget_exceeded",
          });
          res.status(402).json({
            error: {
              message: `global monthly budget $${gcap} exceeded (spent $${gspent.toFixed(4)})`,
              type: "budget_exceeded",
            },
          });
          return;
        }
        res.setHeader("x-llmswitch-global-budget-warning", `spent $${gspent.toFixed(4)} of $${gcap}`);
      }
    }
    if (isCompressionMode(compressHeader)) {
      body = {
        ...body,
        messages: body.messages.map((m) => {
          if (m.role !== "user" || !m.content) return m;
          if (typeof m.content === "string") {
            return { ...m, content: compressText(m.content, compressHeader).text };
          }
          // Multimodal: compress the text parts only — image parts are
          // not text and pass through untouched.
          return {
            ...m,
            content: m.content.map((p) =>
              p.type === "text" ? { ...p, text: compressText(p.text, compressHeader).text } : p,
            ),
          };
        }),
      };
    }

    try {
      const onEvent = (e: { type: string; providerId?: string; kind?: string; consecutiveFailures?: number }) => {
        if (e.type === "provider_failed" || e.type === "provider_recovered") {
          routingLog.record({
            type: e.type,
            providerId: e.providerId,
            strategy,
            kind: e.kind,
            consecutiveFailures: e.consecutiveFailures,
          });
        }
        if (e.type === "provider_failed" && (e.consecutiveFailures ?? 0) >= 3) {
          void alerter.send(
            {
              type: "provider_down",
              severity: "critical",
              message: `Provider ${e.providerId} failing (${e.consecutiveFailures}x): ${e.kind}`,
              data: { providerId: e.providerId, kind: e.kind },
            },
            `down:${e.providerId}`,
          );
        }
      };
      const result = await router.route(body, {
        strategy,
        sessionId,
        bypassCache,
        onEvent,
        cacheNamespace: req.apiKey?.id ?? "",
        ...(body.stream === true ? { timeoutMs: effStreamIdleTimeoutMs() } : {}),
      });
      routingLog.record({
        type: "routed",
        providerId: result.providerId,
        strategy,
        model: result.model,
        latencyMs: result.latencyMs,
        cached: result.cached === true,
      });

      if (result.stream) {
        beginSseResponse(res);
        const stopHeartbeat = startSseHeartbeat(res, "openai", effSseHeartbeatMs());
        // Capture the final usage chunk when the upstream sends one
        // (OpenAI wire with stream_options.include_usage, Anthropic
        // message_delta, Gemini usageMetadata). When it sends none,
        // resolveStreamUsage counts locally — a successful stream never
        // logs silent 0/0 (F1/F2). Stream latency is the TOTAL elapsed
        // time, not time-to-first-byte.
        let upstreamUsage: { prompt_tokens: number; completion_tokens: number; completion_tokens_details?: unknown } | null = null;
        let completionText = "";
        let reasoningText = "";
        const toolArgs: string[] = [];
        // Strict-client egress normalization (Antigravity invalid_union):
        // reasoning-only deltas get content:"", tool fragments are
        // completed, and the usage-only chunk we force upstream for
        // accounting is forwarded only if the client asked for it.
        // Accounting below still reads the RAW chunk.
        const egress = createOpenAIStreamNormalizer({
          model: result.model,
          includeUsage: body.stream_options?.include_usage === true,
        });
        for await (const chunk of result.stream) {
          const normalized = egress.push(chunk);
          if (normalized) safeStreamWrite(res, `data: ${JSON.stringify(normalized)}\n\n`);
          const c = chunk as {
            usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: unknown };
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          if (c.usage && (c.usage.prompt_tokens != null || c.usage.completion_tokens != null)) {
            upstreamUsage = {
              prompt_tokens: c.usage.prompt_tokens ?? 0,
              completion_tokens: c.usage.completion_tokens ?? 0,
              completion_tokens_details: c.usage.completion_tokens_details,
            };
          }
          const delta = c.choices?.[0]?.delta;
          if (typeof delta?.content === "string") completionText += delta.content;
          if (typeof delta?.reasoning_content === "string") reasoningText += delta.reasoning_content;
          else if (typeof delta?.reasoning === "string") reasoningText += delta.reasoning;
          for (const tc of delta?.tool_calls ?? []) {
            if (typeof tc.function?.arguments === "string") toolArgs.push(tc.function.arguments);
          }
        }
        stopHeartbeat();
        safeStreamWrite(res, "data: [DONE]\n\n");
        safeStreamEnd(res);
        const streamUsage: ResolvedStreamUsage = resolveStreamUsage({
          upstream: upstreamUsage,
          promptEstimate: estimatePromptTokens(body.messages, body.tools),
          completionText,
          toolArgsText: toolArgs.join(""),
          reasoningText,
        });
        const streamLatency = Date.now() - started;
        const streamCost = costUsd(
          result.providerId,
          result.model,
          streamUsage.promptTokens,
          streamUsage.completionTokens,
        );
        store.logUsage({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          requestedModel: body.model,
          promptTokens: streamUsage.promptTokens,
          completionTokens: streamUsage.completionTokens,
          reasoningTokens: streamUsage.reasoningTokens,
          latencyMs: streamLatency,
          status: "ok",
          costUsd: streamCost,
          cached: result.cached === true,
          usageEstimated: streamUsage.usageEstimated || result.usageEstimated === true,
        });
        inspector.record({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          strategy,
          status: "ok",
          latencyMs: streamLatency,
          cached: result.cached === true,
          promptTokens: streamUsage.promptTokens,
          completionTokens: streamUsage.completionTokens,
          costUsd: streamCost,
          request: truncateMessages(body.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: "[streamed]",
          fullBody: body,
        });
        return;
      }

      const r = result.response!;
      const cost = costUsd(result.providerId, result.model, r.usage.prompt_tokens, r.usage.completion_tokens);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        requestedModel: body.model,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        reasoningTokens: reasoningTokensOfResponse(r),
        latencyMs: result.latencyMs,
        status: "ok",
        costUsd: cost,
        cached: result.cached === true,
        usageEstimated: result.usageEstimated === true,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        strategy,
        status: "ok",
        latencyMs: result.latencyMs,
        cached: result.cached === true,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        costUsd: cost,
        request: truncateMessages(body.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(displayText(r.choices[0]?.message).text).text : displayText(r.choices[0]?.message).text).slice(0, 500),
        fullBody: body,
      });
      res.json({ ...normalizeChatResponse(r, result.model), provider: result.providerId, cached: result.cached === true || undefined });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const vision = isVisionNotSupported(err);
      const limit = isModelLimit(err);
      const status = vision || limit ? 400 : /no providers connected/.test(message) ? 503 : 502;
      const attempt = failedAttempt(err, body.model);
      const errLatency = Date.now() - started;
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        model: attempt.model,
        requestedModel: body.model,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: errLatency,
        status: "error",
        errorKind: attempt.errorKind,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        model: attempt.model,
        strategy,
        status: "error",
        latencyMs: errLatency,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: truncateMessages(body.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(message).text : message).slice(0, 500),
        fullBody: body,
      });
      sendTerminalRouteError(res, {
        status,
        body: { error: { message, type: vision ? "vision_not_supported" : limit ? "model_limit_exceeded" : "upstream_error" } },
        streamFormat: "openai",
        message,
        errorType: vision ? "vision_not_supported" : limit ? "model_limit_exceeded" : "upstream_error",
      });
    }
  });

  // ---- Anthropic Messages API (ingress: Claude Code / Anthropic SDK clients) ----
  app.post("/v1/messages", async (req: Request, res: Response) => {
    const started = Date.now();
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.model !== "string" || !body.model) {
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: "-", model: "-",
        promptTokens: 0, completionTokens: 0, latencyMs: Date.now() - started,
        status: "rejected", errorKind: "bad_request",
      });
      res.status(400).json({ type: "error", error: { type: "invalid_request_error", message: "model is required" } });
      return;
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: "-", model: String(body.model),
        requestedModel: String(body.model),
        promptTokens: 0, completionTokens: 0, latencyMs: Date.now() - started,
        status: "rejected", errorKind: "bad_request",
      });
      res.status(400).json({ type: "error", error: { type: "invalid_request_error", message: "messages is required" } });
      return;
    }
    const chatBody = fromAnthropicRequest(body);
    const strategy: StrategyName = effStrategy();
    const msgId = `msg_${randomBytes(12).toString("hex")}`;
    // Claude Code Auto Mode server-side review: parse the request pair
    // (safeguards field + anthropic-beta). Without it, behavior is
    // exactly as before — no field forwarded, no results added.
    const safeguardsRequest = parseSafeguardsRequest(body);
    try {
      const result = await router.route(chatBody, {
        strategy,
        cacheNamespace: req.apiKey?.id ?? "",
        ...(chatBody.stream === true ? { timeoutMs: effStreamIdleTimeoutMs() } : {}),
        ...(safeguardsRequest
          ? {
              safeguards: {
                field: body.safeguards,
                beta: req.header("anthropic-beta") ?? undefined,
              },
            }
          : {}),
      });
      if (result.stream) {
        beginSseResponse(res);
        const stopHeartbeat = startSseHeartbeat(res, "anthropic", effSseHeartbeatMs());
        const write = (type: string, data: unknown) =>
          safeStreamWrite(res, `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        // message_start carries locally-estimated input tokens (documented
        // as an estimate): the real input count only arrives with the
        // final message_delta, if the upstream sends one. Zeros here
        // used to make every streamed /v1/messages call log 0/0.
        const estInputTokens = estimatePromptTokens(chatBody.messages);
        write("message_start", {
          type: "message_start",
          message: {
            id: msgId, type: "message", role: "assistant", model: result.model,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: estInputTokens, output_tokens: 0 },
          },
        });
        write("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        // Content-block bookkeeping: text starts at index 0; each tool_use
        // takes 1+idx. A text delta arriving after a tool block started
        // (OpenAI never does this, but a non-conformant upstream might)
        // opens a fresh text block instead of writing to a stopped one.
        let textIndex = 0;
        let textOpen = true;
        let nextIndex = 1;
        const stopped = new Set<number>();
        const stopBlock = (index: number) => {
          if (stopped.has(index)) return;
          stopped.add(index);
          write("content_block_stop", { type: "content_block_stop", index });
        };
        const toolBlocks = new Map<number, { id: string; name: string; args: string }>();
        let nativeSafeguardResults: unknown;
        let stopReason = "end_turn";
        let sawFinish = false;
        let streamUsage: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: unknown } | null = null;
        let completionText = "";
        let reasoningText = "";
        const toolArgs: string[] = [];
        for await (const chunk of result.stream) {
          const c = chunk as {
            safeguard_results?: unknown;
            usage?: {
              prompt_tokens?: number;
              completion_tokens?: number;
              completion_tokens_details?: unknown;
            };
            choices?: Array<{
              delta?: {
                content?: string;
                reasoning_content?: string;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              finish_reason?: string | null;
            }>;
          };
          // Usage rides on a final chunk when the upstream sends it
          // (cached replays do; live OpenAI streams only with
          // stream_options.include_usage). When it sends none, the
          // local-count fallback below fills in real estimates — never
          // silent zeros on a successful stream (F1/F2).
          if (c.usage && typeof c.usage === "object") {
            streamUsage = c.usage;
          }
          if (c.safeguard_results !== undefined) {
            nativeSafeguardResults = c.safeguard_results;
          }
          const choice = c.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta;
          // NOTE: delta.reasoning_content is deliberately ignored here —
          // reasoning must never leak into a visible text block. It is
          // still counted (never surfaced) by the fallback below.
          if (typeof delta?.reasoning_content === "string") reasoningText += delta.reasoning_content;
          if (delta?.content) {
            completionText += delta.content;
            if (!textOpen) {
              textIndex = nextIndex++;
              write("content_block_start", { type: "content_block_start", index: textIndex, content_block: { type: "text", text: "" } });
              textOpen = true;
            }
            write("content_block_delta", { type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: delta.content } });
          }
          for (const tc of delta?.tool_calls ?? []) {
            const idx = typeof tc.index === "number" ? tc.index : 0;
            if (!toolBlocks.has(idx)) {
              if (textOpen) {
                stopBlock(textIndex);
                textOpen = false;
              }
              const id = tc.id ?? `toolu_${Date.now()}_${idx}`;
              const name = tc.function?.name ?? "";
              toolBlocks.set(idx, { id, name, args: "" });
              nextIndex = Math.max(nextIndex, 2 + idx);
              write("content_block_start", {
                type: "content_block_start",
                index: 1 + idx,
                content_block: {
                  type: "tool_use", id, name, input: {},
                  ...((tc as { thought_signature?: string }).thought_signature
                    ? { thought_signature: (tc as { thought_signature?: string }).thought_signature }
                    : {}),
                },
              });
            }
            const block = toolBlocks.get(idx)!;
            if (!block.name && tc.function?.name) block.name = tc.function.name;
            const args = tc.function?.arguments;
            if (args) {
              block.args += args;
              toolArgs.push(args);
              write("content_block_delta", {
                type: "content_block_delta",
                index: 1 + idx,
                delta: { type: "input_json_delta", partial_json: args },
              });
            }
          }
          // First terminal reason wins: Anthropic-native translators emit
          // finish on message_delta AND a bare message_stop — the second
          // must not overwrite tool_use with end_turn.
          if (choice.finish_reason && !sawFinish) {
            sawFinish = true;
            stopReason = toAnthropicStopReason(choice.finish_reason);
          }
        }
        // Close every block in index order (text may have reopened after tools).
        const allIndices = [...toolBlocks.keys()].map((i) => 1 + i);
        allIndices.push(textIndex);
        for (const index of [...new Set(allIndices)].sort((a, b) => a - b)) stopBlock(index);
        // Resolve final usage: real upstream numbers when sent, otherwise
        // local estimates from the prompt + streamed text (never 0/0).
        // The client gets the same numbers the log row gets (F2).
        const resolvedUsage: ResolvedStreamUsage = resolveStreamUsage({
          upstream: streamUsage,
          promptEstimate: estimatePromptTokens(chatBody.messages, chatBody.tools),
          completionText,
          toolArgsText: toolArgs.join(""),
          reasoningText,
        });
        // Hold ONLY the final message_delta/message_stop until
        // safeguards verdicts are ready; ping keepalives stop Claude
        // Code's idle timeout tripping on a slow classifier.
        let safeguardResults: SafeguardResult[] | undefined;
        if (safeguardsRequest) {
          const ordered = [...toolBlocks.entries()].sort((a, b) => a[0] - b[0]);
          const pending: PendingToolCall[] = ordered.map(([, block], i) => {
            let input: unknown = {};
            let invalidArgs = false;
            if (block.args.trim()) {
              try {
                input = JSON.parse(block.args);
              } catch {
                invalidArgs = true;
              }
            }
            return {
              id: block.id,
              name: block.name,
              input,
              truncated:
                invalidArgs ||
                (stopReason === "max_tokens" && i === ordered.length - 1),
            };
          });
          try {
            safeguardResults = await evaluateSafeguards({
              request: safeguardsRequest,
              originalBody: body,
              pending,
              requestedModel: String(body.model),
              keyId: req.apiKey?.id ?? null,
              strategy,
              nativeResults: nativeSafeguardResults,
              // Immediate ping; the stream heartbeat covers the wait.
              onWait: () => write("ping", { type: "ping" }),
            });
          } catch {
            safeguardResults = unavailableResults(pending);
          }
        }
        const messageDelta: Record<string, unknown> = {
          type: "message_delta",
          delta: {
            stop_reason: stopReason,
            stop_sequence: null,
            ...(safeguardResults ? { safeguard_results: safeguardResults } : {}),
          },
          usage: {
            input_tokens: resolvedUsage.promptTokens,
            output_tokens: resolvedUsage.completionTokens,
          },
        };
        write("message_delta", messageDelta);
        write("message_stop", { type: "message_stop" });
        stopHeartbeat();
        safeStreamEnd(res);
        const msgStreamLatency = Date.now() - started;
        const msgStreamCost = costUsd(
          result.providerId,
          result.model,
          resolvedUsage.promptTokens,
          resolvedUsage.completionTokens,
        );
        store.logUsage({
          keyId: req.apiKey?.id ?? null, provider: result.providerId, model: result.model,
          accountId: result.accountId ?? null,
          requestedModel: String(body.model),
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          reasoningTokens: resolvedUsage.reasoningTokens,
          latencyMs: msgStreamLatency, status: "ok", costUsd: msgStreamCost,
          cached: result.cached === true,
          usageEstimated: resolvedUsage.usageEstimated || result.usageEstimated === true,
        });
        inspector.record({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          strategy,
          status: "ok",
          latencyMs: msgStreamLatency,
          cached: result.cached === true,
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          costUsd: msgStreamCost,
          request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: "[streamed]",
          fullBody: chatBody,
        });
        return;
      }
      const r = result.response!;
      const cost = costUsd(result.providerId, result.model, r.usage.prompt_tokens, r.usage.completion_tokens);
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: result.providerId, model: result.model,
        accountId: result.accountId ?? null,
        requestedModel: String(body.model),
        promptTokens: r.usage.prompt_tokens, completionTokens: r.usage.completion_tokens,
        reasoningTokens: reasoningTokensOfResponse(r),
        latencyMs: result.latencyMs, status: "ok", costUsd: cost,
        cached: result.cached === true,
        usageEstimated: result.usageEstimated === true,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        strategy,
        status: "ok",
        latencyMs: result.latencyMs,
        cached: result.cached === true,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        costUsd: cost,
        request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(displayText(r.choices[0]?.message).text).text : displayText(r.choices[0]?.message).text).slice(0, 500),
        fullBody: chatBody,
      });
      const anthropicResponse = toAnthropicResponse(r, body.model);
      if (!safeguardsRequest) {
        res.json(anthropicResponse);
        return;
      }
      // Pending calls come from the exact blocks being returned, so
      // verdict IDs always match (including the emulated fallback).
      const returnedTools = (
        anthropicResponse.content as Array<Record<string, unknown>>
      ).filter((b) => b.type === "tool_use");
      const pending: PendingToolCall[] = returnedTools.map((b, i) => {
        const original = r.choices[0]?.message?.tool_calls?.find((tc) => tc.id === b.id);
        let invalidArgs = false;
        if (original?.function?.arguments?.trim()) {
          try {
            JSON.parse(original.function.arguments);
          } catch {
            invalidArgs = true;
          }
        }
        return {
          id: String(b.id),
          name: String(b.name ?? ""),
          input: b.input ?? {},
          truncated:
            invalidArgs ||
            (r.choices[0]?.finish_reason === "length" && i === returnedTools.length - 1),
        };
      });
      let safeguardResults: SafeguardResult[];
      try {
        safeguardResults = await evaluateSafeguards({
          request: safeguardsRequest,
          originalBody: body,
          pending,
          requestedModel: String(body.model),
          keyId: req.apiKey?.id ?? null,
          strategy,
          nativeResults: result.safeguardResults,
        });
      } catch {
        safeguardResults = unavailableResults(pending);
      }
      res.json({ ...anthropicResponse, safeguard_results: safeguardResults });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const vision = isVisionNotSupported(err);
      const limit = isModelLimit(err);
      const status = vision || limit ? 400 : /no providers connected/.test(message) ? 503 : 502;
      const attempt = failedAttempt(err, String(body.model));
      const errLatency = Date.now() - started;
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: attempt.provider, model: attempt.model,
        requestedModel: String(body.model),
        promptTokens: 0, completionTokens: 0, latencyMs: errLatency, status: "error",
        errorKind: attempt.errorKind,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        accountId: null,
        model: attempt.model,
        strategy,
        status: "error",
        latencyMs: errLatency,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(message).text : message).slice(0, 500),
        fullBody: chatBody,
      });
      sendTerminalRouteError(res, {
        status,
        body: { type: "error", error: { type: vision || limit ? "invalid_request_error" : "api_error", message } },
        streamFormat: "anthropic",
        message,
        errorType: vision || limit ? "invalid_request_error" : "api_error",
      });
    }
  });

  // ---- OpenAI Responses API ----
  app.post("/v1/responses", async (req: Request, res: Response) => {
    const started = Date.now();
    const model = typeof req.body?.model === "string" ? req.body.model : "";
    if (!model) {
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: "-", model: "-",
        promptTokens: 0, completionTokens: 0, latencyMs: Date.now() - started,
        status: "rejected", errorKind: "bad_request",
      });
      res.status(400).json({ error: { message: "model is required", type: "bad_request" } });
      return;
    }
    const chatBody = responsesToChat({
      model,
      input: req.body?.input,
      instructions: req.body?.instructions,
      max_output_tokens: req.body?.max_output_tokens,
      temperature: req.body?.temperature,
      top_p: req.body?.top_p,
      stream: req.body?.stream,
      tools: req.body?.tools,
      tool_choice: req.body?.tool_choice,
      parallel_tool_calls: req.body?.parallel_tool_calls,
    });
    const strategy: StrategyName = effStrategy();
    try {
      const result = await router.route(chatBody, {
        strategy,
        cacheNamespace: req.apiKey?.id ?? "",
        ...(chatBody.stream === true ? { timeoutMs: effStreamIdleTimeoutMs() } : {}),
      });
      if (result.stream) {
        const respId = `resp_${randomBytes(12).toString("hex")}`;
        beginSseResponse(res);
        const stopHeartbeat = startSseHeartbeat(res, "responses", effSseHeartbeatMs());
        const translator = new ResponsesStreamTranslator(respId, model);
        safeStreamWrite(res, translator.createdEvent());
        let upstreamUsage: { prompt_tokens: number; completion_tokens: number; completion_tokens_details?: unknown } | null = null;
        let completionText = "";
        let reasoningText = "";
        const toolArgs: string[] = [];
        for await (const chunk of result.stream) {
          const c = chunk as {
            usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: unknown };
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{ function?: { arguments?: string } }>;
              };
            }>;
          };
          if (c.usage && (c.usage.prompt_tokens != null || c.usage.completion_tokens != null)) {
            upstreamUsage = {
              prompt_tokens: c.usage.prompt_tokens ?? 0,
              completion_tokens: c.usage.completion_tokens ?? 0,
              completion_tokens_details: c.usage.completion_tokens_details,
            };
          }
          const delta = c.choices?.[0]?.delta;
          if (typeof delta?.content === "string") completionText += delta.content;
          if (typeof delta?.reasoning_content === "string") reasoningText += delta.reasoning_content;
          for (const tc of delta?.tool_calls ?? []) {
            if (typeof tc.function?.arguments === "string") toolArgs.push(tc.function.arguments);
          }
          if (delta && (delta.content || delta.tool_calls?.length)) {
            for (const ev of translator.pushDelta({
              content: delta.content,
              tool_calls: delta.tool_calls as Array<{
                index?: number; id?: string; type?: string;
                function?: { name?: string; arguments?: string };
              }>,
            })) {
              safeStreamWrite(res, ev);
            }
          }
        }
        const resolvedUsage: ResolvedStreamUsage = resolveStreamUsage({
          upstream: upstreamUsage,
          promptEstimate: estimatePromptTokens(chatBody.messages, chatBody.tools),
          completionText,
          toolArgsText: toolArgs.join(""),
          reasoningText,
        });
        stopHeartbeat();
        for (const ev of translator.finish({
          input_tokens: resolvedUsage.promptTokens,
          output_tokens: resolvedUsage.completionTokens,
        })) {
          safeStreamWrite(res, ev);
        }
        safeStreamEnd(res);
        const respStreamLatency = Date.now() - started;
        const respStreamCost = costUsd(
          result.providerId, result.model, resolvedUsage.promptTokens, resolvedUsage.completionTokens,
        );
        store.logUsage({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          requestedModel: model,
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          reasoningTokens: resolvedUsage.reasoningTokens,
          latencyMs: respStreamLatency,
          status: "ok",
          costUsd: respStreamCost,
          cached: result.cached === true,
          usageEstimated: resolvedUsage.usageEstimated || result.usageEstimated === true,
        });
        inspector.record({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          strategy,
          status: "ok",
          latencyMs: respStreamLatency,
          cached: result.cached === true,
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          costUsd: respStreamCost,
          request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: "[streamed]",
          fullBody: chatBody,
        });
        return;
      }
      const out = chatToResponses(result.response!, model);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        requestedModel: model,
        promptTokens: out.usage.input_tokens,
        completionTokens: out.usage.output_tokens,
        reasoningTokens: reasoningTokensOfResponse(result.response!),
        latencyMs: result.latencyMs,
        status: "ok",
        costUsd: costUsd(result.providerId, result.model, out.usage.input_tokens, out.usage.output_tokens),
        cached: result.cached === true,
        usageEstimated: result.usageEstimated === true,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        strategy,
        status: "ok",
        latencyMs: result.latencyMs,
        cached: result.cached === true,
        promptTokens: out.usage.input_tokens,
        completionTokens: out.usage.output_tokens,
        costUsd: costUsd(result.providerId, result.model, out.usage.input_tokens, out.usage.output_tokens),
        request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(displayText(result.response!.choices[0]?.message).text).text : displayText(result.response!.choices[0]?.message).text).slice(0, 500),
        fullBody: chatBody,
      });
      res.json(out);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const limit = isModelLimit(err);
      const status = limit ? 400 : /no providers connected/.test(message) ? 503 : 502;
      const attempt = failedAttempt(err, model);
      const errLatency = Date.now() - started;
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: attempt.provider, model: attempt.model,
        requestedModel: model,
        promptTokens: 0, completionTokens: 0, latencyMs: errLatency, status: "error",
        errorKind: attempt.errorKind,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        accountId: null,
        model: attempt.model,
        strategy,
        status: "error",
        latencyMs: errLatency,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: truncateMessages(chatBody.messages, effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(message).text : message).slice(0, 500),
        fullBody: chatBody,
      });
      sendTerminalRouteError(res, {
        status,
        body: { error: { message, type: limit ? "model_limit_exceeded" : "upstream_error" } },
        streamFormat: "responses",
        message,
        errorType: limit ? "model_limit_exceeded" : "upstream_error",
      });
    }
  });

  // ---- Legacy completions + moderations ----
  app.post("/v1/completions", async (req: Request, res: Response) => {
    const started = Date.now();
    const model = typeof req.body?.model === "string" ? req.body.model : "";
    const prompt = req.body?.prompt;
    if (!model || prompt == null) {
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: "-", model: model || "-",
        requestedModel: model || undefined,
        promptTokens: 0, completionTokens: 0, latencyMs: Date.now() - started,
        status: "rejected", errorKind: "bad_request",
      });
      res.status(400).json({ error: { message: "model and prompt are required", type: "bad_request" } });
      return;
    }
    const promptText = Array.isArray(prompt) ? prompt.join("") : String(prompt);
    const strategy: StrategyName = effStrategy();
    try {
      const result = await router.route(
        {
          model,
          messages: [{ role: "user", content: promptText }],
          max_tokens: req.body?.max_tokens,
          temperature: req.body?.temperature,
          stream: req.body?.stream === true,
        },
        {
          strategy,
          ...(req.body?.stream === true ? { timeoutMs: effStreamIdleTimeoutMs() } : {}),
        },
      );
      if (result.stream) {
        beginSseResponse(res);
        const stopHeartbeat = startSseHeartbeat(res, "openai", effSseHeartbeatMs());
        let upstreamUsage: { prompt_tokens: number; completion_tokens: number; completion_tokens_details?: unknown } | null = null;
        let completionText = "";
        let reasoningText = "";
        const toolArgs: string[] = [];
        for await (const chunk of result.stream) {
          const c = chunk as {
            id?: string;
            created?: number;
            usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: unknown };
            choices?: Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{ function?: { arguments?: string } }>;
              };
              finish_reason?: string | null;
            }>;
          };
          if (c.usage && (c.usage.prompt_tokens != null || c.usage.completion_tokens != null)) {
            upstreamUsage = {
              prompt_tokens: c.usage.prompt_tokens ?? 0,
              completion_tokens: c.usage.completion_tokens ?? 0,
              completion_tokens_details: c.usage.completion_tokens_details,
            };
          }
          const delta = c.choices?.[0]?.delta;
          if (typeof delta?.content === "string") completionText += delta.content;
          if (typeof delta?.reasoning_content === "string") reasoningText += delta.reasoning_content;
          for (const tc of delta?.tool_calls ?? []) {
            if (typeof tc.function?.arguments === "string") toolArgs.push(tc.function.arguments);
          }
          const text = delta?.content ?? "";
          safeStreamWrite(
            res,
            `data: ${JSON.stringify({ id: c.id, object: "text_completion", created: c.created, model: result.model, choices: [{ text, index: 0, finish_reason: c.choices?.[0]?.finish_reason ?? null }] })}\n\n`,
          );
        }
        stopHeartbeat();
        safeStreamWrite(res, "data: [DONE]\n\n");
        safeStreamEnd(res);
        const resolvedUsage: ResolvedStreamUsage = resolveStreamUsage({
          upstream: upstreamUsage,
          promptEstimate: estimatePromptTokens([{ role: "user", content: promptText }]),
          completionText,
          toolArgsText: toolArgs.join(""),
          reasoningText,
        });
        const compStreamLatency = Date.now() - started;
        const compStreamCost = costUsd(
          result.providerId, result.model, resolvedUsage.promptTokens, resolvedUsage.completionTokens,
        );
        store.logUsage({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          requestedModel: model,
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          reasoningTokens: resolvedUsage.reasoningTokens,
          latencyMs: compStreamLatency,
          status: "ok",
          costUsd: compStreamCost,
          cached: result.cached === true,
          usageEstimated: resolvedUsage.usageEstimated || result.usageEstimated === true,
        });
        inspector.record({
          keyId: req.apiKey?.id ?? null,
          provider: result.providerId,
          accountId: result.accountId ?? null,
          model: result.model,
          strategy,
          status: "ok",
          latencyMs: compStreamLatency,
          cached: result.cached === true,
          promptTokens: resolvedUsage.promptTokens,
          completionTokens: resolvedUsage.completionTokens,
          costUsd: compStreamCost,
          request: truncateMessages([{ role: "user", content: promptText }], effPiiRedact() ? (t) => redactPii(t).text : undefined),
          responsePreview: "[streamed]",
          fullBody: { model, messages: [{ role: "user", content: promptText }] },
        });
        return;
      }
      const r = result.response!;
      const compCost = costUsd(result.providerId, result.model, r.usage.prompt_tokens, r.usage.completion_tokens);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        requestedModel: model,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        reasoningTokens: reasoningTokensOfResponse(r),
        latencyMs: result.latencyMs,
        status: "ok",
        costUsd: compCost,
        cached: result.cached === true,
        usageEstimated: result.usageEstimated === true,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: result.providerId,
        accountId: result.accountId ?? null,
        model: result.model,
        strategy,
        status: "ok",
        latencyMs: result.latencyMs,
        cached: result.cached === true,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        costUsd: compCost,
        request: truncateMessages([{ role: "user", content: promptText }], effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(displayText(r.choices[0]?.message).text).text : displayText(r.choices[0]?.message).text).slice(0, 500),
        fullBody: { model, messages: [{ role: "user", content: promptText }] },
      });
      res.json({
        id: r.id,
        object: "text_completion",
        created: Math.floor(Date.now() / 1000),
        model: result.model,
        choices: r.choices.map((ch) => ({
          text: ch.message.content ?? "",
          index: ch.index,
          finish_reason: ch.finish_reason,
        })),
        usage: r.usage,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const attempt = failedAttempt(err, model);
      const errLatency = Date.now() - started;
      store.logUsage({
        keyId: req.apiKey?.id ?? null, provider: attempt.provider, model: attempt.model,
        requestedModel: model,
        promptTokens: 0, completionTokens: 0, latencyMs: errLatency, status: "error",
        errorKind: attempt.errorKind,
      });
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        accountId: null,
        model: attempt.model,
        strategy,
        status: "error",
        latencyMs: errLatency,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: truncateMessages([{ role: "user", content: promptText }], effPiiRedact() ? (t) => redactPii(t).text : undefined),
        responsePreview: (effPiiRedact() ? redactPii(message).text : message).slice(0, 500),
        fullBody: { model, messages: [{ role: "user", content: promptText }] },
      });
      sendTerminalRouteError(res, {
        status: isModelLimit(err) ? 400 : /no providers connected/.test(message) ? 503 : 502,
        body: { error: { message, type: isModelLimit(err) ? "model_limit_exceeded" : "upstream_error" } },
        streamFormat: "openai",
        message,
        errorType: isModelLimit(err) ? "model_limit_exceeded" : "upstream_error",
      });
    }
  });

  app.post("/v1/moderations", async (req: Request, res: Response) => {
    if (!req.body?.input) {
      res.status(400).json({ error: { message: "input is required", type: "bad_request" } });
      return;
    }
    await passthroughJson(req, res, "/moderations", {
      model: req.body.model ?? "omni-moderation-latest",
      input: req.body.input,
    });
  });

  // ---- Media APIs (embeddings / images / audio): direct provider passthrough ----
  /**
   * Media/passthrough endpoints need a REAL OpenAI-wire API provider. Chat-only
   * web transports (DuckDuckGo AI Chat + the cookie web-session providers) run
   * custom executors — a raw HTTP passthrough to their base URL returns the
   * site's HTML homepage, so they must never be selected here.
   */
  function isMediaCapable(p: ResolvedProvider): boolean {
    return (
      p.wireFormat === "openai" &&
      p.authType !== "cookie" &&
      p.id !== "duckduckgo-web" &&
      !WEBCHAT_PROVIDER_IDS.has(p.id)
    );
  }

  // Media capability patterns — mirrors the dashboard Media page
  // (KIND_MODEL_RE) so the gateway and the UI agree on which models
  // serve which media API. A chat-only model id never matches these.
  type MediaKind = "embeddings" | "image" | "speech" | "transcription" | "rerank" | "moderation" | "video";
  const MEDIA_KIND_RE: Record<MediaKind, RegExp> = {
    embeddings: /embed/i,
    image: /dall-e|flux|imagen|stable|sdxl|image|midjourney|ideogram|recraft|gpt-image/i,
    speech: /tts|text-to-speech|kokoro|chatterbox|audio/i,
    transcription: /whisper|transcri|speech-to-text|stt/i,
    rerank: /rerank/i,
    moderation: /moderation/i,
    video: /veo|sora|video|kling|runway|luma/i,
  };
  const MEDIA_KIND_EXAMPLE: Record<MediaKind, string> = {
    embeddings: "e.g. text-embedding-3-small",
    image: "e.g. flux, dall-e-3, gemini-3.1-flash-image",
    speech: "e.g. tts-1, playai-tts",
    transcription: "e.g. whisper-large-v3",
    rerank: "e.g. a rerank model",
    moderation: "e.g. omni-moderation-latest",
    video: "e.g. veo, sora, kling",
  };

  function mediaKindForPath(upstreamPath: string): MediaKind {
    if (upstreamPath.startsWith("/embeddings") || upstreamPath.startsWith("/multimodal-embeddings")) return "embeddings";
    if (upstreamPath.startsWith("/images/")) return "image";
    if (upstreamPath.startsWith("/audio/speech")) return "speech";
    if (upstreamPath.startsWith("/audio/")) return "transcription";
    if (upstreamPath.startsWith("/rerank")) return "rerank";
    if (upstreamPath.startsWith("/moderations")) return "moderation";
    if (upstreamPath.startsWith("/videos/")) return "video";
    return "image";
  }

  function providerServesKind(p: ResolvedProvider, kind: MediaKind): boolean {
    return p.models.some((m) => MEDIA_KIND_RE[kind].test(m));
  }

  function resolveMediaProvider(modelStr: string, kind: MediaKind): ResolvedProvider | null {
    if (!modelStr) return null;
    const capable = providers.filter(isMediaCapable);
    if (modelStr === "auto") {
      return capable.find((p) => providerServesKind(p, kind)) ?? null;
    }
    const colon = modelStr.indexOf(":");
    if (colon > 0) {
      const p = providers.find((x) => x.id === modelStr.slice(0, colon));
      // A pinned provider only counts if it advertises a model for this
      // media type, or the pinned model id itself matches the type.
      if (p && (providerServesKind(p, kind) || MEDIA_KIND_RE[kind].test(modelStr.slice(colon + 1)))) return p;
      return null;
    }
    // Bare model id: only a provider actually listing it, and only when
    // the id matches the requested media type.
    if (!MEDIA_KIND_RE[kind].test(modelStr)) return null;
    return capable.find((x) => x.models.includes(modelStr)) ?? null;
  }

  function noMediaProviderMessage(modelStr: string, kind: MediaKind): string {
    const colon = modelStr.indexOf(":");
    if (colon > 0) {
      const id = modelStr.slice(0, colon);
      if (providers.some((x) => x.id === id)) {
        return `provider ${id} has no ${kind} model — pick a ${kind}-capable model (${MEDIA_KIND_EXAMPLE[kind]}) or use model "auto"`;
      }
    }
    return `no provider serves ${kind} models — connect a provider with a ${kind} model (${MEDIA_KIND_EXAMPLE[kind]})`;
  }

  // Media attempts are inspector-visible like chat traffic (Logs, Live,
  // Activity, Conversations) — previously they never appeared anywhere.
  function logMediaAttempt(
    req: Request,
    opts: {
      provider: string;
      model: string;
      path: string;
      status: "ok" | "error";
      latencyMs: number;
      preview: string;
      requestText?: string;
      fullBody?: unknown;
    },
  ): void {
    try {
      const redact = effPiiRedact() ? (t: string) => redactPii(t).text : undefined;
      inspector.record({
        keyId: req.apiKey?.id ?? null,
        provider: opts.provider,
        model: opts.model,
        strategy: "media",
        status: opts.status,
        latencyMs: opts.latencyMs,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: [{ role: "user", content: redact ? redact(opts.requestText ?? `${opts.path} model=${opts.model}`).slice(0, 500) : (opts.requestText ?? `${opts.path} model=${opts.model}`).slice(0, 500) }],
        responsePreview: (redact ? redact(opts.preview) : opts.preview).slice(0, 500),
        fullBody: opts.fullBody as never,
      });
    } catch {
      /* logging must never break traffic */
    }
  }

  async function passthroughJson(
    req: Request,
    res: Response,
    upstreamPath: string,
    upstreamBody: unknown,
  ): Promise<void> {
    const started = Date.now();
    const modelStr = typeof req.body?.model === "string" ? req.body.model : "auto";
    const kind = mediaKindForPath(upstreamPath);
    const p = resolveMediaProvider(modelStr, kind);
    if (!p) {
      const message = noMediaProviderMessage(modelStr, kind);
      logMediaAttempt(req, { provider: "-", model: modelStr, path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message, fullBody: upstreamBody });
      res.status(503).json({ error: { message, type: "upstream_error" } });
      return;
    }
    if (p.wireFormat !== "openai") {
      const message = `provider ${p.id} does not support this media API (openai wire required)`;
      logMediaAttempt(req, { provider: p.id, model: modelStr, path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message, fullBody: upstreamBody });
      res.status(400).json({
        error: { message, type: "bad_request" },
      });
      return;
    }
    // Pinned "provider:model" requests: upstreams want the bare model
    // id, not our pin syntax (Pollinations 400s on the prefix).
    let forwardBody = upstreamBody;
    if (forwardBody && typeof forwardBody === "object") {
      const m = (forwardBody as { model?: unknown }).model;
      if (typeof m === "string" && m.startsWith(`${p.id}:`)) {
        forwardBody = { ...(forwardBody as Record<string, unknown>), model: m.slice(p.id.length + 1) };
      }
    }
    try {
      const upstream = await fetch(`${p.baseUrl}${upstreamPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify(forwardBody),
        signal: AbortSignal.timeout(120_000),
      });
      const text = await upstream.text();
      const uct = upstream.headers.get("content-type") ?? "";
      if (uct.includes("text/html")) {
        const message = `provider ${p.id} does not support this endpoint (returned an HTML page)`;
        logMediaAttempt(req, { provider: p.id, model: modelStr, path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message, fullBody: forwardBody });
        res.status(502).json({
          error: { message, type: "upstream_error" },
        });
        return;
      }
      logMediaAttempt(req, {
        provider: p.id,
        model: modelStr,
        path: upstreamPath,
        status: upstream.ok ? "ok" : "error",
        latencyMs: Date.now() - started,
        preview: upstream.ok ? text.slice(0, 500) : text.slice(0, 500),
        fullBody: forwardBody,
      });
      res.status(upstream.status);
      const ct = upstream.headers.get("content-type") ?? "application/json";
      res.setHeader("content-type", ct);
      res.send(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logMediaAttempt(req, { provider: p.id, model: modelStr, path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message, fullBody: forwardBody });
      sendTerminalRouteError(res, {
        status: 502,
        body: { error: { message, type: "upstream_error" } },
        streamFormat: "openai",
        message,
        errorType: "upstream_error",
      });
    }
  }

  app.post("/v1/embeddings", async (req: Request, res: Response) => {
    if (!req.body?.input || !req.body?.model) {
      res.status(400).json({ error: { message: "model and input are required", type: "bad_request" } });
      return;
    }
    await passthroughJson(req, res, "/embeddings", { model: req.body.model, input: req.body.input });
  });

  app.post("/v1/images/generations", async (req: Request, res: Response) => {
    if (!req.body?.prompt) {
      res.status(400).json({ error: { message: "prompt is required", type: "bad_request" } });
      return;
    }
    // ChatGPT Web image generation (browser bridge): the pinned
    // provider is a web-chat transport, not an OpenAI-wire media API,
    // so run an image turn through its driver instead of passthrough.
    const modelStr = typeof req.body?.model === "string" ? req.body.model : "";
    const pinnedId = modelStr.includes(":") ? modelStr.slice(0, modelStr.indexOf(":")) : "";
    if (pinnedId && WEBCHAT_IMAGE_PROVIDER_IDS.has(pinnedId)) {
      const p = providers.find((x) => x.id === pinnedId);
      if (p) {
        try {
          const img = await executeWebChatImage(p, String(req.body.prompt));
          res.status(200).json({
            created: Math.floor(Date.now() / 1000),
            data: [{ b64_json: img.b64 }],
          });
        } catch (err) {
          const status = err instanceof UpstreamError ? err.status || 502 : 502;
          res.status(status).json({
            error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" },
          });
        }
        return;
      }
    }
    // Duck.ai image generation: the anonymous chat flow delegates to
    // its GenerateImage tool when asked (canDelegateImageGeneration) —
    // the picture arrives base64 in the SSE stream.
    if (pinnedId === "duckduckgo-web") {
      const p = providers.find((x) => x.id === "duckduckgo-web");
      if (p) {
        try {
          const img = await executeDuckDuckGoImage(p, String(req.body.prompt));
          res.status(200).json({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: img.b64 }] });
        } catch (err) {
          const status = err instanceof UpstreamError ? err.status || 502 : 502;
          res.status(status).json({
            error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" },
          });
        }
        return;
      }
    }
    // Antigravity image models: Gemini returns the picture inside the
    // chat stream (the executor surfaces it as a markdown data URL) —
    // run a pinned chat turn and unwrap it into images-API shape.
    if (pinnedId === "antigravity" && /image/i.test(modelStr)) {
      const p = providers.find((x) => x.id === "antigravity");
      if (p) {
        try {
          const result = await router.route(
            { model: modelStr, messages: [{ role: "user", content: String(req.body.prompt) }] },
            { strategy: "priority", bypassCache: true, timeoutMs: 150_000 },
          );
          const content = result.response?.choices?.[0]?.message?.content ?? "";
          const m = /data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=]+)/.exec(content);
          if (result.providerId !== "antigravity" || !m) {
            res.status(502).json({
              error: {
                message: `antigravity did not return an image${content ? ` — it replied: ${content.slice(0, 240)}` : ""}`,
                type: "upstream_error",
              },
            });
            return;
          }
          res.status(200).json({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: m[2] }] });
        } catch (err) {
          const status = err instanceof UpstreamError ? err.status || 502 : 502;
          res.status(status).json({
            error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" },
          });
        }
        return;
      }
    }
    // NVIDIA image models live on the genai surface
    // (ai.api.nvidia.com/v1/genai/<org>/<model>), not the chat base
    // URL, so the passthrough cannot reach them. Payload is the FLUX
    // shape (validated against the live API: aspect_ratio is
    // rejected; width/height/steps/seed are accepted).
    const NVIDIA_GENAI_IMAGE_MODELS: ReadonlySet<string> = new Set(["black-forest-labs/flux.1-schnell"]);
    const modelPart = pinnedId ? modelStr.slice(modelStr.indexOf(":") + 1) : "";
    if (pinnedId === "nvidia" && NVIDIA_GENAI_IMAGE_MODELS.has(modelPart)) {
      const p = providers.find((x) => x.id === "nvidia");
      if (p) {
        const sizeMatch = /^(\d+)x(\d+)$/.exec(typeof req.body.size === "string" ? req.body.size : "");
        const width = sizeMatch ? Number(sizeMatch[1]) : 1024;
        const height = sizeMatch ? Number(sizeMatch[2]) : 1024;
        try {
          const upstream = await fetch(`https://ai.api.nvidia.com/v1/genai/${modelPart}`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
            body: JSON.stringify({ prompt: String(req.body.prompt), width, height, steps: 4, seed: 0 }),
            signal: AbortSignal.timeout(90_000),
          });
          const text = await upstream.text();
          if (!upstream.ok) {
            res.status(upstream.status).json({
              error: { message: `nvidia genai ${upstream.status}: ${text.slice(0, 240)}`, type: "upstream_error" },
            });
            return;
          }
          const j = JSON.parse(text) as { image?: string; artifacts?: Array<{ base64?: string }> };
          const b64 = j.image ?? j.artifacts?.[0]?.base64;
          if (!b64) {
            res.status(502).json({
              error: { message: "nvidia genai returned no image data", type: "upstream_error" },
            });
            return;
          }
          res.status(200).json({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: b64 }] });
        } catch (err) {
          const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
          res.status(502).json({
            error: {
              message: timedOut
                ? "nvidia genai did not respond within 90s — NVIDIA's free image queue is overloaded right now; try again later or pick another provider"
                : err instanceof Error
                  ? err.message
                  : String(err),
              type: "upstream_error",
            },
          });
        }
        return;
      }
    }
    await passthroughJson(req, res, "/images/generations", {
      model: req.body.model ?? "auto",
      prompt: req.body.prompt,
      size: req.body.size,
      n: req.body.n,
    });
  });

  // ---- Files API (passthrough) ----
  function mediaProviderOr503(res: Response): ResolvedProvider | null {
    const p = providers.find(isMediaCapable) ?? null;
    if (!p) {
      res.status(503).json({ error: { message: "no suitable provider connected", type: "upstream_error" } });
      return null;
    }
    return p;
  }

  async function passthroughUpstream(
    req: Request,
    res: Response,
    method: string,
    upstreamPath: string,
    body?: { raw: Buffer; contentType: string } | { json: unknown },
  ): Promise<void> {
    // Files/Batches are OpenAI-style APIs most providers never implement.
    // Try every media-capable candidate (likely supporters first) instead of
    // pinning the first one — a chat-only host's 405 used to surface as a
    // raw page error even when another provider could have served it.
    const supportScore = (p: ResolvedProvider): number =>
      p.baseUrl.includes("api.openai.com") || p.id === "openai" ? 2 : p.baseUrl.includes("azure") ? 1 : 0;
    const candidates = providers
      .filter(isMediaCapable)
      .sort((a, b) => supportScore(b) - supportScore(a));
    if (candidates.length === 0) {
      res.status(503).json({ error: { message: "no suitable provider connected", type: "upstream_error" } });
      return;
    }
    const isListGet =
      method === "GET" && (upstreamPath === "/batches" || upstreamPath === "/files");
    for (const p of candidates) {
      try {
        const headers: Record<string, string> = { authorization: `Bearer ${p.apiKey}` };
        let fetchBody: BodyInit | undefined;
        if (body) {
          if ("raw" in body) {
            headers["content-type"] = body.contentType;
            fetchBody = new Uint8Array(body.raw);
          } else {
            headers["content-type"] = "application/json";
            fetchBody = JSON.stringify(body.json);
          }
        }
        const upstream = await fetch(`${p.baseUrl}${upstreamPath}`, {
          method,
          headers,
          body: fetchBody,
          signal: AbortSignal.timeout(300_000),
        });
        const pct = upstream.headers.get("content-type") ?? "";
        // 404/405/501 or an HTML page = this provider does not implement the
        // endpoint at all — fall through to the next candidate.
        if (
          upstream.status === 404 ||
          upstream.status === 405 ||
          upstream.status === 501 ||
          // Chat-only hosts answer 400 "invalid path" for non-chat APIs
          // (e.g. LLM7) — that is also "not implemented here".
          upstream.status === 400 ||
          pct.includes("text/html") ||
          // A keyless candidate answering 401/403 just gates everything
          // behind auth (e.g. OVH) — it cannot serve this API either.
          // (With a key present, 401 is a real answer and is returned.)
          (!p.apiKey && (upstream.status === 401 || upstream.status === 403))
        ) {
          continue;
        }
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (upstream.status >= 400 && !pct.includes("json")) {
          res.status(upstream.status).json({
            error: {
              message: `provider ${p.id} returned HTTP ${upstream.status} for ${upstreamPath}`,
              type: "upstream_error",
            },
          });
          return;
        }
        res.status(upstream.status);
        res.setHeader("content-type", pct || "application/json");
        res.send(buf);
        return;
      } catch {
        // If a response already started, never try the next candidate —
        // a second send would throw ERR_HTTP_HEADERS_SENT.
        if (res.headersSent || res.writableEnded) {
          safeStreamEnd(res);
          return;
        }
        continue; // network failure on this candidate — try the next
      }
    }
    // No connected provider implements this API.
    if (isListGet) {
      res.json({ object: "list", data: [], supported: false });
      return;
    }
    res.status(501).json({
      error: {
        message:
          "No connected provider supports this API — Files/Batches are OpenAI-style features. " +
          "Connect OpenAI (or another provider that implements them) to use it.",
        type: "not_supported",
      },
    });
  }

  app.post(
    "/v1/files",
    express.raw({ type: "*/*", limit: "100mb" }),
    async (req: Request, res: Response) =>
      passthroughUpstream(req, res, "POST", "/files", {
        raw: req.body as Buffer,
        contentType: req.headers["content-type"] ?? "multipart/form-data",
      }),
  );
  app.get("/v1/files", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", "/files"),
  );
  app.get("/v1/files/:id", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", `/files/${encodeURIComponent(req.params.id)}`),
  );
  app.get("/v1/files/:id/content", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", `/files/${encodeURIComponent(req.params.id)}/content`),
  );
  app.delete("/v1/files/:id", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "DELETE", `/files/${encodeURIComponent(req.params.id)}`),
  );

  // ---- Batches API (passthrough) ----
  app.post("/v1/batches", async (req: Request, res: Response) => {
    if (!req.body?.input_file_id || !req.body?.endpoint) {
      res.status(400).json({ error: { message: "input_file_id and endpoint are required", type: "bad_request" } });
      return;
    }
    await passthroughUpstream(req, res, "POST", "/batches", {
      json: {
        input_file_id: req.body.input_file_id,
        endpoint: req.body.endpoint,
        completion_window: req.body.completion_window ?? "24h",
        metadata: req.body.metadata,
      },
    });
  });
  app.get("/v1/batches", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", "/batches"),
  );
  app.get("/v1/batches/:id", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", `/batches/${encodeURIComponent(req.params.id)}`),
  );
  // SSE progress stream for a batch: polls upstream until a terminal status.
  app.get("/v1/batches/:id/stream", async (req: Request, res: Response) => {
    const p = mediaProviderOr503(res);
    if (!p) return;
    const id = encodeURIComponent(req.params.id);
    beginSseResponse(res);
    const terminal = new Set(["completed", "failed", "cancelled", "expired"]);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      safeStreamWrite(res, "data: [DONE]\n\n");
      safeStreamEnd(res);
    };
    const poll = async (): Promise<void> => {
      try {
        const upstream = await fetch(`${p.baseUrl}/batches/${id}`, {
          headers: { authorization: `Bearer ${p.apiKey}` },
          signal: AbortSignal.timeout(30_000),
        });
        const json = (await upstream.json()) as Record<string, unknown>;
        const status = typeof json.status === "string" ? json.status : "unknown";
        safeStreamWrite(res, `data: ${JSON.stringify({ id: json.id ?? req.params.id, status, request_counts: json.request_counts ?? null })}\n\n`);
        if (terminal.has(status)) finish();
      } catch (err) {
        safeStreamWrite(res, `data: ${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n\n`);
        finish();
      }
    };
    const timer = setInterval(() => void poll(), 3000);
    req.on("close", () => finish());
    await poll();
  });
  app.post("/v1/batches/:id/cancel", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "POST", `/batches/${encodeURIComponent(req.params.id)}/cancel`, { json: {} }),
  );
  app.post("/v1/batches/delete-completed", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "POST", "/batches/delete-completed", { json: {} }),
  );

  // ---- Provider plugin manifest (for coding tools: Cline, Cursor, VS Code, …) ----
  // POST so callers can request a tool-specific shape: { format: "cline"|"cursor"|"generic" }.
  // Never includes API keys — the caller supplies their own llmswitch key.
  app.post("/v1/provider-plugin-manifest", (req: Request, res: Response) => {
    const format = req.body?.format === "cline" || req.body?.format === "cursor" ? req.body.format : "generic";
    const list = providers.map((p) => ({
      id: p.id,
      name: p.name,
      models: p.models,
      defaultModel: p.defaultModel,
      wireFormat: p.wireFormat,
    }));
    const base = {
      gateway: "llmswitch",
      format,
      endpoints: {
        chatCompletions: "/v1/chat/completions",
        responses: "/v1/responses",
        models: "/v1/models",
        embeddings: "/v1/embeddings",
      },
      auth: { header: "Authorization", scheme: "Bearer", note: "use your llmswitch API key" },
      providers: list,
    };
    if (format === "cline") {
      res.json({
        ...base,
        cline: {
          apiProvider: "openai-compatible",
          baseUrl: "/v1",
          note: "Set Cline's OpenAI-compatible base URL to this gateway's /v1 and paste your llmswitch key.",
        },
      });
      return;
    }
    if (format === "cursor") {
      res.json({
        ...base,
        cursor: {
          note: "In Cursor Settings → Models → OpenAI API Key: paste your llmswitch key and set OpenAI Base URL to this gateway's /v1.",
          openAIBaseUrl: "/v1",
        },
      });
      return;
    }
    res.json(base);
  });

  // NOTE (route parity): intentionally NOT implemented — low value / provider-specific:
  // Jina /v1/classify + /v1/segment, Vertex /v1/ocr, /v1/music/generations,
  // vscode/* client shims, /v1/relay/chat (404s upstream), /v1/media/:id.

  // ---- Routing explainability ----
  function routingExplain() {
    const quality: Record<string, { calls: number; errors: number; avgLatencyMs: number; errorRate: number }> = {};
    for (const [id, s] of router.stats) {
      quality[id] = {
        calls: s.calls,
        errors: s.errors,
        avgLatencyMs: s.calls > 0 ? Math.round(s.totalLatencyMs / s.calls) : 0,
        errorRate: s.calls > 0 ? s.errors / s.calls : 0,
      };
    }
    return { events: routingLog.recent(50), quality };
  }
  app.get("/v1/explain/routing", (_req: Request, res: Response) => {
    res.json(routingExplain());
  });
  // management alias (dashboard uses this; admin-gated when ADMIN_KEY is set)
  app.get("/api/explain/routing", (_req: Request, res: Response) => {
    res.json(routingExplain());
  });

  // ---- Login-window proxy (cookie providers) ----
  // The dashboard opens /proxy/<id>/?s=<dashboard session|admin key>: the
  // provider's own site loads THROUGH the gateway, so when the user logs in
  // there, the site's responses pass through us and we capture the session
  // cookies into the provider's session file — it connects automatically.
  // Best effort: multi-domain auth hosts and anti-bot walls can still block
  // some providers; the paste import below remains the fallback.
  const proxyJars = new Map<string, Map<string, string>>();
  const PROXY_COOKIE = "llmswitch_proxy";

  function proxyGateToken(req: Request): string {
    const fromQuery = typeof req.query.s === "string" ? req.query.s : "";
    if (fromQuery) return fromQuery;
    const cookieHeader = req.headers.cookie ?? "";
    for (const part of cookieHeader.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq).trim() === PROXY_COOKIE) return part.slice(eq + 1).trim();
    }
    return "";
  }

  function proxyAuthed(req: Request): boolean {
    const tok = proxyGateToken(req);
    if (!tok) return false;
    const admin = (process.env.ADMIN_KEY ?? "").trim();
    if (admin && tok === admin) return true;
    return deps.dashboardSessions?.valid(tok) ?? false;
  }

  function persistProxyJar(def: import("../providers/types.js").ProviderDef): void {
    const jar = proxyJars.get(def.id);
    if (!jar || jar.size === 0) return;
    const dir = sessionsDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${def.id}.json`);
    const cookies = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    let domain = "";
    try {
      domain = def.baseUrl ? new URL(def.baseUrl).hostname : "";
    } catch {
      domain = "";
    }
    writeFileSync(
      file,
      JSON.stringify({ kind: "cookies", provider: def.id, cookies, cookieDomain: domain, savedAt: Date.now() }, null, 2),
      { mode: 0o600 },
    );
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    deps.refreshProviders?.();
  }

  const proxyHandler = async (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def || (def.authType ?? "") !== "cookie" || !def.baseUrl) {
      res.status(404).send("unknown cookie provider");
      return;
    }
    if (!proxyAuthed(req)) {
      res.status(401).send("Open this login window from the LLMSwitch dashboard: Providers → this provider → Open login window.");
      return;
    }
    // Arriving with the gate token in the query: store it as a cookie scoped
    // to /proxy (so page assets pass the gate) and continue at a clean URL.
    if (typeof req.query.s === "string" && req.query.s) {
      res.cookie(PROXY_COOKIE, req.query.s, { httpOnly: true, path: "/proxy", sameSite: "lax", maxAge: 3600_000 });
      const clean = req.originalUrl.replace(/([?&])s=[^&]*&?/, "$1").replace(/[?&]$/, "");
      res.redirect(302, clean || `/proxy/${def.id}/`);
      return;
    }
    const fetchFn = deps.fetchFn ?? fetch;
    const origin = new URL(def.baseUrl).origin;
    const rest = req.params[0] ? `/${req.params[0]}` : "/";
    const qIndex = req.originalUrl.indexOf("?");
    const search = qIndex >= 0 ? req.originalUrl.slice(qIndex) : "";
    const target = origin + rest + search;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v !== "string") continue;
      const lk = k.toLowerCase();
      if (["host", "connection", "content-length", "cookie", "accept-encoding"].includes(lk)) continue;
      headers[k] = v;
    }
    headers["accept-encoding"] = "identity";
    const jar = proxyJars.get(def.id);
    if (jar && jar.size > 0) {
      headers.cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    let body: string | undefined;
    if (!["GET", "HEAD"].includes(req.method)) {
      const ct = req.headers["content-type"] ?? "";
      if (typeof req.body === "string") body = req.body;
      else if (req.body && typeof req.body === "object") {
        body = ct.includes("application/json")
          ? JSON.stringify(req.body)
          : new URLSearchParams(req.body as Record<string, string>).toString();
      }
    }
    let up: Awaited<ReturnType<typeof fetch>>;
    try {
      up = await fetchFn(target, { method: req.method, headers, body, redirect: "manual" });
    } catch (err) {
      res.status(502).send(`proxy fetch failed: ${err instanceof Error ? err.message : "unknown"}`);
      return;
    }
    // Capture session cookies
    const getSetCookie = (up.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const setCookies = typeof getSetCookie === "function" ? getSetCookie.call(up.headers) : [];
    if (setCookies.length > 0) {
      const j = proxyJars.get(def.id) ?? new Map<string, string>();
      proxyJars.set(def.id, j);
      let changed = false;
      for (const sc of setCookies) {
        const pair = sc.split(";")[0] ?? "";
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        if (j.get(name) !== value) {
          j.set(name, value);
          changed = true;
        }
      }
      if (changed) persistProxyJar(def);
    }
    // Forward response (minus framing/security headers that would break the window)
    for (const [k, v] of up.headers) {
      const lk = k.toLowerCase();
      if (["content-security-policy", "x-frame-options", "set-cookie", "content-length", "transfer-encoding", "content-encoding"].includes(lk)) continue;
      if (lk === "location") {
        let loc = v;
        if (loc.startsWith(origin)) loc = `/proxy/${def.id}` + loc.slice(origin.length);
        else if (loc === "/") loc = `/proxy/${def.id}/`;
        res.setHeader(k, loc);
        continue;
      }
      // Forward only the handful of headers the window needs. Google
      // (and other big sites) answer with >8KB of reporting/policy
      // headers; forwarding the pile overflows the reverse proxy in
      // front of the gateway (nginx "upstream sent too big header"
      // -> 502) even though the page itself is fine.
      if (!["content-type", "cache-control", "expires", "etag", "last-modified", "www-authenticate"].includes(lk)) continue;
      res.setHeader(k, v);
    }
    res.status(up.status);
    const buf = Buffer.from(await up.arrayBuffer());
    const ct = up.headers.get("content-type") ?? "";
    if (ct.includes("text/html")) {
      let text = buf.toString("utf8");
      text = text.split(origin).join(`/proxy/${def.id}`);
      text = text.replace(/(href|src|action)="\//g, `$1="/proxy/${def.id}/`);
      text = text.replace(/(href|src|action)='\//g, `$1='/proxy/${def.id}/`);
      res.send(text);
    } else {
      res.send(buf);
    }
  };
  app.all("/proxy/:id", proxyHandler);
  app.all("/proxy/:id/*", proxyHandler);

  // ---- Web-session management (metadata only — secrets never leave the server) ----
  function sessionsDir(): string {
    return process.env.LLMSWITCH_SESSIONS_DIR ?? (process.env.DATA_DIR ? join(process.env.DATA_DIR, "sessions") : join(homedir(), ".llmswitch", "sessions"));
  }
  app.get("/api/sessions", (_req: Request, res: Response) => {
    const dir = sessionsDir();
    if (!existsSync(dir)) {
      res.json({ sessions: [] });
      return;
    }
    const sessions = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
          return {
            name: f.slice(0, -5),
            kind: typeof j.kind === "string" ? j.kind : "unknown",
            provider: typeof j.provider === "string" ? j.provider : null,
            cookieDomain: typeof j.cookieDomain === "string" ? j.cookieDomain : null,
            expiresAt: typeof j.expiresAt === "number" ? j.expiresAt : null,
            savedAt: typeof j.savedAt === "number" ? j.savedAt : null,
          };
        } catch {
          return null;
        }
      })
      .filter((x) => x !== null);
    res.json({ sessions });
  });
  // Dashboard cookie import for web-session (cookie) providers: the user
  // pastes a Cookie header string from their own logged-in browser; stored
  // as the standard session file the webchat executors read (0600).
  app.post("/api/sessions/import", (req: Request, res: Response) => {
    const def = deps.registry?.get(typeof req.body?.provider === "string" ? req.body.provider : "");
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    if ((def.authType ?? "") !== "cookie") {
      res.status(400).json({ error: { message: `provider ${def.id} is not a cookie provider`, type: "bad_request" } });
      return;
    }
    const cookies = typeof req.body?.cookies === "string" ? req.body.cookies.trim() : "";
    if (!cookies) {
      res.status(400).json({ error: { message: "cookies string is required", type: "bad_request" } });
      return;
    }
    let domain = typeof req.body?.cookieDomain === "string" ? req.body.cookieDomain.trim() : "";
    if (!domain && def.baseUrl) {
      try {
        domain = new URL(def.baseUrl).hostname;
      } catch {
        domain = "";
      }
    }
    const accountLabel = typeof req.body?.accountLabel === "string" ? req.body.accountLabel.trim() : "";
    const dir = sessionsDir();
    mkdirSync(dir, { recursive: true });
    const acct = accountLabel
      ? store.addAccount({ providerId: def.id, label: accountLabel, kind: "session" })
      : null;
    const file = join(dir, acct ? `${def.id}--${acct.id}.json` : `${def.id}.json`);
    const accessToken =
      typeof req.body?.accessToken === "string" && req.body.accessToken.trim()
        ? req.body.accessToken.trim()
        : undefined;
    writeFileSync(
      file,
      JSON.stringify(
        {
          kind: "cookies",
          provider: def.id,
          cookies,
          cookieDomain: domain,
          ...(accessToken ? { accessToken } : {}),
          savedAt: Date.now(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    store.audit("session.cookie_imported", def.id, acct ? `account "${accountLabel}"` : "dashboard import");
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === def.id), ...(acct ? { accountId: acct.id } : {}) });
  });

  app.delete("/api/sessions/:name", (req: Request, res: Response) => {
    const name = String(req.params.name).replace(/[^a-z0-9-_]/gi, "_");
    const p = join(sessionsDir(), `${name}.json`);
    if (!existsSync(p)) {
      res.status(404).json({ error: { message: "session not found", type: "not_found" } });
      return;
    }
    unlinkSync(p);
    res.json({ deleted: true });
  });

  // ---- Batches management proxies (dashboard; uses first openai-wire provider) ----
  app.get("/api/batches", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "GET", "/batches"),
  );
  app.post("/api/batches/:id/cancel", async (req: Request, res: Response) =>
    passthroughUpstream(req, res, "POST", `/batches/${encodeURIComponent(req.params.id)}/cancel`, { json: {} }),
  );

  // ---- Runtime config (dashboard Settings; persisted in SQLite) ----
  const ConfigUpdate = z.object({
    strategy: z.string().optional(),
    account_strategy: z.string().optional(),
    pii_redact: z.boolean().optional(),
    compression_default: z.string().nullable().optional(),
    alert_webhook_url: z.string().nullable().optional(),
    budget_action: z.enum(["warn", "block"]).optional(),
    global_budget_usd: z.number().nullable().optional(),
    global_system_prompt: z.string().nullable().optional(),
    global_system_prompt_enabled: z.boolean().optional(),
    usage_retention_days: z.number().int().min(0).max(3650).optional(),
    safeguards_classifier_model: z.string().max(200).nullable().optional(),
    safeguards_classifier_timeout_ms: z.number().int().min(1000).max(120000).nullable().optional(),
    stream_idle_timeout_ms: z.number().int().min(30000).max(1800000).nullable().optional(),
  });
  function effectiveConfig() {
    const sStrategy = store.getSetting("strategy");
    const sRedact = store.getSetting("pii_redact");
    const sCompress = store.getSetting("compression_default");
    const sAction = store.getSetting("budget_action");
    const sBudget = store.getSetting("global_budget_usd");
    return {
      strategy: { value: sStrategy && isStrategyName(sStrategy) ? sStrategy : config.strategy, source: sStrategy ? "db" : "env" },
      account_strategy: {
        value: (() => { const v = store.getSetting("account_strategy"); return v === "least-used" || v === "priority" || v === "random" ? v : "round-robin"; })(),
        source: store.getSetting("account_strategy") ? "db" : "default",
      },
      pii_redact: {
        value: sRedact === "0" ? false : sRedact === "1" ? true : redactEnabled(),
        source: sRedact ? "db" : "env",
      },
      compression_default: { value: sCompress && isCompressionMode(sCompress) ? sCompress : null, source: sCompress ? "db" : "env" },
      alert_webhook_url: {
        value: store.getSetting("alert_webhook_url") ?? process.env.ALERT_WEBHOOK_URL ?? null,
        source: store.getSetting("alert_webhook_url") ? "db" : "env",
        enabled: alerter.enabled,
      },
      budget_action: {
        value: (sAction ?? process.env.BUDGET_ACTION ?? "warn").toLowerCase(),
        source: sAction ? "db" : "env",
      },
      global_budget_usd: {
        value: sBudget != null && sBudget !== "" ? parseFloat(sBudget) : null,
        source: sBudget ? "db" : "env",
        spentMonthToDate: Math.round(store.totalMonthSpend() * 1e6) / 1e6,
      },
      global_system_prompt: {
        value: store.getSetting("gsp_text") ?? "",
        source: store.getSetting("gsp_text") ? "db" : "default",
      },
      global_system_prompt_enabled: {
        value: store.getSetting("gsp_enabled") === "1",
        source: store.getSetting("gsp_enabled") ? "db" : "default",
      },
      usage_retention_days: {
        value: Number(store.getSetting("usage_retention_days") ?? 180),
        source: store.getSetting("usage_retention_days") ? "db" : "default",
      },
      safeguards_classifier_model: {
        value: effSafeguardsClassifierModel(),
        source: store.getSetting("safeguards_classifier_model")?.trim()
          ? "db"
          : process.env.LLMSWITCH_SAFEGUARDS_CLASSIFIER_MODEL
            ? "env"
            : "default",
      },
      safeguards_classifier_timeout_ms: {
        value: effSafeguardsTimeoutMs(),
        source: store.getSetting("safeguards_classifier_timeout_ms")
          ? "db"
          : process.env.LLMSWITCH_SAFEGUARDS_CLASSIFIER_TIMEOUT_MS
            ? "env"
            : "default",
      },
      stream_idle_timeout_ms: {
        value: effStreamIdleTimeoutMs(),
        source: store.getSetting("stream_idle_timeout_ms")?.trim()
          ? "db"
          : process.env.LLMSWITCH_STREAM_IDLE_TIMEOUT_MS
            ? "env"
            : "default",
      },
    };
  }

  // ---- API Endpoint page data (OmniRoute-style) ----
  app.get("/api/endpoint-info", (_req: Request, res: Response) => {
    const allModels: string[] = [];
    for (const p of providers) for (const m of p.models) allModels.push(m);
    const count = (re: RegExp) => allModels.filter((m) => re.test(m)).length;
    const SPECIAL = /embed|dall-e|flux|imagen|stable|sdxl|whisper|transcri|text-to-speech|rerank|veo|sora|music|suno|udio/i;
    const chat = allModels.filter((m) => !SPECIAL.test(m)).length;
    const combos = store.listCombos().filter((c) => c.enabled !== false).length;
    const ep = (
      group: string,
      name: string,
      path: string,
      models: number | null,
      tag?: string,
      note?: string,
    ) => ({ group, name, path, models, tag, note });
    const endpoints = [
      ep("Core APIs", "Chat Completions", "/v1/chat/completions", chat),
      ep("Core APIs", "Responses", "/v1/responses", chat),
      ep("Core APIs", "Completions (Legacy)", "/v1/completions", chat),
      ep("Core APIs", "Messages", "/v1/messages", chat, "ANTHROPIC"),
      ep("Media & Multi-modal", "Embeddings", "/v1/embeddings", count(/embed/i)),
      ep("Media & Multi-modal", "Image Generation", "/v1/images/generations", count(/dall-e|flux|imagen|stable|sdxl|image/i)),
      ep("Media & Multi-modal", "Image Edits", "/v1/images/edits", count(/dall-e|flux|imagen|stable|sdxl|image/i)),
      ep("Media & Multi-modal", "Audio Transcription", "/v1/audio/transcriptions", count(/whisper|transcri/i)),
      ep("Media & Multi-modal", "Text to Speech", "/v1/audio/speech", count(/tts|text-to-speech|speech/i)),
      ep("Media & Multi-modal", "Music Generation", "/v1/music/generations", count(/music|suno|udio/i)),
      ep("Media & Multi-modal", "Video Generation", "/v1/videos/generations", count(/veo|sora|video|kling|runway/i)),
      ep("Search & Discovery", "Web Search", "/v1/search", null, undefined, "provider-backed"),
      ep("Utility & Management", "Rerank", "/v1/rerank", count(/rerank/i)),
      ep("Utility & Management", "Moderations", "/v1/moderations", null, undefined, "provider-backed"),
      ep("Utility & Management", "Batch API", "/v1/batches", null, "OPENAI", "needs a supporting provider"),
      ep("Utility & Management", "Files API", "/v1/files", null, undefined, "needs a supporting provider"),
      ep("Utility & Management", "List Models", "/v1/models", allModels.length + combos + 1),
    ];
    res.json({
      version: getCoreVersion(),
      port: config.port,
      totalModels: allModels.length + combos + 1,
      endpointCount: endpoints.length,
      connectedProviders: providers.length,
      endpoints,
    });
  });
  app.get("/api/config", (_req: Request, res: Response) => {
    res.json(effectiveConfig());
  });
  app.put("/api/config", (req: Request, res: Response) => {
    const parsed = ConfigUpdate.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: { message: parsed.error.message, type: "bad_request" } });
      return;
    }
    const b = parsed.data;
    if (b.strategy !== undefined) {
      if (!isStrategyName(b.strategy)) {
        res.status(400).json({ error: { message: `unknown strategy: ${b.strategy}`, type: "bad_request" } });
        return;
      }
      store.setSetting("strategy", b.strategy);
    }
    if (b.account_strategy !== undefined) {
      if (!["round-robin", "least-used", "priority", "random"].includes(b.account_strategy)) {
        res.status(400).json({ error: { message: `unknown account strategy: ${b.account_strategy}`, type: "bad_request" } });
        return;
      }
      store.setSetting("account_strategy", b.account_strategy);
    }
    if (b.pii_redact !== undefined) store.setSetting("pii_redact", b.pii_redact ? "1" : "0");
    if (b.compression_default !== undefined) {
      if (b.compression_default && !isCompressionMode(b.compression_default)) {
        res.status(400).json({ error: { message: `unknown compression mode: ${b.compression_default}`, type: "bad_request" } });
        return;
      }
      store.setSetting("compression_default", b.compression_default ?? "");
    }
    if (b.alert_webhook_url !== undefined) {
      store.setSetting("alert_webhook_url", b.alert_webhook_url ?? "");
      alerter.setWebhookUrl(b.alert_webhook_url ?? undefined);
    }
    if (b.budget_action !== undefined) store.setSetting("budget_action", b.budget_action);
    if (b.global_system_prompt !== undefined) {
      store.setSetting("gsp_text", b.global_system_prompt ?? "");
    }
    if (b.global_system_prompt_enabled !== undefined) {
      store.setSetting("gsp_enabled", b.global_system_prompt_enabled ? "1" : "0");
    }
    if (b.usage_retention_days !== undefined) {
      store.setSetting("usage_retention_days", String(b.usage_retention_days));
    }
    if (b.global_budget_usd !== undefined) {
      if (b.global_budget_usd != null && !(b.global_budget_usd > 0)) {
        res.status(400).json({ error: { message: "global_budget_usd must be positive", type: "bad_request" } });
        return;
      }
      store.setSetting("global_budget_usd", b.global_budget_usd != null ? String(b.global_budget_usd) : "");
    }
    if (b.safeguards_classifier_model !== undefined) {
      store.setSetting("safeguards_classifier_model", b.safeguards_classifier_model?.trim() ?? "");
    }
    if (b.safeguards_classifier_timeout_ms !== undefined) {
      store.setSetting(
        "safeguards_classifier_timeout_ms",
        b.safeguards_classifier_timeout_ms != null ? String(b.safeguards_classifier_timeout_ms) : "",
      );
    }
    if (b.stream_idle_timeout_ms !== undefined) {
      store.setSetting(
        "stream_idle_timeout_ms",
        b.stream_idle_timeout_ms != null ? String(b.stream_idle_timeout_ms) : "",
      );
    }
    store.audit("config.update", null, "dashboard settings updated");
    res.json(effectiveConfig());
  });

  // ---- Token counting (heuristic: ~4 chars/token) ----
  function estimateTokens(messages: Array<{ content?: unknown }>): number {
    const text = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""))).join("\n");
    return Math.max(1, Math.ceil(text.length / 4));
  }
  app.post("/v1/messages/count_tokens", (req: Request, res: Response) => {
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    res.json({ input_tokens: estimateTokens(messages) });
  });
  app.post("/v1/responses/input_tokens", (req: Request, res: Response) => {
    const input = req.body?.input;
    const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
    res.json({ input_tokens: Math.max(1, Math.ceil(text.length / 4)) });
  });

  // ---- Model metadata ----
  app.get("/v1/models/query", (req: Request, res: Response) => {
    const q = String(req.query.q ?? "").toLowerCase();
    const data = providers.flatMap((p) =>
      p.models
        .filter((m) => !q || m.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
        .map((m) => ({ id: `${p.id}:${m}`, object: "model", owned_by: p.id })),
    );
    res.json({ object: "list", data });
  });

  // ---- Quota + key status ----
  async function quotaCheck() {
    const entries = await Promise.all(
      providers.map(async (p) => {
        const s = router.stats.get(p.id);
        const entry: Record<string, unknown> = {
          id: p.id,
          connected: true,
          calls: s?.calls ?? 0,
          errors: s?.errors ?? 0,
          telemetry: router.quotaSnapshot().get(p.id) ?? null,
        };
        // OmniRoute-style live quota: Antigravity reports per-account,
        // per-model remaining quota through retrieveUserQuota.
        if (p.id === "antigravity") {
          try {
            const accts = store
              .listAccounts("antigravity")
              .filter((a) => a.enabled)
              .map((a) => ({ id: a.id, label: a.label }));
            entry.accountQuotas = await antigravityAccountQuotas(process.env, accts);
          } catch {
            entry.accountQuotas = [];
          }
        }
        // Claude / Codex subscription usage windows (live, per account).
        if (p.id === "claude" || p.id === "codex") {
          try {
            const accts = store
              .listAccounts(p.id)
              .filter((a) => a.enabled)
              .map((a) => ({ id: a.id, label: a.label }));
            entry.accountQuotas = await oauthAccountQuotas(p.id, process.env, accts);
          } catch {
            entry.accountQuotas = [];
          }
        }
        return entry;
      }),
    );
    return { providers: entries };
  }
  app.get("/v1/quotas/check", async (_req: Request, res: Response) => {
    res.json(await quotaCheck());
  });
  // management alias (dashboard uses this; admin-gated when ADMIN_KEY is set)
  app.get("/api/quotas", async (_req: Request, res: Response) => {
    res.json(await quotaCheck());
  });
  // daily aggregates for the Analytics page
  app.get("/api/logs", (req: Request, res: Response) => {
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    res.json(
      store.queryLogs({
        provider: str(req.query.provider),
        model: str(req.query.model),
        status: str(req.query.status),
        keyId: str(req.query.key),
        q: str(req.query.q),
        limit: parseInt(String(req.query.limit ?? "50"), 10) || 50,
        offset: parseInt(String(req.query.offset ?? "0"), 10) || 0,
      }),
    );
  });

  app.get("/api/analytics/summary", (req: Request, res: Response) => {
    const days = Math.min(3650, Math.max(1, parseInt(String(req.query.days ?? "30"), 10) || 30));
    const keyId = typeof req.query.key === "string" && req.query.key ? req.query.key : undefined;
    const since = Date.now() - days * 24 * 60 * 60 * 1000;
    const summary = store.analyticsSummary(since, keyId);
    res.json({
      ...summary,
      infra: {
        apiKeys: store.listApiKeys().length,
        providersConnected: providers.length,
        modelsTotal: providers.reduce((n, p) => n + p.models.length, 0),
      },
    });
  });

  app.get("/api/usage/daily", (req: Request, res: Response) => {
    const days = Math.min(90, Math.max(1, parseInt(String(req.query.days ?? "30"), 10) || 30));
    res.json({ days: store.dailyRequests(days) });
  });
  app.get("/v1/me/status", (req: Request, res: Response) => {
    const k = req.apiKey;
    if (!k) {
      res.status(401).json({ error: { message: "missing bearer token", type: "auth_error" } });
      return;
    }
    res.json({
      id: k.id,
      name: k.name,
      rpmLimit: k.rpmLimit,
      budgetUsd: k.budgetUsd,
      monthSpendUsd: store.monthSpend(k.id),
      workspaceId: k.workspaceId,
    });
  });

  // ---- Extra TTS endpoints ----
  app.post("/v1/text-to-speech/:voiceId", async (req: Request, res: Response) => {
    if (!req.body?.input || !req.body?.model) {
      res.status(400).json({ error: { message: "model and input are required", type: "bad_request" } });
      return;
    }
    const p = mediaProviderOr503(res);
    if (!p) return;
    try {
      const upstream = await fetch(`${p.baseUrl}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({ model: req.body.model, input: req.body.input, voice: req.params.voiceId }),
        signal: AbortSignal.timeout(120_000),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const tct = upstream.headers.get("content-type") ?? "";
      if (tct.includes("text/html")) {
        res.status(502).json({
          error: { message: `provider ${p.id} does not support speech (returned an HTML page)`, type: "upstream_error" },
        });
        return;
      }
      res.status(upstream.status);
      res.setHeader("content-type", tct || "audio/mpeg");
      res.send(buf);
    } catch (err) {
      res.status(502).json({ error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" } });
    }
  });
  app.get("/v1/voices", async (_req: Request, res: Response) => {
    const p = providers.find(isMediaCapable);
    if (p) {
      try {
        const upstream = await fetch(`${p.baseUrl}/voices`, {
          headers: { authorization: `Bearer ${p.apiKey}` },
          signal: AbortSignal.timeout(15_000),
        });
        const uct = upstream.headers.get("content-type") ?? "";
        if (upstream.ok && uct.includes("json")) {
          const text = await upstream.text();
          res.status(200).setHeader("content-type", "application/json").send(text);
          return;
        }
      } catch { /* fall through to defaults */ }
    }
    res.json({
      voices: ["alloy", "echo", "fable", "onyx", "nova", "shimmer"].map((id) => ({ id, name: id })),
    });
  });
  app.post(
    "/v1/speech-to-text",
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req: Request, res: Response) => passthroughMultipart(req, res, "/audio/transcriptions"),
  );

  // ---- Multimodal embeddings + image upscale ----
  app.post("/v1/multimodal-embeddings", async (req: Request, res: Response) => {
    if (!req.body?.input || !req.body?.model) {
      res.status(400).json({ error: { message: "model and input are required", type: "bad_request" } });
      return;
    }
    await passthroughJson(req, res, "/multimodal-embeddings", { model: req.body.model, input: req.body.input });
  });
  app.post(
    "/v1/images/upscale",
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req: Request, res: Response) => passthroughMultipart(req, res, "/images/upscale"),
  );

  // ---- Web search + fetch (needs SEARCH_API_KEY; fetch has SSRF guard) ----
  async function handleSearch(req: Request, res: Response): Promise<void> {
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query) {
      res.status(400).json({ error: { message: "query is required", type: "bad_request" } });
      return;
    }
    try {
      const out = await webSearch(query, Number(req.body?.max_results ?? 5) || 5);
      res.json(out);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /SEARCH_API_KEY/.test(message) ? 503 : 502;
      res.status(status).json({ error: { message, type: "upstream_error" } });
    }
  }
  app.post("/v1/search", handleSearch);
  app.post("/v1/alpha/search", handleSearch);
  app.post("/v1/web/fetch", async (req: Request, res: Response) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    if (!url) {
      res.status(400).json({ error: { message: "url is required", type: "bad_request" } });
      return;
    }
    try {
      res.json(await fetchPageText(url));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /blocked|invalid|only http/.test(message) ? 400 : 502;
      res.status(status).json({ error: { message, type: "fetch_error" } });
    }
  });
  app.post("/v1/web/map", async (req: Request, res: Response) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    if (!url) {
      res.status(400).json({ error: { message: "url is required", type: "bad_request" } });
      return;
    }
    try {
      res.json(await mapSiteLinks(url, Number(req.body?.limit ?? 50) || 50));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /blocked|invalid|only http/.test(message) ? 400 : 502;
      res.status(status).json({ error: { message, type: "fetch_error" } });
    }
  });

  app.post("/v1/videos/generations", async (req: Request, res: Response) => {
    if (!req.body?.prompt || !req.body?.model) {
      res.status(400).json({ error: { message: "model and prompt are required", type: "bad_request" } });
      return;
    }
    // video gen is async upstream; the provider's job object is returned as-is
    await passthroughJson(req, res, "/videos/generations", {
      model: req.body.model,
      prompt: req.body.prompt,
      size: req.body.size,
      seconds: req.body.seconds,
    });
  });

  app.post("/v1/rerank", async (req: Request, res: Response) => {
    if (!req.body?.query || !req.body?.documents) {
      res.status(400).json({ error: { message: "query and documents are required", type: "bad_request" } });
      return;
    }
    await passthroughJson(req, res, "/rerank", {
      model: req.body.model ?? "auto",
      query: req.body.query,
      documents: req.body.documents,
      top_n: req.body.top_n,
    });
  });

  app.post("/v1/audio/speech", async (req: Request, res: Response) => {
    if (!req.body?.input || !req.body?.model) {
      res.status(400).json({ error: { message: "model and input are required", type: "bad_request" } });
      return;
    }
    const modelStr = req.body.model;
    const started = Date.now();
    const p = resolveMediaProvider(modelStr, "speech");
    if (!p) {
      const message = noMediaProviderMessage(modelStr, "speech");
      logMediaAttempt(req, { provider: "-", model: modelStr, path: "/audio/speech", status: "error", latencyMs: Date.now() - started, preview: message, requestText: String(req.body.input ?? "").slice(0, 200) });
      res.status(503).json({ error: { message, type: "upstream_error" } });
      return;
    }
    if (p.wireFormat !== "openai") {
      const message = `provider ${p.id} does not support audio`;
      logMediaAttempt(req, { provider: p.id, model: modelStr, path: "/audio/speech", status: "error", latencyMs: Date.now() - started, preview: message, requestText: String(req.body.input ?? "").slice(0, 200) });
      res.status(400).json({ error: { message, type: "bad_request" } });
      return;
    }
    try {
      const upstream = await fetch(`${p.baseUrl}/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({
          model: req.body.model,
          input: req.body.input,
          voice: req.body.voice ?? "alloy",
          response_format: req.body.response_format,
        }),
        signal: AbortSignal.timeout(120_000),
      });
      const buf = Buffer.from(await upstream.arrayBuffer());
      const tct = upstream.headers.get("content-type") ?? "";
      if (tct.includes("text/html")) {
        const message = `provider ${p.id} does not support speech (returned an HTML page)`;
        logMediaAttempt(req, { provider: p.id, model: modelStr, path: "/audio/speech", status: "error", latencyMs: Date.now() - started, preview: message, requestText: String(req.body.input ?? "").slice(0, 200) });
        res.status(502).json({
          error: { message, type: "upstream_error" },
        });
        return;
      }
      logMediaAttempt(req, { provider: p.id, model: modelStr, path: "/audio/speech", status: upstream.ok ? "ok" : "error", latencyMs: Date.now() - started, preview: upstream.ok ? `[audio ${buf.length} bytes]` : buf.toString("utf8").slice(0, 500), requestText: String(req.body.input ?? "").slice(0, 200) });
      res.status(upstream.status);
      res.setHeader("content-type", tct || "audio/mpeg");
      res.send(buf);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logMediaAttempt(req, { provider: p.id, model: modelStr, path: "/audio/speech", status: "error", latencyMs: Date.now() - started, preview: message, requestText: String(req.body.input ?? "").slice(0, 200) });
      res.status(502).json({ error: { message, type: "upstream_error" } });
    }
  });

  // multipart forwarded untouched (global json parser skips non-JSON bodies)
  async function passthroughMultipart(req: Request, res: Response, upstreamPath: string): Promise<void> {
    const started = Date.now();
    // Multipart bodies carry no parsed model field, so resolve by media
    // kind (transcription / image) instead of taking providers[0], which
    // could be a chat-only provider.
    const kind = mediaKindForPath(upstreamPath);
    const p = resolveMediaProvider("auto", kind);
    if (!p) {
      const message = noMediaProviderMessage("auto", kind);
      logMediaAttempt(req, { provider: "-", model: "auto", path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message });
      res.status(503).json({ error: { message, type: "upstream_error" } });
      return;
    }
    try {
      const upstream = await fetch(`${p.baseUrl}${upstreamPath}`, {
        method: "POST",
        headers: {
          "content-type": req.headers["content-type"] ?? "multipart/form-data",
          authorization: `Bearer ${p.apiKey}`,
        },
        body: new Uint8Array(req.body as Buffer),
        signal: AbortSignal.timeout(300_000),
      });
      const text = await upstream.text();
      logMediaAttempt(req, { provider: p.id, model: "auto", path: upstreamPath, status: upstream.ok ? "ok" : "error", latencyMs: Date.now() - started, preview: text.slice(0, 500) });
      res.status(upstream.status).setHeader("content-type", "application/json").send(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logMediaAttempt(req, { provider: p.id, model: "auto", path: upstreamPath, status: "error", latencyMs: Date.now() - started, preview: message });
      res.status(502).json({ error: { message, type: "upstream_error" } });
    }
  }

  app.post(
    "/v1/audio/transcriptions",
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req: Request, res: Response) => passthroughMultipart(req, res, "/audio/transcriptions"),
  );

  app.post(
    "/v1/audio/translations",
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req: Request, res: Response) => passthroughMultipart(req, res, "/audio/translations"),
  );

  /** Minimal multipart/form-data reader for the edits endpoint. */
  function parseMultipart(req: Request): {
    fields: Record<string, string>;
    files: Record<string, { filename: string; contentType: string; data: Buffer }>;
  } | null {
    const ct = req.headers["content-type"] ?? "";
    const bm = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct);
    if (!bm || !Buffer.isBuffer(req.body)) return null;
    const boundary = Buffer.from(`--${bm[1] ?? bm[2]}`);
    const buf: Buffer = req.body as Buffer;
    const fields: Record<string, string> = {};
    const files: Record<string, { filename: string; contentType: string; data: Buffer }> = {};
    let pos: number = buf.indexOf(boundary);
    while (pos !== -1) {
      const partStart: number = pos + boundary.length;
      if (buf[partStart] === 0x2d && buf[partStart + 1] === 0x2d) break; // closing --
      const headerEnd: number = buf.indexOf("\r\n\r\n", partStart);
      if (headerEnd === -1) break;
      const headerText: string = buf.subarray(partStart, headerEnd).toString("latin1");
      const dataStart: number = headerEnd + 4;
      const next: number = buf.indexOf(boundary, dataStart);
      if (next === -1) break;
      const data: Buffer = buf.subarray(dataStart, Math.max(dataStart, next - 2)); // strip trailing CRLF
      const name = /name="([^"]+)"/.exec(headerText)?.[1];
      const filename = /filename="([^"]*)"/.exec(headerText)?.[1];
      const contentType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() ?? "";
      if (name) {
        if (filename !== undefined) {
          files[name] = { filename, contentType, data: Buffer.from(data) };
        } else {
          fields[name] = data.toString("utf8");
        }
      }
      pos = next;
    }
    return { fields, files };
  }

  app.post(
    "/v1/images/edits",
    express.raw({ type: "*/*", limit: "25mb" }),
    async (req: Request, res: Response) => {
      const mp = parseMultipart(req);
      const modelField = mp?.fields.model ?? "";
      const colon = modelField.indexOf(":");
      const pin = colon > 0 ? modelField.slice(0, colon) : null;
      if (mp && pin === "antigravity") {
        const p = providers.find((x) => x.id === "antigravity");
        const file = mp.files.image ?? Object.values(mp.files)[0];
        const prompt = mp.fields.prompt ?? "";
        if (!p) {
          res.status(400).json({ error: { message: "antigravity is not connected", type: "invalid_request_error" } });
          return;
        }
        if (!file || !prompt) {
          res.status(400).json({
            error: { message: "image edits need an 'image' file part and a 'prompt' field", type: "invalid_request_error" },
          });
          return;
        }
        const modelPart = modelField.slice(colon + 1) || "gemini-3.1-flash-image";
        try {
          const acct = store.listAccounts("antigravity").find((a) => a.enabled);
          const img = await executeAntigravityImageEdit(
            modelPart,
            prompt,
            { b64: file.data.toString("base64"), mime: file.contentType || "image/jpeg" },
            fetch,
            150_000,
            process.env,
            acct?.id,
          );
          res.status(200).json({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: img.b64 }] });
        } catch (err) {
          const status = err instanceof UpstreamError ? err.status || 502 : 502;
          res.status(status).json({
            error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" },
          });
        }
        return;
      }
      if (mp && pin === "duckduckgo-web") {
        res.status(400).json({
          error: {
            message:
              "duck.ai image editing is not available through its API flow (its upload pipeline is locked behind a moderation/encrypted protocol) — generation works; for edits pick antigravity:gemini-3.1-flash-image",
            type: "invalid_request_error",
          },
        });
        return;
      }
      return passthroughMultipart(req, res, "/images/edits");
    },
  );

  // ---- Dashboard API (used by the SPA) ----
  app.get("/api/providers", (_req: Request, res: Response) => {
    deps.refreshProviders?.();
    // Stats come from the persistent usage log, NOT the router's
    // in-memory counters — deploys/restarts must not reset them.
    const dbStats = store.providerUsageStats();
    res.json(
      providers.map((p) => {
        const pool = router.pools.get(p.id);
        const ps = pool?.status() ?? { total: 1, healthy: 1 };
        return {
          id: p.id,
          name: p.name,
          wireFormat: p.wireFormat,
          authType: p.authType ?? "api-key",
          models: p.models,
          defaultModel: p.defaultModel,
          keysTotal: ps.total,
          keysHealthy: ps.healthy,
          stats: dbStats.get(p.id) ?? router.stats.get(p.id) ?? { calls: 0, errors: 0, totalLatencyMs: 0 },
        };
      }),
    );
  });

  // Full provider catalog (Providers page directory): every known provider,
  // connected or not — each gets a detail page with models + connect + test.
  app.get("/api/catalog", (_req: Request, res: Response) => {
    deps.refreshProviders?.();
    if (!deps.registry) {
      res.status(501).json({ error: { message: "catalog unavailable", type: "not_implemented" } });
      return;
    }
    const connectedIds = new Set(providers.map((p) => p.id));
    const liveById = new Map(providers.map((p) => [p.id, p]));
    const parseList = (raw: string | null): string[] => {
      try {
        return raw ? (JSON.parse(raw) as string[]) : [];
      } catch {
        return [];
      }
    };
    const allModelSettings = parseModelSettings(store.getSetting(MODEL_SETTINGS_SETTING));
    res.json(
      deps.registry.all().map((d) => {
        // Hidden models leave routing, so re-merge them for display.
        const hiddenModels = parseList(store.getSetting(`hidden_models:${d.id}`));
        const liveModels = liveById.get(d.id)?.models ?? d.models;
        const models = [...new Set([...liveModels, ...hiddenModels])];
        let customModels: Array<{ id: string; name?: string }> = [];
        try {
          customModels = JSON.parse(store.getSetting(`custom_models:${d.id}`) ?? "[]") as Array<{
            id: string;
            name?: string;
          }>;
        } catch {
          customModels = [];
        }
        return {
          id: d.id,
          name: d.name,
          wireFormat: d.wireFormat,
          authType: d.authType ?? "api-key",
          envKey: d.envKey,
          models,
          // The resolved provider carries any user default-model override.
          defaultModel: liveById.get(d.id)?.defaultModel ?? d.defaultModel,
          connected: connectedIds.has(d.id),
          disabled: Boolean(d.disabled),
          custom: Boolean(d.custom),
          baseUrl: d.custom ? d.baseUrl : undefined,
          hasKey: d.custom
            ? Boolean(store.getSetting(`provider_key:${d.envKey}`) || process.env[d.envKey])
            : undefined,
          enabled: d.custom ? d.enabled !== false && store.getSetting(`provider_off:${d.id}`) !== "1" : store.getSetting(`provider_off:${d.id}`) !== "1",
          hiddenModels,
          customModels,
          contextWindow: d.contextWindow,
          modelSettings: Object.fromEntries(
            models
              .map((m) => [m, allModelSettings[modelSettingsKey(d.id, m)]] as const)
              .filter(([, s]) => hasModelSettings(s)),
          ),
          accountStrategy: store.getSetting(`account_strategy:${d.id}`),
          blockedParams: store.getSetting(`param_block:${d.id}`) ?? "",
        };
      }),
    );
  });

  // ---- Custom providers (user-defined; admin-only dashboard API) ----
  // Records persist in `custom_providers` (no secrets); the optional API
  // key lives in `provider_key:<ENV>` like every dashboard provider key
  // and is never returned (only hasKey). Localhost/private base URLs are
  // allowed on purpose (Ollama / LM Studio) — this API is admin-gated.
  const loadCustom = (): CustomProviderRecord[] =>
    parseCustomProviders(store.getSetting(CUSTOM_PROVIDERS_SETTING));
  const saveCustom = (list: CustomProviderRecord[]) =>
    store.setSetting(CUSTOM_PROVIDERS_SETTING, JSON.stringify(list));
  const customView = (r: CustomProviderRecord) => ({
    ...r,
    hasKey: Boolean(store.getSetting(`provider_key:${customEnvKey(r.id)}`) || process.env[customEnvKey(r.id)]),
    connected: providers.some((p) => p.id === r.id),
  });

  app.get("/api/providers/custom", (_req: Request, res: Response) => {
    deps.refreshProviders?.();
    res.json({ providers: loadCustom().map(customView) });
  });

  // Discover models for an unsaved custom provider (Add form auto-load).
  // The typed API key is used for this one upstream GET only — never
  // stored, logged or returned. Edit form may pass providerId instead of
  // a key to reuse the saved key server-side.
  app.post("/api/providers/custom/discover", async (req: Request, res: Response) => {
    const v = validateDiscoverInput(req.body ?? {});
    if (!v.ok) {
      res.status(400).json({ error: { message: v.error, type: "bad_request" } });
      return;
    }
    let apiKey = v.apiKey;
    const providerId = typeof req.body?.providerId === "string" ? req.body.providerId.trim() : "";
    if (!apiKey && providerId) {
      const rec = loadCustom().find((r) => r.id === providerId);
      if (!rec) {
        res.status(404).json({ error: { message: "unknown custom provider", type: "not_found" } });
        return;
      }
      apiKey = store.getSetting(`provider_key:${customEnvKey(rec.id)}`) ?? process.env[customEnvKey(rec.id)] ?? "";
    }
    try {
      const models = await discoverCustomModels(v.baseUrl, v.wireFormat, apiKey);
      res.json({ ok: true, models, count: models.length });
    } catch (err) {
      res.status(502).json({
        error: {
          message: `model discovery failed: ${err instanceof Error ? err.message : "upstream error"}`,
          type: "upstream_error",
        },
      });
    }
  });

  app.post("/api/providers/custom", (req: Request, res: Response) => {
    if (!deps.registry) {
      res.status(501).json({ error: { message: "registry unavailable", type: "not_implemented" } });
      return;
    }
    deps.refreshProviders?.();
    const existing = new Set(deps.registry.all().map((d) => d.id));
    const v = validateCustomProvider(req.body ?? {}, existing);
    if (!v.ok) {
      res.status(400).json({ error: { message: v.error, type: "bad_request" } });
      return;
    }
    const now = Date.now();
    const rec: CustomProviderRecord = { ...v.value, createdAt: now, updatedAt: now };
    saveCustom([...loadCustom(), rec]);
    const key = typeof req.body?.apiKey === "string" ? req.body.apiKey.trim() : "";
    if (key) store.setSetting(`provider_key:${customEnvKey(rec.id)}`, key);
    store.audit("provider.custom_added", rec.id, `${rec.name} ${rec.baseUrl} (${rec.wireFormat})`);
    deps.refreshProviders?.();
    res.status(201).json({ ok: true, provider: customView(rec) });
  });

  app.put("/api/providers/custom/:id", (req: Request, res: Response) => {
    const list = loadCustom();
    const idx = list.findIndex((r) => r.id === req.params.id);
    if (idx < 0) {
      res.status(404).json({ error: { message: "unknown custom provider", type: "not_found" } });
      return;
    }
    const v = validateCustomProvider(req.body ?? {}, new Set(), req.params.id);
    if (!v.ok) {
      res.status(400).json({ error: { message: v.error, type: "bad_request" } });
      return;
    }
    const rec: CustomProviderRecord = {
      ...v.value,
      createdAt: list[idx]!.createdAt,
      updatedAt: Date.now(),
    };
    list[idx] = rec;
    saveCustom(list);
    // apiKey semantics: absent = keep, "" = clear, non-empty = replace.
    if (typeof req.body?.apiKey === "string") {
      const key = req.body.apiKey.trim();
      if (key) store.setSetting(`provider_key:${customEnvKey(rec.id)}`, key);
      else store.deleteSetting(`provider_key:${customEnvKey(rec.id)}`);
    }
    store.audit("provider.custom_updated", rec.id, `${rec.name} ${rec.baseUrl} (${rec.wireFormat})`);
    deps.refreshProviders?.();
    res.json({ ok: true, provider: customView(rec) });
  });

  app.delete("/api/providers/custom/:id", (req: Request, res: Response) => {
    const list = loadCustom();
    const rec = list.find((r) => r.id === req.params.id);
    if (!rec) {
      res.status(404).json({ error: { message: "unknown custom provider", type: "not_found" } });
      return;
    }
    saveCustom(list.filter((r) => r.id !== rec.id));
    store.deleteSetting(`provider_key:${customEnvKey(rec.id)}`);
    for (const prefix of ["custom_models", "discovered_models", "hidden_models", "default_model", "provider_off", "param_block", "account_strategy"]) {
      store.deleteSetting(`${prefix}:${rec.id}`);
    }
    store.audit("provider.custom_deleted", rec.id, rec.name);
    deps.refreshProviders?.();
    res.json({ ok: true, deleted: rec.id });
  });

  // ---- Per-model settings (system prompt / token limits; every model) ----
  const loadModelSettings = (): Record<string, ModelSettings> =>
    parseModelSettings(store.getSetting(MODEL_SETTINGS_SETTING));
  const saveModelSettings = (map: Record<string, ModelSettings>) =>
    store.setSetting(MODEL_SETTINGS_SETTING, JSON.stringify(map));

  app.get("/api/providers/:id/models/settings", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const prefix = `${def.id}:`;
    const settings = Object.fromEntries(
      Object.entries(loadModelSettings())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, v]) => [k.slice(prefix.length), v]),
    );
    res.json({ provider: def.id, contextWindow: def.contextWindow, settings });
  });

  app.put("/api/providers/:id/models/settings", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    if (!model || model.length > 200 || /\s/.test(model)) {
      res.status(400).json({ error: { message: "model is required (no whitespace, max 200 chars)", type: "bad_request" } });
      return;
    }
    const v = validateModelSettings(req.body ?? {});
    if (!v.ok) {
      res.status(400).json({ error: { message: v.error, type: "bad_request" } });
      return;
    }
    const map = loadModelSettings();
    const key = modelSettingsKey(def.id, model);
    if (hasModelSettings(v.value)) map[key] = v.value;
    else delete map[key];
    saveModelSettings(map);
    store.audit(
      hasModelSettings(v.value) ? "model.settings_updated" : "model.settings_reset",
      key,
      Object.keys(v.value).join(",") || "default",
    );
    res.json({ ok: true, provider: def.id, model, settings: v.value });
  });

  app.delete("/api/providers/:id/models/settings", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const model =
      (typeof req.body?.model === "string" ? req.body.model.trim() : "") ||
      (typeof req.query.model === "string" ? req.query.model.trim() : "");
    if (!model) {
      res.status(400).json({ error: { message: "model is required", type: "bad_request" } });
      return;
    }
    const map = loadModelSettings();
    delete map[modelSettingsKey(def.id, model)];
    saveModelSettings(map);
    store.audit("model.settings_reset", modelSettingsKey(def.id, model), "default");
    res.json({ ok: true, provider: def.id, model, settings: {} });
  });

  // Save a provider API key from the dashboard (stored in the local DB as a
  // provider_key:<ENV> setting; connects immediately, no restart).
  app.post("/api/providers/:id/key", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    if ((def.authType ?? "api-key") !== "api-key" || !def.envKey) {
      res.status(400).json({
        error: { message: `provider ${def.id} does not use an API key (auth: ${def.authType ?? "api-key"})`, type: "bad_request" },
      });
      return;
    }
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    if (!key) {
      res.status(400).json({ error: { message: "key is required", type: "bad_request" } });
      return;
    }
    const accountLabel = typeof req.body?.accountLabel === "string" ? req.body.accountLabel.trim() : "";
    if (accountLabel) {
      // Multi-account: store as a named account instead of THE provider key.
      const acct = store.addAccount({ providerId: def.id, label: accountLabel, kind: "api_key", secret: key });
      store.audit("provider.account_added", def.id, `api key account "${accountLabel}"`);
      deps.refreshProviders?.();
      res.json({ ok: true, connected: providers.some((p) => p.id === def.id), accountId: acct.id });
      return;
    }
    store.setSetting(`provider_key:${def.envKey}`, key);
    store.audit("provider.key_saved", def.id, `env ${def.envKey}`);
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === def.id) });
  });

  // Per-provider default model override (used when a request names the
  // provider without a model, and shown as the provider's default).
  app.post("/api/providers/:id/default-model", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const resolved = providers.find((x) => x.id === def.id);
    const known = resolved?.models ?? def.models;
    if (!model || !known.includes(model)) {
      res.status(400).json({
        error: { message: `model must be one of this provider's known models`, type: "bad_request" },
      });
      return;
    }
    store.setSetting(`default_model:${def.id}`, model);
    store.audit("provider.default_model", def.id, model);
    deps.refreshProviders?.();
    res.json({ ok: true, defaultModel: providers.find((x) => x.id === def.id)?.defaultModel ?? model });
  });

  // ---- Provider page controls (OmniRoute parity) ----
  // Enable/disable a provider without disconnecting it.
  app.post("/api/providers/:id/enabled", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const enabled = req.body?.enabled !== false;
    store.setSetting(`provider_off:${def.id}`, enabled ? "" : "1");
    store.audit(enabled ? "provider.enabled" : "provider.disabled", def.id);
    deps.refreshProviders?.();
    res.json({ ok: true, enabled });
  });

  // Per-provider account strategy override ("" clears back to global).
  app.post("/api/providers/:id/account-strategy", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const v = typeof req.body?.strategy === "string" ? req.body.strategy : "";
    if (v && !["round-robin", "least-used", "priority", "random"].includes(v)) {
      res.status(400).json({ error: { message: "invalid strategy", type: "bad_request" } });
      return;
    }
    store.setSetting(`account_strategy:${def.id}`, v);
    store.audit("provider.account_strategy", def.id, v || "global");
    res.json({ ok: true, accountStrategy: v || null });
  });

  // Show/hide a model (hidden models leave routing, stay visible here).
  app.post("/api/providers/:id/models/visibility", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const model = typeof req.body?.model === "string" ? req.body.model : "";
    const hidden = req.body?.hidden === true;
    let list: string[] = [];
    try {
      list = JSON.parse(store.getSetting(`hidden_models:${def.id}`) ?? "[]") as string[];
    } catch {
      list = [];
    }
    list = hidden ? [...new Set([...list, model])] : list.filter((m) => m !== model);
    store.setSetting(`hidden_models:${def.id}`, JSON.stringify(list));
    store.audit(hidden ? "provider.model_hidden" : "provider.model_shown", def.id, model);
    deps.refreshProviders?.();
    res.json({ ok: true, hiddenModels: list });
  });

  // Custom models (user-added ids with optional display names).
  app.post("/api/providers/:id/models/custom", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : "";
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    const remove = req.body?.remove === true;
    if (!model) {
      res.status(400).json({ error: { message: "model is required", type: "bad_request" } });
      return;
    }
    let list: Array<{ id: string; name?: string }> = [];
    try {
      list = JSON.parse(store.getSetting(`custom_models:${def.id}`) ?? "[]") as Array<{
        id: string;
        name?: string;
      }>;
    } catch {
      list = [];
    }
    list = list.filter((c) => c.id !== model);
    if (!remove) list.push(name ? { id: model, name } : { id: model });
    store.setSetting(`custom_models:${def.id}`, JSON.stringify(list));
    store.audit(remove ? "provider.custom_model_removed" : "provider.custom_model_added", def.id, model);
    deps.refreshProviders?.();
    res.json({ ok: true, customModels: list });
  });

  // Param Filters: comma-separated request params stripped for this provider.
  app.post("/api/providers/:id/param-block", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const params = typeof req.body?.params === "string" ? req.body.params : "";
    store.setSetting(`param_block:${def.id}`, params);
    store.audit("provider.param_block", def.id, params);
    deps.refreshProviders?.();
    res.json({ ok: true, blockedParams: params });
  });

  app.delete("/api/providers/:id/default-model", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    store.setSetting(`default_model:${def.id}`, "");
    store.audit("provider.default_model_reset", def.id);
    deps.refreshProviders?.();
    res.json({ ok: true, defaultModel: providers.find((x) => x.id === def.id)?.defaultModel ?? def.defaultModel });
  });

  // Token-paste connect for OAuth providers without a browser flow
  // (copilot, cursor, kiro, trae, zed, clinepass, codebuddy, …). Every OAuth
  // executor reads the same session shape — {accessToken, refreshToken?} in
  // <sessions>/<id>.json — so pasting a token connects it immediately.
  app.post("/api/oauth/:id/token", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    if ((def.authType ?? "") !== "oauth") {
      res.status(400).json({ error: { message: `provider ${def.id} is not an OAuth provider`, type: "bad_request" } });
      return;
    }
    const accessToken = typeof req.body?.accessToken === "string" ? req.body.accessToken.trim() : "";
    if (!accessToken) {
      res.status(400).json({ error: { message: "accessToken is required", type: "bad_request" } });
      return;
    }
    const session: Record<string, unknown> = { accessToken, savedAt: Date.now(), kind: "oauth-token" };
    if (typeof req.body?.refreshToken === "string" && req.body.refreshToken.trim()) {
      session.refreshToken = req.body.refreshToken.trim();
    }
    if (typeof req.body?.userId === "string" && req.body.userId.trim()) {
      session.userId = req.body.userId.trim();
    }
    const accountLabel = typeof req.body?.accountLabel === "string" ? req.body.accountLabel.trim() : "";
    const acct = accountLabel
      ? store.addAccount({ providerId: def.id, label: accountLabel, kind: "session" })
      : null;
    const dir = sessionsDir();
    mkdirSync(dir, { recursive: true });
    const base = def.id === "github" ? "github-copilot" : def.id;
    const file = join(dir, acct ? `${base}--${acct.id}.json` : `${base}.json`);
    writeFileSync(file, JSON.stringify(session, null, 2), { mode: 0o600 });
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
    store.audit("oauth.token_saved", def.id, acct ? `account "${accountLabel}"` : "token paste");
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === def.id), ...(acct ? { accountId: acct.id } : {}) });
  });

  // ---- Muse Code device login (RFC 8628 + key minting) ----
  const museDevicePending = new Map<string, { deviceCode: string; expiresAt: number; accountLabel?: string }>();

  app.post("/api/oauth/muse-code/device/start", async (req: Request, res: Response) => {
    try {
      const dc = await requestMuseDeviceCode(fetch);
      const state = randomUUID();
      museDevicePending.set(state, {
        deviceCode: dc.deviceCode,
        expiresAt: Date.now() + dc.expiresIn * 1000,
        accountLabel:
          typeof req.body?.accountLabel === "string" && req.body.accountLabel.trim()
            ? req.body.accountLabel.trim()
            : undefined,
      });
      res.json({
        state,
        userCode: dc.userCode,
        verificationUrl: dc.verificationUriComplete || dc.verificationUri,
        expiresIn: dc.expiresIn,
        interval: dc.interval,
      });
    } catch (err) {
      res.status(502).json({
        error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" },
      });
    }
  });

  app.post("/api/oauth/muse-code/device/poll", async (req: Request, res: Response) => {
    const state = typeof req.body?.state === "string" ? req.body.state : "";
    const pending = museDevicePending.get(state);
    if (!pending) {
      res.status(404).json({ error: { message: "unknown or expired login attempt — start again", type: "not_found" } });
      return;
    }
    if (Date.now() > pending.expiresAt) {
      museDevicePending.delete(state);
      res.json({ status: "expired" });
      return;
    }
    const r = await pollMuseDeviceToken(fetch, pending.deviceCode);
    if (r.status === "pending") {
      res.json({ status: "pending" });
      return;
    }
    museDevicePending.delete(state);
    if (r.status !== "ok") {
      res.json({ status: "failed", error: r.error });
      return;
    }
    // Best-effort mint: a dca-only session still connects (the executor
    // mints on first use), but minting now surfaces the account + tier.
    let minted;
    try {
      minted = await mintMuseApiKey(fetch, r.dcaToken);
    } catch {
      minted = undefined;
    }
    const acct = pending.accountLabel
      ? store.addAccount({ providerId: "muse-code", label: pending.accountLabel, kind: "session" })
      : null;
    const session = saveMuseCodeSession(process.env, { dcaToken: r.dcaToken, minted }, acct?.id);
    store.audit("oauth.muse_code_connected", "muse-code", session.email ?? "device login");
    deps.refreshProviders?.();
    res.json({
      status: "connected",
      email: session.email,
      tier: session.meta.subsTierName,
      subsActive: session.meta.isSubsActive,
      requirePayment: session.meta.requirePayment,
      ...(acct ? { accountId: acct.id } : {}),
    });
  });

  app.get("/api/oauth/muse-code/status", (_req: Request, res: Response) => {
    const s = readMuseCodeSession(process.env);
    if (!s) {
      res.json({ connected: false });
      return;
    }
    res.json({
      connected: providers.some((p) => p.id === "muse-code"),
      email: s.email,
      tier: s.meta.subsTierName,
      subsActive: s.meta.isSubsActive,
      requirePayment: s.meta.requirePayment,
    });
  });

  app.delete("/api/oauth/muse-code", (_req: Request, res: Response) => {
    const file = join(sessionsDir(), "muse-code.json");
    if (existsSync(file)) unlinkSync(file);
    store.audit("oauth.muse_code_disconnected", "muse-code", "device disconnect");
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === "muse-code") });
  });

  app.delete("/api/oauth/:id/token", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const base = def.id === "github" ? "github-copilot" : def.id;
    const file = join(sessionsDir(), `${base}.json`);
    if (existsSync(file)) unlinkSync(file);
    store.audit("oauth.token_removed", def.id, "token disconnect");
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === def.id) });
  });

  app.delete("/api/providers/:id/key", (req: Request, res: Response) => {
    const def = deps.registry?.get(req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    if (def.envKey) store.deleteSetting(`provider_key:${def.envKey}`);
    store.audit("provider.key_removed", def.id, `env ${def.envKey ?? ""}`);
    deps.refreshProviders?.();
    res.json({ ok: true, connected: providers.some((p) => p.id === def.id) });
  });

  // Per-model live test (Providers page): pins provider:model, tiny prompt,
  // truthful result — a silent fallback to another provider counts as fail.
  app.post("/api/providers/:id/test", async (req: Request, res: Response) => {
    const p = providers.find((x) => x.id === req.params.id);
    if (!p) {
      res.status(404).json({ error: { message: "provider not found", type: "not_found" } });
      return;
    }
    const model =
      typeof req.body?.model === "string" && req.body.model ? req.body.model : p.defaultModel;
    const started = Date.now();
    try {
      const result = await router.route(
        {
          model: `${p.id}:${model}`,
          messages: [{ role: "user", content: "Reply with the single word: ok" }],
          max_tokens: 16,
        },
        {
          strategy: "priority",
          bypassCache: true,
          // Provider Test tests ONLY the named provider: no cross-provider
          // fallback, so the error shown is that provider's own error
          // (a fallback candidate's error used to mask it).
          pinProvider: true,
          // Cookie/web-chat providers run multi-step flows (challenge
          // solvers, and the ChatGPT browser bridge drives a real page) —
          // 45s is unrealistically tight for them; API providers stay fast-fail.
          timeoutMs: p.authType === "cookie" ? 150_000 : 45_000,
        },
      );
      const latencyMs = Date.now() - started;
      if (result.providerId !== p.id) {
        // Dashboard tests must show up in Live/Activity like real traffic.
        inspector.record({
          keyId: null,
          provider: p.id,
          model,
          strategy: "test",
          status: "error",
          latencyMs,
          cached: false,
          promptTokens: 0,
          completionTokens: 0,
          costUsd: 0,
          request: [{ role: "user", content: "Reply with the single word: ok" }],
          responsePreview: `fell back to ${result.providerId}`,
        });
        store.logUsage({
          keyId: null, provider: p.id, model, requestedModel: model, promptTokens: 0, completionTokens: 0,
          latencyMs, status: "error", costUsd: 0, errorKind: "fallback",
        });
        res.json({
          ok: false,
          model,
          latencyMs,
          error: `provider ${p.id} failed — request fell back to ${result.providerId}`,
        });
        return;
      }
      const text = displayText(result.response?.choices?.[0]?.message).text;
      inspector.record({
        keyId: null,
        provider: p.id,
        model,
        strategy: "test",
        status: "ok",
        latencyMs,
        cached: result.cached === true,
        promptTokens: result.response?.usage?.prompt_tokens ?? 0,
        completionTokens: result.response?.usage?.completion_tokens ?? 0,
        costUsd: 0,
        request: [{ role: "user", content: "Reply with the single word: ok" }],
        responsePreview: text.slice(0, 500),
        accountId: result.accountId ?? null,
      });
      store.logUsage({
        keyId: null,
        provider: p.id,
        accountId: result.accountId ?? null,
        model,
        requestedModel: model,
        promptTokens: result.response?.usage?.prompt_tokens ?? 0,
        completionTokens: result.response?.usage?.completion_tokens ?? 0,
        reasoningTokens: result.response ? reasoningTokensOfResponse(result.response) : 0,
        latencyMs,
        status: "ok",
        costUsd: costUsd(p.id, model, result.response?.usage?.prompt_tokens ?? 0, result.response?.usage?.completion_tokens ?? 0),
        cached: result.cached === true,
        usageEstimated: result.usageEstimated === true,
      });
      res.json({ ok: true, model, latencyMs, text: text.slice(0, 120) });
    } catch (err) {
      inspector.record({
        keyId: null,
        provider: p.id,
        model,
        strategy: "test",
        status: "error",
        latencyMs: Date.now() - started,
        cached: false,
        promptTokens: 0,
        completionTokens: 0,
        costUsd: 0,
        request: [{ role: "user", content: "Reply with the single word: ok" }],
        responsePreview: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
      });
      store.logUsage({
        keyId: null, provider: p.id, model, requestedModel: model, promptTokens: 0, completionTokens: 0,
        latencyMs: Date.now() - started, status: "error", costUsd: 0, errorKind: classifyError(err),
      });
      const rawError = err instanceof Error ? err.message : String(err);
      res.json({
        ok: false,
        model,
        latencyMs: Date.now() - started,
        // Codex on an unprovisioned ChatGPT account fails every model with
        // one opaque upstream sentence — show the activation explanation
        // instead (test endpoint only; router errors stay untouched).
        error: p.id === "codex" ? codexTestError(rawError) : rawError,
      });
    }
  });

  app.get("/api/usage", (req: Request, res: Response) => {
    const hours = Number(req.query.hours ?? 24);
    res.json(store.usageSummary(Date.now() - hours * 3600_000));
  });

  app.get("/api/keys", (_req: Request, res: Response) => {
    res.json(
      store.listApiKeys().map((k) => ({ ...k, monthSpendUsd: store.monthSpend(k.id) })),
    );
  });

  app.delete("/api/keys/:id", (req: Request, res: Response) => {
    const ok = store.revokeApiKey(req.params.id);
    if (ok) store.audit("key.revoked", req.params.id);
    res.status(ok ? 200 : 404).json({ revoked: ok });
  });

  // ---- Provider accounts (multi-account) ----
  const publicAccount = (a: ReturnType<Store["listAccounts"]>[number]) => ({
    id: a.id,
    providerId: a.providerId,
    label: a.label,
    kind: a.kind,
    enabled: a.enabled,
    createdAt: a.createdAt,
    lastUsedAt: a.lastUsedAt,
    calls: a.calls,
    errors: a.errors,
    lastError: a.lastError,
    dailyCapUsd: a.dailyCapUsd,
    spentTodayUsd:
      a.dailyCapUsd != null
        ? store.accountDailySpend(a.id, new Date().setUTCHours(0, 0, 0, 0))
        : 0,
  });

  app.get("/api/accounts", (req: Request, res: Response) => {
    const provider = typeof req.query.provider === "string" ? req.query.provider : undefined;
    res.json({ accounts: store.listAccounts(provider).map(publicAccount) });
  });

  app.post("/api/accounts/:id", (req: Request, res: Response) => {
    const patch: { label?: string; enabled?: boolean; dailyCapUsd?: number | null } = {};
    if (typeof req.body?.label === "string" && req.body.label.trim()) patch.label = req.body.label.trim();
    if (typeof req.body?.enabled === "boolean") patch.enabled = req.body.enabled;
    if (req.body?.dailyCapUsd === null) patch.dailyCapUsd = null;
    else if (typeof req.body?.dailyCapUsd === "number" && req.body.dailyCapUsd > 0)
      patch.dailyCapUsd = req.body.dailyCapUsd;
    const ok = store.updateAccount(req.params.id, patch);
    if (ok) {
      store.audit("provider.account_updated", req.params.id, JSON.stringify(patch));
      deps.refreshProviders?.();
    }
    res.status(ok ? 200 : 404).json({ ok });
  });

  app.delete("/api/accounts/:id", (req: Request, res: Response) => {
    const acct = store.getAccount(req.params.id);
    if (!acct) {
      res.status(404).json({ error: { message: "account not found", type: "not_found" } });
      return;
    }
    if (acct.kind === "session") {
      const base = acct.providerId === "github" ? "github-copilot" : acct.providerId;
      const file = join(sessionsDir(), `${base}--${acct.id}.json`);
      if (existsSync(file)) unlinkSync(file);
    }
    store.deleteAccount(acct.id);
    store.audit("provider.account_deleted", acct.providerId, `account "${acct.label}"`);
    deps.refreshProviders?.();
    res.json({ ok: true });
  });

  // ---- Routing rules (per-model provider chains) ----
  app.get("/api/routing-rules", (_req: Request, res: Response) => {
    res.json({ rules: store.listRoutingRules() });
  });

  app.post("/api/routing-rules", (req: Request, res: Response) => {
    const pattern = typeof req.body?.pattern === "string" ? req.body.pattern.trim() : "";
    const providersIn = Array.isArray(req.body?.providers)
      ? (req.body.providers as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const known = providersIn.filter((id) => deps.registry?.get(id));
    if (!pattern || known.length === 0) {
      res.status(400).json({
        error: { message: "pattern and at least one known provider are required", type: "bad_request" },
      });
      return;
    }
    const strategy = typeof req.body?.strategy === "string" ? req.body.strategy : "";
    const rule = store.addRoutingRule({ pattern, providers: known, strategy });
    store.audit("routing.rule_added", rule.id, `${pattern} -> ${known.join(",")}`);
    res.json({ ok: true, rule });
  });

  app.post("/api/routing-rules/:id", (req: Request, res: Response) => {
    const patch: { pattern?: string; providers?: string[]; strategy?: string; enabled?: boolean } = {};
    if (typeof req.body?.pattern === "string" && req.body.pattern.trim()) patch.pattern = req.body.pattern.trim();
    if (Array.isArray(req.body?.providers)) {
      patch.providers = (req.body.providers as unknown[])
        .filter((x): x is string => typeof x === "string")
        .filter((id) => deps.registry?.get(id));
    }
    if (typeof req.body?.strategy === "string") patch.strategy = req.body.strategy;
    if (typeof req.body?.enabled === "boolean") patch.enabled = req.body.enabled;
    const ok = store.updateRoutingRule(req.params.id, patch);
    res.status(ok ? 200 : 404).json({ ok });
  });

  app.delete("/api/routing-rules/:id", (req: Request, res: Response) => {
    const ok = store.deleteRoutingRule(req.params.id);
    if (ok) store.audit("routing.rule_deleted", req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // ---- Compression preview ----
  app.post("/api/compression/preview", (req: Request, res: Response) => {
    const text = typeof req.body?.text === "string" ? req.body.text : "";
    const mode = isCompressionMode(req.body?.mode) ? req.body.mode : "stacked";
    if (!text) {
      res.status(400).json({ error: { message: "text is required", type: "bad_request" } });
      return;
    }
    res.json(compressText(text, mode));
  });

  // ---- Prompt cache ----
  app.get("/api/cache/stats", (_req: Request, res: Response) => {
    res.json({ exact: cache.stats(), semantic: deps.semantic?.stats() ?? null });
  });

  app.delete("/api/cache", (_req: Request, res: Response) => {
    cache.clear();
    deps.semantic?.clear();
    store.audit("cache.cleared");
    res.json({ cleared: true });
  });

  // ---- Database backups ----
  app.get("/api/backups", (_req: Request, res: Response) => {
    res.json({ backups: store.listBackups() });
  });

  app.post("/api/backups", (_req: Request, res: Response) => {
    try {
      const b = store.createBackup();
      store.audit("backup.created", null, b.name);
      res.json({ ok: true, backup: b });
    } catch (err) {
      res.status(500).json({ error: { message: (err as Error).message, type: "backup_failed" } });
    }
  });

  app.get("/api/backups/:name/download", (req: Request, res: Response) => {
    const p = store.backupPath(req.params.name);
    if (!p) {
      res.status(404).json({ error: { message: "backup not found", type: "not_found" } });
      return;
    }
    res.download(p, req.params.name);
  });

  app.delete("/api/backups/:name", (req: Request, res: Response) => {
    if (!store.deleteBackup(req.params.name)) {
      res.status(404).json({ error: { message: "backup not found", type: "not_found" } });
      return;
    }
    store.audit("backup.deleted", null, req.params.name);
    res.json({ ok: true });
  });

  app.post("/api/backups/:name/restore", (req: Request, res: Response) => {
    const r = store.stageRestore(req.params.name);
    if (!r.ok) {
      res.status(400).json({ error: { message: r.error ?? "restore failed", type: "bad_request" } });
      return;
    }
    store.audit("backup.restore_staged", null, req.params.name);
    res.json({ ok: true, restartRequired: true });
  });

  // ---- Circuit breakers (rotation v2) ----
  app.get("/api/circuit-breakers", (_req: Request, res: Response) => {
    res.json({ breakers: router.breakerSnapshot() });
  });

  app.post("/api/circuit-breakers/reset", (req: Request, res: Response) => {
    const key = typeof req.body?.key === "string" && req.body.key ? req.body.key : undefined;
    router.resetBreaker(key);
    store.audit("breaker.reset", null, key ?? "all");
    res.json({ ok: true });
  });

  // ---- Audit log ----
  app.get("/api/audit", (req: Request, res: Response) => {
    const limit = Math.min(Number(req.query.limit ?? 100), 500);
    res.json(store.listAudit(limit));
  });

  // ---- Workspaces (teams) ----
  app.get("/api/workspaces", (_req: Request, res: Response) => {
    res.json(store.listWorkspaces());
  });

  app.post("/api/workspaces", (req: Request, res: Response) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!name) {
      res.status(400).json({ error: { message: "name is required", type: "bad_request" } });
      return;
    }
    const ws = store.createWorkspace(name);
    store.audit("workspace.created", null, `name=${name}`);
    res.json(ws);
  });

  app.get("/api/workspaces/:id/usage", (req: Request, res: Response) => {
    const since = Date.now() - 30 * 24 * 3600 * 1000;
    res.json({
      workspace: req.params.id,
      monthToDateUsd: store.workspaceSpend(req.params.id, since),
    });
  });

  app.put("/api/keys/:id/workspace", (req: Request, res: Response) => {
    const workspaceId = typeof req.body?.workspaceId === "string" ? req.body.workspaceId : "";
    if (!workspaceId) {
      res.status(400).json({ error: { message: "workspaceId is required", type: "bad_request" } });
      return;
    }
    const ok = store.setKeyWorkspace(req.params.id, workspaceId);
    if (ok) store.audit("key.workspace", req.params.id, `workspace=${workspaceId}`);
    res.status(ok ? 200 : 404).json({ workspaceId: ok ? workspaceId : undefined });
  });

  // ---- Request inspector ----
  app.get("/api/inspector", (req: Request, res: Response) => {
    const limit = Math.min(Number(req.query.limit ?? 50), 200);
    res.json(inspector.list(limit));
  });

  // Live request monitoring (SSE): snapshot + every new inspector entry and
  // routing event as it happens. The dashboard's Live page consumes this.
  app.get("/api/live", (req: Request, res: Response) => {
    beginSseResponse(res, { "x-accel-buffering": "no" });
    const send = (event: string, data: unknown) =>
      safeStreamWrite(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("snapshot", { entries: inspector.list(50), routing: routingLog.recent(20) });
    const sendStats = () => {
      try {
        send("stats", { ...store.liveStats(), providersConnected: providers.length });
      } catch {
        /* stats are best-effort */
      }
    };
    sendStats();
    const statsTimer = setInterval(sendStats, 5_000);
    const unsubEntry = inspector.subscribe((entry) => send("request", entry));
    const unsubRouting = routingLog.subscribe((event) => send("routing", event));
    let liveClosed = false;
    const cleanupLive = () => {
      if (liveClosed) return;
      liveClosed = true;
      clearInterval(heartbeat);
      clearInterval(statsTimer);
      unsubEntry();
      unsubRouting();
    };
    const heartbeat = setInterval(() => {
      if (!safeStreamWrite(res, ": ping\n\n")) cleanupLive();
    }, 20_000);
    req.on("close", cleanupLive);
    res.on("close", cleanupLive);
  });

  app.get("/api/inspector/:id", (req: Request, res: Response) => {
    const e = inspector.get(req.params.id);
    if (!e) {
      res.status(404).json({ error: { message: "not found", type: "not_found" } });
      return;
    }
    res.json(e);
  });

  // Re-execute a captured request (admin-gated via /api/* when ADMIN_KEY is set).
  app.post("/api/inspector/:id/replay", async (req: Request, res: Response) => {
    const e = inspector.get(req.params.id);
    if (!e) {
      res.status(404).json({ error: { message: "not found", type: "not_found" } });
      return;
    }
    if (!e.fullBody) {
      res.status(400).json({
        error: { message: "replay unavailable: full request body was not captured", type: "bad_request" },
      });
      return;
    }
    try {
      const strat = isStrategyName(e.strategy) ? e.strategy : undefined;
      const out = await replayEntry(e, (body, opts) =>
        router.route(body, strat ? { ...opts, strategy: strat } : opts),
      );
      res.json(out);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(502).json({ error: { message, type: "upstream_error" } });
    }
  });

  // ---- Playground (fan-out compare) ----
  const PlaygroundBody = z.object({
    messages: z.array(z.object({
      role: z.enum(["system", "user", "assistant"]),
      content: z.union([z.string(), z.array(ContentPart), z.null()]),
    })).min(1),
    providers: z.array(z.string()).min(1),
    max_tokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
  });

  app.post("/api/playground", async (req: Request, res: Response) => {
    const parsed = PlaygroundBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: { message: parsed.error.message, type: "bad_request" } });
      return;
    }
    const { providers: ids, ...rest } = parsed.data;
    const selected = providers.filter((p) => ids.includes(p.id));
    if (selected.length === 0) {
      res.status(400).json({ error: { message: "no matching connected providers", type: "bad_request" } });
      return;
    }
    const results = await fanout(selected, { model: "auto", ...rest }, router);
    // Playground traffic counts like real traffic: inspector (→ Live/Logs)
    // + usage_log (→ Analytics).
    for (const r of results) {
      const promptTokens = r.promptTokens ?? 0;
      const completionTokens = r.completionTokens ?? 0;
      inspector.record({
        keyId: null,
        provider: r.providerId,
        model: r.model,
        strategy: "playground",
        status: r.ok ? "ok" : "error",
        latencyMs: r.latencyMs,
        cached: false,
        promptTokens,
        completionTokens,
        costUsd: r.ok ? costUsd(r.providerId, r.model, promptTokens, completionTokens) : 0,
        request: rest.messages.map((m) => ({ role: m.role, content: contentText(m.content) })),
        responsePreview: r.ok ? (r.text ?? "").slice(0, 500) : (r.error ?? "").slice(0, 500),
      });
      store.logUsage({
        keyId: null,
        provider: r.providerId,
        model: r.model,
        requestedModel: `${r.providerId}:${r.model}`,
        promptTokens,
        completionTokens,
        reasoningTokens: r.reasoningTokens ?? 0,
        latencyMs: r.latencyMs,
        status: r.ok ? "ok" : "error",
        costUsd: r.ok ? costUsd(r.providerId, r.model, promptTokens, completionTokens) : 0,
        usageEstimated: r.usageEstimated === true,
        errorKind: r.ok
          ? undefined
          : (r.error ?? "").includes("fell back to")
            ? "fallback"
            : classifyError(r.error ?? ""),
      });
    }
    res.json({ results });
  });

  // ---- Model auto-discovery ----
  app.get("/api/providers/:id/discover", async (req: Request, res: Response) => {
    const p = providers.find((x) => x.id === req.params.id);
    if (!p) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    try {
      // Codex has no {baseUrl}/models listing — the authoritative list is
      // OpenAI's Codex backend, bound to the connected ChatGPT account.
      // Ask it live with the stored OAuth session instead of serving the
      // built-in catalog as if it were discovered.
      if (p.id === "codex") {
        let creds: CodexCreds | null = null;
        try {
          creds = await resolveCodexCreds();
        } catch {
          creds = null; // no session — fall through to generic/catch behavior
        }
        if (creds) {
          const headers: Record<string, string> = {
            authorization: `Bearer ${creds.accessToken}`,
            originator: CODEX_ORIGINATOR,
          };
          if (creds.accountId) headers["chatgpt-account-id"] = creds.accountId;
          const r = await fetch(
            `${CODEX_MODELS_URL}?client_version=${encodeURIComponent(codexClientVersion())}`,
            { headers, signal: AbortSignal.timeout(15000) },
          );
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const liveList = parseCodexModelsPayload(await r.json());
          if (liveList.length > 0) {
            // Authoritative for this account: REPLACE the stored set.
            store.setSetting("discovered_models:codex", JSON.stringify(liveList));
            p.models = liveList;
            store.audit("provider.models_discovered", p.id, `${liveList.length} models (live)`);
            res.json({
              provider: "codex",
              models: liveList,
              live: true,
              note: `live from OpenAI — ${liveList.length} model(s) available to this ChatGPT account`,
            });
            return;
          }
          // HTTP 200 but zero models: Codex is not provisioned on this
          // account. Keep the catalog visible (wiping it would look like
          // data loss) but say plainly that those models will fail.
          res.json({
            provider: "codex",
            models: p.models,
            live: true,
            liveModels: 0,
            note: "OpenAI reports 0 Codex models for this ChatGPT account — Codex is not active on it yet (open chatgpt.com/codex once to activate). The listed models are the built-in catalog and will keep failing until the account has Codex access.",
          });
          return;
        }
      }
      let models: string[] = [];
      if (p.wireFormat === "anthropic") {
        const r = await fetch(`${p.baseUrl}/v1/models`, {
          headers: anthropicHeaders(p.apiKey),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        models = ((await r.json()) as any).data?.map((m: any) => m.id) ?? [];
      } else if (p.wireFormat === "gemini") {
        const r = await fetch(`${p.baseUrl}/v1beta/models?key=${encodeURIComponent(p.apiKey)}`, {
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        models = ((await r.json()) as any).models?.map((m: any) => m.name?.replace("models/", "")) ?? [];
      } else {
        const headers: Record<string, string> = {};
        if (p.apiKey) headers.authorization = `Bearer ${p.apiKey}`;
        const r = await fetch(`${p.baseUrl}/models`, {
          headers,
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        models = ((await r.json()) as any).data?.map((m: any) => m.id) ?? [];
      }
      const found = models.filter(Boolean);
      // Persist discovered models: previously they lived only in the
      // dashboard's React state / the in-memory provider object, so a page
      // refresh or gateway restart lost them. They are stored per provider
      // and unioned back in on every provider refresh (see server.ts).
      const prev = JSON.parse(store.getSetting(`discovered_models:${p.id}`) ?? "[]") as string[];
      const stored = [...new Set([...prev, ...found])];
      store.setSetting(`discovered_models:${p.id}`, JSON.stringify(stored));
      p.models = [...new Set([...p.models, ...found])];
      store.audit("provider.models_discovered", p.id, `${found.length} models`);
      res.json({ provider: p.id, models: p.models });
    } catch (err) {
      // Many providers (OAuth/Cloud Code/cookie/special) expose NO model
      // listing endpoint — discovery there used to hard-fail with a 502,
      // which looked like the gateway itself was down. Fall back to the
      // provider's known models instead; only a provider with no known
      // models at all still surfaces the upstream error.
      if (p.models.length > 0) {
        const prev = JSON.parse(store.getSetting(`discovered_models:${p.id}`) ?? "[]") as string[];
        store.setSetting(
          `discovered_models:${p.id}`,
          JSON.stringify([...new Set([...prev, ...p.models])]),
        );
        res.json({ provider: p.id, models: p.models, note: "upstream listing unavailable — known models" });
        return;
      }
      res.status(502).json({
        error: { message: `discovery failed: ${err instanceof Error ? err.message : String(err)}`, type: "upstream_error" },
      });
    }
  });

  app.post("/api/providers/:id/models/import", (req: Request, res: Response) => {
    const def = providers.find((x) => x.id === req.params.id);
    if (!def) {
      res.status(404).json({ error: { message: "unknown provider", type: "not_found" } });
      return;
    }
    const models = Array.isArray(req.body?.models)
      ? req.body.models.filter((m: unknown): m is string => typeof m === "string" && m.length > 0)
      : [];
    if (models.length === 0) {
      res.status(400).json({ error: { message: "models[] is required", type: "bad_request" } });
      return;
    }
    def.models = [...new Set([...def.models, ...models])];
    const prev = JSON.parse(store.getSetting(`discovered_models:${def.id}`) ?? "[]") as string[];
    store.setSetting(
      `discovered_models:${def.id}`,
      JSON.stringify([...new Set([...prev, ...models])]),
    );
    res.json({ provider: def.id, models: def.models });
  });

  // ---- Costs ----
  app.get("/api/costs/summary", (_req: Request, res: Response) => {
    const d = new Date();
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    const agg = store.usageSummary(start);
    const byProvider = agg.map((r) => ({
      provider: r.provider,
      model: r.model,
      requests: r.requests,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      costUsd: Math.round(r.costUsd * 1e6) / 1e6,
      priced: priceInfo(r.provider, r.model) != null,
    }));
    const totalRequests = agg.reduce((s, r) => s + r.requests, 0);
    const pricedRequests = agg
      .filter((r) => priceInfo(r.provider, r.model) != null)
      .reduce((s, r) => s + r.requests, 0);
    res.json({
      monthToDateUsd: Math.round(store.totalMonthSpend() * 1e6) / 1e6,
      byProvider,
      coverage: {
        pricedRequests,
        totalRequests,
        pct: totalRequests > 0 ? Math.round((pricedRequests / totalRequests) * 1000) / 10 : 100,
      },
      forecast: store.forecastMonthly(),
    });
  });

  // ---- Pricing table (built-ins + user overrides) ----
  app.get("/api/costs/pricing", (_req: Request, res: Response) => {
    let overrides: Record<string, { input: number; output: number }> = {};
    try {
      overrides = JSON.parse(store.getSetting("price_overrides") ?? "{}") as typeof overrides;
    } catch {
      overrides = {};
    }
    res.json({ ...pricingCatalog(), overrides });
  });

  app.post("/api/costs/pricing/override", (req: Request, res: Response) => {
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    const input = Number(req.body?.input);
    const output = Number(req.body?.output);
    if (!key || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
      res.status(400).json({
        error: { message: "key plus non-negative input/output prices are required", type: "bad_request" },
      });
      return;
    }
    let overrides: Record<string, { input: number; output: number }> = {};
    try {
      overrides = JSON.parse(store.getSetting("price_overrides") ?? "{}") as typeof overrides;
    } catch {
      overrides = {};
    }
    overrides[key] = { input, output };
    store.setSetting("price_overrides", JSON.stringify(overrides));
    setPriceOverrides(overrides);
    store.audit("pricing.override_set", key, `${input}/${output}`);
    res.json({ ok: true, overrides });
  });

  app.delete("/api/costs/pricing/override", (req: Request, res: Response) => {
    const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    let overrides: Record<string, { input: number; output: number }> = {};
    try {
      overrides = JSON.parse(store.getSetting("price_overrides") ?? "{}") as typeof overrides;
    } catch {
      overrides = {};
    }
    delete overrides[key];
    store.setSetting("price_overrides", JSON.stringify(overrides));
    setPriceOverrides(overrides);
    store.audit("pricing.override_removed", key);
    res.json({ ok: true, overrides });
  });

  app.get("/api/costs/forecast", (_req: Request, res: Response) => {
    res.json({ daily: store.dailySpend(7), ...store.forecastMonthly() });
  });

  app.get("/api/costs/export", (_req: Request, res: Response) => {
    const rows = store.usageSummary(0);
    const csv = [
      "provider,model,requests,prompt_tokens,completion_tokens,errors",
      ...rows.map((r) =>
        [r.provider, r.model, r.requests, r.promptTokens, r.completionTokens, r.errors].join(","),
      ),
    ].join("\n");
    res.setHeader("content-type", "text/csv");
    res.setHeader("content-disposition", "attachment; filename=llmswitch-usage.csv");
    res.send(csv);
  });

  // ---- Key budgets ----
  app.put("/api/keys/:id/budget", (req: Request, res: Response) => {
    const v = req.body?.budgetUsd;
    const budget = v === null ? null : typeof v === "number" && v >= 0 ? v : undefined;
    if (budget === undefined) {
      res.status(400).json({ error: { message: "budgetUsd must be a number >= 0 or null", type: "bad_request" } });
      return;
    }
    const ok = store.setBudget(req.params.id, budget);
    if (ok) store.audit("key.budget", req.params.id, `budget=${budget}`);
    res.status(ok ? 200 : 404).json({ budgetUsd: budget });
  });

  app.post("/api/keys", (req: Request, res: Response) => {
    const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : "default";
    const budgetUsd = typeof req.body?.budgetUsd === "number" && req.body.budgetUsd >= 0 ? req.body.budgetUsd : null;
    const { record, key } = store.createApiKey(name, 600, budgetUsd);
    store.audit("key.created", record.id, `name=${name}`);
    // raw key returned ONCE
    res.json({ ...record, key });
  });

  // ---- MITM debugging proxy (admin-gated via /api/* when ADMIN_KEY is set) ----
  registerMitmRoutes(app, { providers, inspector, store });

  // ---- Antigravity browser OAuth (callback exempt from admin gate; state-protected) ----
  registerAntigravityOAuthRoutes(app, { config, store, fetchFn: deps.fetchFn, onCredentialsChanged: deps.refreshProviders });

  // ---- Claude + Codex PKCE browser OAuth (same exemptions; mock-tested, needs live login) ----
  registerProviderOAuthRoutes(app, CLAUDE_OAUTH_FLOW, { config, store, fetchFn: deps.fetchFn, onCredentialsChanged: deps.refreshProviders });
  registerProviderOAuthRoutes(app, CODEX_OAUTH_FLOW, { config, store, fetchFn: deps.fetchFn, onCredentialsChanged: deps.refreshProviders });

  // ---- Skills (reusable system-prompt packs) ----
  const skills = new SkillRegistry();
  app.get("/api/skills", (_req: Request, res: Response) => {
    res.json({
      skills: skills.list().map((s) => ({
        name: s.name,
        description: s.description,
        model: s.model ?? null,
        source: s.source,
      })),
    });
  });
  app.post("/api/skills", (req: Request, res: Response) => {
    const b = req.body ?? {};
    try {
      const s = skills.save({
        name: String(b.name ?? ""),
        description: typeof b.description === "string" ? b.description : "",
        instructions: String(b.instructions ?? ""),
        model: typeof b.model === "string" ? b.model : undefined,
      });
      store.audit("skill.created", req.apiKey?.id ?? null, `name=${s.name}`);
      res.status(201).json({ name: s.name, description: s.description, model: s.model ?? null });
    } catch (e) {
      res.status(400).json({ error: { message: (e as Error).message, type: "bad_request" } });
    }
  });
  app.delete("/api/skills/:name", (req: Request, res: Response) => {
    const ok = skills.delete(req.params.name);
    if (ok) store.audit("skill.deleted", req.apiKey?.id ?? null, `name=${req.params.name}`);
    res.status(ok ? 200 : 404).json({ deleted: ok });
  });
  app.post("/v1/skills/:name/run", async (req: Request, res: Response) => {
    const skill = skills.get(req.params.name);
    if (!skill) {
      res.status(404).json({ error: { message: `unknown skill: ${req.params.name}`, type: "not_found" } });
      return;
    }
    const input = typeof req.body?.input === "string" ? req.body.input : "";
    if (!input.trim()) {
      res.status(400).json({ error: { message: "input is required", type: "bad_request" } });
      return;
    }
    const model = typeof req.body?.model === "string" ? req.body.model : undefined;
    const requestedModel = model ?? skill.model ?? "auto";
    try {
      const r = await skills.run(skill, input, router, model);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: r.providerId,
        model: r.model,
        requestedModel,
        promptTokens: r.usage.prompt_tokens,
        completionTokens: r.usage.completion_tokens,
        latencyMs: r.latencyMs,
        status: "ok",
        costUsd: r.costUsd,
        cached: r.cached,
        usageEstimated: r.usageEstimated,
      });
      res.json({
        skill: r.skill,
        output: r.output,
        provider: r.providerId,
        model: r.model,
        usage: r.usage,
        cost_usd: r.costUsd,
      });
    } catch (e) {
      const attempt = failedAttempt(e, requestedModel);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        model: attempt.model,
        requestedModel,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: 0,
        status: "error",
        errorKind: attempt.errorKind,
      });
      res.status(502).json({ error: { message: (e as Error).message, type: "upstream_error" } });
    }
  });

  // ---- Combo chains (sequential multi-model pipelines) ----
  app.get("/api/combos", (_req: Request, res: Response) => {
    res.json({
      combos: store.listCombos().map((c) => ({
        name: c.name,
        description: c.description ?? null,
        kind: c.kind ?? (c.targets ? "router" : "pipeline"),
        strategy: c.strategy ?? null,
        targets: c.targets ?? null,
        steps: c.steps ?? null,
        config: c.config ?? null,
        enabled: c.enabled !== false,
      })),
    });
  });
  app.post("/api/combos", (req: Request, res: Response) => {
    try {
      const v = validateAnyCombo(req.body);
      if (v.kind === "router") {
        store.saveCombo(v.name, {
          description: v.description,
          kind: "router",
          strategy: v.strategy,
          targets: v.targets,
          config: v.config,
          enabled: v.enabled,
        });
        store.audit("combo.created", req.apiKey?.id ?? null, `name=${v.name} kind=router`);
        res.status(201).json({ name: v.name, kind: "router", strategy: v.strategy, targets: v.targets });
      } else {
        store.saveCombo(v.name, { description: v.description, kind: "pipeline", steps: v.steps });
        store.audit("combo.created", req.apiKey?.id ?? null, `name=${v.name} kind=pipeline`);
        res.status(201).json({ name: v.name, kind: "pipeline", steps: v.steps });
      }
    } catch (e) {
      res.status(400).json({ error: { message: (e as Error).message, type: "bad_request" } });
    }
  });
  // OmniRoute-style combo test: probe EVERY target individually and
  // report which one the combo would resolve to (first healthy target).
  async function testComboTargets(name: string, message: string) {
    const def = store.getCombo(name);
    // Pipeline combos have steps, not targets: Test runs the pipeline
    // end-to-end (same execution as /v1/combos/:name/run) and reports
    // each step like a router target result.
    if (def && def.kind === "pipeline" && def.steps && def.steps.length > 0) {
      const started = Date.now();
      try {
        const combo: Combo = { name: def.name, description: def.description, steps: def.steps, createdAt: def.createdAt };
        const r = await runCombo(combo, message, router);
        const last = r.steps[r.steps.length - 1];
        return {
          ok: true,
          combo: name,
          kind: "pipeline",
          resolvedBy: { steps: r.steps.length, provider: last?.providerId, model: last?.model },
          results: r.steps.map((s) => ({
            target: s.model,
            step: s.step,
            ok: true,
            provider: s.providerId,
            model: s.model,
            latencyMs: s.latencyMs,
            text: (s.output ?? "").slice(0, 120),
          })),
          provider: last?.providerId,
          model: last?.model,
          latencyMs: Date.now() - started,
          text: (last?.output ?? "").slice(0, 120),
        };
      } catch (e) {
        return {
          ok: false,
          combo: name,
          kind: "pipeline",
          resolvedBy: null,
          results: [{ target: def.steps[0]?.model ?? name, ok: false, latencyMs: Date.now() - started, error: (e as Error).message.slice(0, 200) }],
          latencyMs: Date.now() - started,
          text: "",
        };
      }
    }
    let targets: Array<{ model: string; accountId?: string | null }> | null = null;
    if (def && (def.kind === "router" || def.targets)) {
      targets = def.targets ?? [];
    } else if (name.startsWith("auto/")) {
      const template = autoTemplate(name);
      if (template) {
        const health = new Map(
          router.breakerSnapshot().map((b) => [b.key, { open: b.open, failures: b.failures }]),
        );
        targets = buildAutoTargets(template, providers, 6, health);
      }
    }
    if (!targets) return null;
    const norm = (m: string) => {
      if (m.includes(":")) return m;
      const slash = m.indexOf("/");
      if (slash > 0 && providers.some((p) => p.id === m.slice(0, slash))) {
        return `${m.slice(0, slash)}:${m.slice(slash + 1)}`;
      }
      return m;
    };
    const results: Array<Record<string, unknown>> = [];
    let resolvedBy: Record<string, unknown> | null = null;
    for (const t of targets) {
      const started = Date.now();
      // Cookie/web-chat targets (DDG solver, the ChatGPT browser bridge)
      // legitimately need longer than 30s; API targets stay fast-fail.
      const targetProvider = providers.find((p) => norm(t.model).startsWith(`${p.id}:`));
      const targetTimeout = targetProvider?.authType === "cookie" ? 90_000 : 30_000;
      try {
        const r = await router.route(
          { model: norm(t.model), messages: [{ role: "user", content: message }] },
          { bypassCache: true, timeoutMs: targetTimeout, forceAccountId: t.accountId ?? undefined },
        );
        const entry = {
          target: t.model,
          accountId: t.accountId ?? null,
          ok: true,
          provider: r.providerId,
          model: r.model,
          latencyMs: Date.now() - started,
          text: (r.response?.choices?.[0]?.message?.content ?? "").slice(0, 120),
        };
        results.push(entry);
        if (!resolvedBy) {
          resolvedBy = { target: t.model, provider: r.providerId, model: r.model };
        }
      } catch (e) {
        results.push({
          target: t.model,
          accountId: t.accountId ?? null,
          ok: false,
          latencyMs: Date.now() - started,
          error: (e as Error).message.slice(0, 200),
        });
      }
    }
    const first = results.find((r) => r.ok);
    return {
      ok: results.some((r) => r.ok),
      combo: name,
      resolvedBy,
      results,
      // legacy single-result fields (first healthy target)
      provider: first?.provider,
      model: first?.model,
      latencyMs: first?.latencyMs,
      text: first?.text,
    };
  }
  app.post("/api/combos/:name/test", async (req: Request, res: Response) => {
    const message = typeof req.body?.message === "string" && req.body.message ? req.body.message : "Say ok";
    const out = await testComboTargets(req.params.name, message);
    if (!out) {
      res.status(404).json({ error: { message: "unknown router combo", type: "not_found" } });
      return;
    }
    res.json(out);
  });
  // Body-name variant (combo names may contain "/").
  app.post("/api/combos/test", async (req: Request, res: Response) => {
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const message = typeof req.body?.message === "string" && req.body.message ? req.body.message : "Say ok";
    const out = name ? await testComboTargets(name, message) : null;
    if (!out) {
      res.status(404).json({ error: { message: "unknown router combo", type: "not_found" } });
      return;
    }
    res.json(out);
  });
  // Built-in auto/* catalog with live candidate counts (dashboard).
  app.get("/api/combos/auto-catalog", (_req: Request, res: Response) => {
    res.json({
      templates: AUTO_TEMPLATES.map((t) => ({
        id: t.id,
        title: t.title,
        tags: t.tags,
        systemPrompt: t.systemPrompt,
        strategy: "weighted",
        candidates: buildAutoTargets(t, providers).length,
      })),
    });
  });
  app.delete("/api/combos/:name", (req: Request, res: Response) => {
    const ok = store.deleteCombo(req.params.name);
    if (ok) store.audit("combo.deleted", req.apiKey?.id ?? null, `name=${req.params.name}`);
    res.status(ok ? 200 : 404).json({ deleted: ok });
  });
  // Query variant for names containing "/".
  app.delete("/api/combos", (req: Request, res: Response) => {
    const name = typeof req.query.name === "string" ? req.query.name : "";
    const ok = name ? store.deleteCombo(name) : false;
    if (ok) store.audit("combo.deleted", req.apiKey?.id ?? null, `name=${name}`);
    res.status(ok ? 200 : 404).json({ deleted: ok });
  });
  app.post("/v1/combos/:name/run", async (req: Request, res: Response) => {
    const def = store.getCombo(req.params.name);
    if (!def) {
      res.status(404).json({ error: { message: `unknown combo: ${req.params.name}`, type: "not_found" } });
      return;
    }
    if (!def.steps || def.steps.length === 0) {
      res.status(400).json({
        error: {
          message: `"${def.name}" is a router combo — call it as a model via /v1/chat/completions (model: "${def.name}")`,
          type: "bad_request",
        },
      });
      return;
    }
    const input = typeof req.body?.input === "string" ? req.body.input : "";
    if (!input.trim()) {
      res.status(400).json({ error: { message: "input is required", type: "bad_request" } });
      return;
    }
    try {
      const combo: Combo = { name: def.name, description: def.description, steps: def.steps!, createdAt: def.createdAt };
      const r = await runCombo(combo, input, router);
      for (const s of r.steps) {
        store.logUsage({
          keyId: req.apiKey?.id ?? null,
          provider: s.providerId,
          model: s.resolvedModel,
          requestedModel: s.model,
          promptTokens: s.usage.prompt_tokens,
          completionTokens: s.usage.completion_tokens,
          latencyMs: s.latencyMs,
          status: "ok",
          costUsd: s.costUsd,
          cached: s.cached,
          usageEstimated: s.usageEstimated,
        });
      }
      res.json({
        combo: r.combo,
        steps: r.steps.map((s) => ({
          step: s.step,
          model: s.model,
          provider: s.providerId,
          output: s.output,
          usage: s.usage,
          cost_usd: s.costUsd,
          latency_ms: s.latencyMs,
        })),
        total_cost_usd: r.totalCostUsd,
        total_latency_ms: r.totalLatencyMs,
      });
    } catch (e) {
      const attempt = failedAttempt(e, def.name);
      store.logUsage({
        keyId: req.apiKey?.id ?? null,
        provider: attempt.provider,
        model: attempt.model,
        requestedModel: def.name,
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: 0,
        status: "error",
        errorKind: attempt.errorKind,
      });
      res.status(502).json({ error: { message: (e as Error).message, type: "upstream_error" } });
    }
  });

  // Last resort: an error reaching here after headers were sent must end
  // the response, never attempt a second one (ERR_HTTP_HEADERS_SENT).
  app.use(terminalErrorMiddleware);
}
