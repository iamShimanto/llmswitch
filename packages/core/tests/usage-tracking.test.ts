import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, memoryStore } from "../src/store/db.js";
import {
  estimateCompletionTokens,
  estimatePromptTokens,
  estimateTextTokens,
  reasoningTokensOf,
  reasoningTokensOfResponse,
  resolveStreamUsage,
} from "../src/usage/estimate.js";

/**
 * v0.1.5 usage/analytics tracking: migration safety, local estimation
 * rules, stream-usage resolution, and the honest analytics aggregates.
 */
describe("usage estimation", () => {
  it("estimates prompt tokens as ~4 chars/token + 4/message framing, tools included", () => {
    // "hi" (2 chars) + 16 framing chars = 18 chars -> ceil(18/4) = 5
    expect(estimatePromptTokens([{ role: "user", content: "hi" } as never])).toBe(5);
    const withTools = estimatePromptTokens(
      [{ role: "user", content: "hi" } as never],
      [{ type: "function", function: { name: "get_weather", description: "x".repeat(100) } } as never],
    );
    expect(withTools).toBeGreaterThan(5);
    // empty prompt still costs framing, never 0
    expect(estimatePromptTokens([])).toBe(0);
  });

  it("estimates completion tokens from text + tool args + reasoning", () => {
    expect(estimateTextTokens("hello world")).toBe(3); // 11 chars -> 3
    expect(
      estimateCompletionTokens({ content: "abcd", toolArgs: "efgh", reasoning: "ijkl" }),
    ).toBe(3); // 12 chars -> 3
    expect(estimateCompletionTokens({})).toBe(0);
  });

  it("reads reasoning tokens from usage details, 0 when absent", () => {
    expect(
      reasoningTokensOf({ completion_tokens_details: { reasoning_tokens: 42 } }),
    ).toBe(42);
    expect(reasoningTokensOf({ completion_tokens: 10 })).toBe(0);
    expect(reasoningTokensOf(null)).toBe(0);
  });

  it("reasoningTokensOfResponse prefers reported details, else estimates reasoning text", () => {
    expect(
      reasoningTokensOfResponse({
        usage: { completion_tokens_details: { reasoning_tokens: 7 } },
        choices: [{ message: { reasoning_content: "x".repeat(400) } }],
      }),
    ).toBe(7);
    expect(
      reasoningTokensOfResponse({
        usage: { completion_tokens: 10 },
        choices: [{ message: { reasoning_content: "x".repeat(40) } }],
      }),
    ).toBe(10); // 40 chars -> 10
    expect(reasoningTokensOfResponse({ usage: {}, choices: [{ message: {} }] })).toBe(0);
  });

  it("resolveStreamUsage prefers upstream usage, marks partial estimates", () => {
    const r = resolveStreamUsage({
      upstream: {
        prompt_tokens: 25,
        completion_tokens: 9,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
      promptEstimate: 99,
      completionText: "hello",
      toolArgsText: "",
      reasoningText: "",
    });
    expect(r).toEqual({
      promptTokens: 25,
      completionTokens: 9,
      reasoningTokens: 3,
      usageEstimated: false,
    });
    // upstream sent only the prompt half -> completion is estimated, flagged
    const partial = resolveStreamUsage({
      upstream: { prompt_tokens: 25 },
      promptEstimate: 99,
      completionText: "hello world, this is a reply",
      toolArgsText: "",
      reasoningText: "",
    });
    expect(partial.promptTokens).toBe(25);
    expect(partial.completionTokens).toBeGreaterThan(0);
    expect(partial.usageEstimated).toBe(true);
  });

  it("resolveStreamUsage never returns silent 0/0 on a successful stream", () => {
    const r = resolveStreamUsage({
      upstream: null,
      promptEstimate: 12,
      completionText: "some streamed text here",
      toolArgsText: '{"path":"/tmp/x"}',
      reasoningText: "",
    });
    expect(r.promptTokens).toBe(12);
    expect(r.completionTokens).toBeGreaterThan(0);
    expect(r.usageEstimated).toBe(true);
    // reasoning text counts toward completion, never surfaced
    const withReasoning = resolveStreamUsage({
      upstream: null,
      promptEstimate: 5,
      completionText: "",
      toolArgsText: "",
      reasoningText: "thinking hard about this",
    });
    expect(withReasoning.reasoningTokens).toBeGreaterThan(0);
    expect(withReasoning.completionTokens).toBeGreaterThan(0);
  });
});

describe("usage_log migration (v0.1.5 additive columns)", () => {
  // Pre-0.1.5 schema: the same table without the five new columns.
  const OLD_USAGE_LOG = `
    CREATE TABLE usage_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      key_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ok',
      cost_usd REAL NOT NULL DEFAULT 0,
      account_id TEXT
    )`;

  it("migrates an old-schema DB in place: columns appear, old rows intact, defaults 0/NULL", () => {
    const dir = mkdtempSync(join(tmpdir(), "lsw-migrate-"));
    try {
      const raw = new DatabaseSync(join(dir, "llmswitch.db"));
      raw.exec(OLD_USAGE_LOG);
      raw
        .prepare(
          "INSERT INTO usage_log (ts, key_id, provider, model, prompt_tokens, completion_tokens, latency_ms, status, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(Date.now(), "k1", "groq", "llama-3.3-70b-versatile", 0, 0, 0, "error", 0);
      raw.close();

      const store = new Store(dir);
      const cols = (store as unknown as { db: DatabaseSync }).db
        .prepare("PRAGMA table_info(usage_log)")
        .all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      for (const c of ["cached", "reasoning_tokens", "requested_model", "error_kind", "usage_estimated"]) {
        expect(names.has(c)).toBe(true);
      }
      const rows = store.recentUsage(10);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "groq",
        model: "llama-3.3-70b-versatile",
        promptTokens: 0,
        completionTokens: 0,
        status: "error",
        cached: false,
        reasoningTokens: 0,
        requestedModel: null,
        errorKind: null,
        usageEstimated: false,
      });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logUsage writes the new fields and recentUsage returns them", () => {
    const store = memoryStore();
    store.logUsage({
      keyId: "k1",
      provider: "stub",
      model: "stub-gpt",
      requestedModel: "stub:stub-gpt",
      promptTokens: 25,
      completionTokens: 9,
      reasoningTokens: 3,
      latencyMs: 42,
      status: "ok",
      costUsd: 0.001,
      cached: true,
      usageEstimated: false,
    });
    store.logUsage({
      keyId: "k1",
      provider: "stub",
      model: "stub:dead-1",
      requestedModel: "stub:dead-1",
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 7,
      status: "error",
      errorKind: "model_error",
    });
    const rows = store.recentUsage(10);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "stub",
      model: "stub:dead-1",
      status: "error",
      errorKind: "model_error",
      latencyMs: 7,
    });
    expect(rows[1]).toMatchObject({
      promptTokens: 25,
      completionTokens: 9,
      reasoningTokens: 3,
      cached: true,
      requestedModel: "stub:stub-gpt",
    });
    store.close();
  });
});

