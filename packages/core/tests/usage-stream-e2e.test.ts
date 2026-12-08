import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/db.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { ResolvedProvider } from "../src/providers/types.js";

/**
 * v0.1.5 usage-tracking e2e: boots the REAL gateway against an inline
 * stub upstream and proves every streamed/logged path records real (or
 * locally-estimated, never 0/0) tokens, cache hits, and failed calls.
 */
describe("usage tracking e2e", () => {
  let upstream: Server;
  let server: Server;
  let store: Store;
  let dir: string;
  let port: number;
  let key: string;

  /** Stub controls, reset per test. */
  let emitUsageChunk = false;
  let failModel: string | null = null;
  let lastUpstreamBody: Record<string, unknown> | null = null;

  const MODEL = "stub-gpt";
  const STREAM_USAGE = { prompt_tokens: 25, completion_tokens: 9, total_tokens: 34 };

  async function boot() {
    upstream = createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        lastUpstreamBody = body;
        if (req.method === "GET" && req.url === "/v1/models") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "stub" }] }));
          return;
        }
        if (body.model === failModel) {
          res.writeHead(410, { "content-type": "text/plain" });
          res.end("model retired");
          return;
        }
        const chunk = (delta: unknown, finish: string | null, extra: unknown = {}) => ({
          id: "chatcmpl-stub-1",
          object: "chat.completion.chunk",
          created: 1,
          model: MODEL,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(extra as Record<string, unknown>),
        });
        if (body.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
          const chunks = hasTools
            ? [
                chunk({ role: "assistant", content: "" }, null),
                chunk({ tool_calls: [{ index: 0, id: "call_stub_1", type: "function", function: { name: "Write", arguments: "" } }] }, null),
                chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }, null),
                chunk({ tool_calls: [{ index: 0, function: { arguments: '"/tmp/x","content":"OK"}' } }] }, null),
                chunk({}, "tool_calls"),
              ]
            : [
                chunk({ role: "assistant", content: "Hello " }, null),
                chunk({ content: "world" }, null),
                chunk({}, "stop"),
              ];
          for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
          if (emitUsageChunk) res.write(`data: ${JSON.stringify(chunk({}, null, { usage: STREAM_USAGE }))}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-stub-1",
            model: MODEL,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: Array.isArray(body.tools) && body.tools.length > 0 ? null : "Hello world",
                  ...(Array.isArray(body.tools) && body.tools.length > 0
                    ? { tool_calls: [{ id: "call_stub_1", type: "function", function: { name: "Write", arguments: '{"path":"/tmp/x"}' } }] }
                    : {}),
                },
                finish_reason: Array.isArray(body.tools) && body.tools.length > 0 ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as { port: number }).port;

    process.env.ADMIN_KEY = "usage-e2e-admin";
    dir = mkdtempSync(join(tmpdir(), "lsw-usage-e2e-"));
    store = new Store(dir);
    const stub = {
      id: "stub", name: "Stub", baseUrl: `http://127.0.0.1:${upPort}/v1`,
      wireFormat: "openai", models: ["stub-gpt", "dead-1"], defaultModel: "stub-gpt",
      costTier: 3, apiKey: "stub-key",
    } as unknown as ResolvedProvider;
    const fakeRegistry = {
      all: () => [
        {
          id: "stub", name: "Stub", baseUrl: stub.baseUrl, wireFormat: "openai",
          envKey: "STUB_API_KEY", models: ["stub-gpt", "dead-1"], defaultModel: "stub-gpt",
          costTier: 3, authType: "api-key",
        },
      ],
      connected: () => [stub],
    } as unknown as import("../src/providers/registry.js").ProviderRegistry;
    const { app } = createServer(loadConfig(), [stub], store, fakeRegistry);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", r));
    port = (server.address() as { port: number }).port;
    key = store.createApiKey("usage-e2e").key;
  }

  beforeEach(boot);
  afterEach(async () => {
    server?.close();
    upstream?.close();
    store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env.ADMIN_KEY;
    emitUsageChunk = false;
    failModel = null;
    lastUpstreamBody = null;
  });

  const base = () => `http://127.0.0.1:${port}`;
  const auth = () => ({ authorization: `Bearer ${key}`, "content-type": "application/json" });
  const latestRow = () => store.recentUsage(1)[0];

  const parseSse = (text: string) =>
    text
      .split("\n\n")
      .filter(Boolean)
      .map((block) => {
        const event = block.match(/^event: (.+)$/m)?.[1] ?? "message";
        const data = block.match(/^data: (.+)$/m)?.[1] ?? "{}";
        return { event, data: data === "[DONE]" ? null : JSON.parse(data) };
      });

  it("OpenAI stream WITH a usage chunk logs real tokens (not estimates)", async () => {
    emitUsageChunk = true;
    const res = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({
        model: "stub:stub-gpt",
        messages: [{ role: "user", content: "Say hello" }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Hello ");
    expect(text).toContain("world");
    // The gateway asked for stream usage (F1).
    expect((lastUpstreamBody?.stream_options as { include_usage?: boolean } | undefined)?.include_usage).toBe(true);
    const row = latestRow();
    expect(row.status).toBe("ok");
    expect(row.promptTokens).toBe(25);
    expect(row.completionTokens).toBe(9);
    expect(row.usageEstimated).toBe(false);
    expect(row.requestedModel).toBe("stub:stub-gpt");
    expect(row.provider).toBe("stub");
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("OpenAI stream WITHOUT a usage chunk logs local estimates, never 0/0", async () => {
    emitUsageChunk = false;
    const res = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({
        model: "stub:stub-gpt",
        messages: [{ role: "user", content: "Say hello, this is a longer prompt to count" }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    await res.text();
    const row = latestRow();
    expect(row.status).toBe("ok");
    expect(row.promptTokens).toBeGreaterThan(0);
    expect(row.completionTokens).toBeGreaterThan(0);
    expect(row.usageEstimated).toBe(true);
  });

  it("Anthropic stream tool call: client message_delta usage agrees with the log row", async () => {
    emitUsageChunk = true;
    const res = await fetch(`${base()}/v1/messages`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({
        model: "stub:stub-gpt",
        max_tokens: 256,
        tools: [
          {
            name: "Write",
            description: "Write a file",
            input_schema: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
        messages: [{ role: "user", content: "Write hello to /tmp/x" }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    const delta = events.find((e) => e.event === "message_delta");
    expect(delta?.data?.delta?.stop_reason).toBe("tool_use");
    // Real upstream usage (25/9) forwarded to the client AND logged.
    expect(delta?.data?.usage).toEqual({ input_tokens: 25, output_tokens: 9 });
    const start = events.find((e) => e.event === "message_start");
    expect(start?.data?.message?.usage?.input_tokens).toBeGreaterThan(0);
    const row = latestRow();
    expect(row.promptTokens).toBe(25);
    expect(row.completionTokens).toBe(9);
    expect(row.usageEstimated).toBe(false);
    expect(row.requestedModel).toBe("stub:stub-gpt");
  });

  it("cache hit logs cached=1 with real latency and the same tokens", async () => {
    const body = {
      model: "stub:stub-gpt",
      messages: [{ role: "user", content: "cache me please" }],
    };
    const first = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST", headers: auth(), body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as { cached?: boolean };
    expect(firstJson.cached).not.toBe(true);
    expect(store.recentUsage(1)[0].cached).toBe(false);

    const second = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST", headers: auth(), body: JSON.stringify(body),
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as { cached?: boolean };
    expect(secondJson.cached).toBe(true);
    const row = latestRow();
    expect(row.cached).toBe(true);
    expect(row.promptTokens).toBe(12);
    expect(row.completionTokens).toBe(8);
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("failed call logs the real provider/model/latency and error_kind, not '-'", async () => {
    failModel = "dead-1";
    const res = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({
        model: "stub:dead-1",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(res.status).toBe(502);
    const row = latestRow();
    expect(row.status).toBe("error");
    expect(row.provider).toBe("stub");
    expect(row.model).toBe("stub:dead-1");
    expect(row.requestedModel).toBe("stub:dead-1");
    expect(row.errorKind).toBe("model_error");
    expect(row.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("validation 400 logs a rejected row, not an error", async () => {
    const res = await fetch(`${base()}/v1/chat/completions`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ messages: [{ role: "user", content: "no model" }] }),
    });
    expect(res.status).toBe(400);
    const row = latestRow();
    expect(row.status).toBe("rejected");
    expect(row.errorKind).toBe("bad_request");
    const summary = store.analyticsSummary(Date.now() - 60_000);
    expect(summary.totals.requests).toBe(1);
    expect(summary.totals.errors).toBe(0);
  });

  it("Responses stream and legacy completions both log rows", async () => {
    const resp = await fetch(`${base()}/v1/responses`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ model: "stub:stub-gpt", input: "Say hello", stream: true }),
    });
    expect(resp.status).toBe(200);
    await resp.text();
    const respRow = latestRow();
    expect(respRow.status).toBe("ok");
    expect(respRow.promptTokens).toBeGreaterThan(0);
    expect(respRow.completionTokens).toBeGreaterThan(0);

    const comp = await fetch(`${base()}/v1/completions`, {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ model: "stub:stub-gpt", prompt: "Once upon a time" }),
    });
    expect(comp.status).toBe(200);
    const compJson = (await comp.json()) as { usage: { prompt_tokens: number; completion_tokens: number } };
    expect(compJson.usage.prompt_tokens).toBe(12);
    const compRow = latestRow();
    expect(compRow.status).toBe("ok");
    expect(compRow.promptTokens).toBe(12);
    expect(compRow.completionTokens).toBe(8);
    expect(compRow.requestedModel).toBe("stub:stub-gpt");
  });
});