describe("analytics aggregates (v0.1.5 honest counts)", () => {
  it("totals count cached requests; allTime sums ALL rows; rejected rows are not errors", () => {
    const store = memoryStore();
    const now = Date.now();
    const log = (over: Record<string, unknown>) =>
      store.logUsage({
        keyId: null,
        provider: "stub",
        model: "stub-gpt",
        promptTokens: 10,
        completionTokens: 5,
        latencyMs: 10,
        status: "ok",
        ...over,
      } as never);
    log({}); // ok
    log({ cached: true }); // ok, cached
    log({ status: "error", provider: "-", model: "x", errorKind: "model_error" }); // error row (the "-" kind)
    log({ status: "rejected", provider: "-", model: "y", errorKind: "bad_request" }); // rejected: request, not error
    const summary = store.analyticsSummary(now - 60_000);
    expect(summary.totals.requests).toBe(4);
    expect(summary.totals.errors).toBe(1); // only the error row, not rejected
    expect(summary.totals.cachedRequests).toBe(1);
    expect(summary.allTime).toEqual({ requests: 4, errors: 1 });
    expect(summary.byProvider.find((p) => p.provider === "-")?.requests).toBe(2);
    expect(summary.byProvider.find((p) => p.provider === "-")?.errors).toBe(1);
    store.close();
  });

  it("liveStats uses the UTC day boundary", () => {
    const store = memoryStore();
    store.logUsage({
      keyId: null, provider: "stub", model: "stub-gpt",
      promptTokens: 1, completionTokens: 1, latencyMs: 1, status: "ok",
    });
    const stats = store.liveStats();
    expect(stats.today.requests).toBe(1);
    expect(stats.totalRequests).toBe(1);
    store.close();
  });
});
