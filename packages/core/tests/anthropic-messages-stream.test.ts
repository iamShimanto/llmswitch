import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import { Store } from "../src/store/db.js";
import { loadConfig } from "../src/config.js";
import { createAuth } from "../src/ingress/auth.js";
import { registerRoutes } from "../src/ingress/routes.js";
import { Alerter } from "../src/alerts/index.js";
import { PromptCache } from "../src/cache/index.js";
import { RateLimiter } from "../src/quota/limiter.js";
import { Inspector } from "../src/inspect/index.js";
import { RoutingEventLog } from "../src/router/events.js";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type SseEvent = { event: string; data: any };

function parseSse(text: string): SseEvent[] {
  const out: SseEvent[] = [];
  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    const ev = /^event: (.+)$/m.exec(block)?.[1]?.trim();
    const raw = /^data: (.+)$/m.exec(block)?.[1]?.trim();
    if (ev && raw !== undefined) out.push({ event: ev, data: JSON.parse(raw) });
  }
  return out;
}

const WEATHER_TOOL = {
  name: "get_weather",
  description: "Get the current weather for a city",
  input_schema: {
    type: "object",
    properties: { city: { type: "string" } },
    required: ["city"],
  },
};

function anthropicBody(over: Record<string, unknown> = {}) {
  return {
    model: "stub:stub-gpt",
    max_tokens: 1024,
    tools: [WEATHER_TOOL],
    tool_choice: { type: "tool", name: "get_weather" },
    messages: [{ role: "user", content: "What is the weather in Dhaka? Use the get_weather tool." }],
    ...over,
  };
}

/** Chunks mirroring scripts/stub-upstream.mjs (tool id+name first, args split in two). */
function stubToolChunks() {
  const base = { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
  return [
    { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_stub_1", type: "function", function: { name: "Write", arguments: "" } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/tmp/claude-smoke-gw.txt","content":"SMOKE-OK"}' } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
}

describe("/v1/messages streaming tool_use", () => {
  let server: Server;
  let port: number;
  let store: Store;
  let dir: string;
  let key: string;
  /** Bodies the fake router received (proves the request conversion ran). */
  let seenBodies: any[];
  /** Chunks the fake router yields for the next call (null = non-stream response). */
  let nextChunks: any[] | null;
  let nextResponse: any | null;

  async function boot() {
    delete process.env.ADMIN_KEY;
    const config = loadConfig();
    dir = mkdtempSync(join(tmpdir(), "lsw-msg-stream-"));
    store = new Store(dir);
    key = store.createApiKey("test").key;
    seenBodies = [];
    nextChunks = null;
    nextResponse = null;
    const fakeRouter: any = {
      route: async (body: any) => {
        seenBodies.push(body);
        if (nextChunks) {
          return {
            stream: (async function* () {
              for (const c of nextChunks!) yield c;
            })(),
            providerId: "stub",
            model: "stub-gpt",
            latencyMs: 1,
          };
        }
        return { response: nextResponse, providerId: "stub", model: "stub-gpt", latencyMs: 1 };
      },
      stats: new Map(),
      pools: new Map(),
      quotaSnapshot: () => new Map(),
      breakerSnapshot: () => [],
      resetBreaker: () => {},
    };
    const app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use(createAuth(store, new RateLimiter(600)));
    registerRoutes(app, {
      config,
      providers: [],
      store,
      router: fakeRouter,
      cache: new PromptCache(),
      alerter: new Alerter(),
      inspector: new Inspector(),
      routingLog: new RoutingEventLog(),
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    port = (server.address() as { port: number }).port;
  }

  beforeEach(boot);
  afterEach(() => {
    server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const postMessages = async (body: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    return res;
  };

  it("emits the full tool_use event sequence for tool_calls split across chunks", async () => {
    nextChunks = stubToolChunks();
    const res = await postMessages({ ...anthropicBody(), stream: true });
    expect(res.status).toBe(200);
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    // Empty text block 0 is opened then stopped when the tool starts.
    expect(events[1].data).toEqual({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    expect(events[2].data).toEqual({ type: "content_block_stop", index: 0 });
    expect(events[3].data).toEqual({
      type: "content_block_start",
      index: 1,
      content_block: { type: "tool_use", id: "call_stub_1", name: "Write", input: {} },
    });
    expect(events[4].data).toEqual({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"path":' },
    });
    expect(events[5].data.delta).toEqual({
      type: "input_json_delta",
      partial_json: '"/tmp/claude-smoke-gw.txt","content":"SMOKE-OK"}',
    });
    expect(events[6].data).toEqual({ type: "content_block_stop", index: 1 });
    // stop_reason tool_use; with no upstream usage chunk the gateway
    // sends locally-estimated usage (v0.1.5) instead of omitting it —
    // the client and the log row must agree, and a successful stream
    // must never report 0/0.
    expect(events[7].data.delta).toEqual({ stop_reason: "tool_use", stop_sequence: null });
    expect(events[7].data.usage.input_tokens).toBeGreaterThan(0);
    expect(events[7].data.usage.output_tokens).toBeGreaterThan(0);
    // message_start carries the same estimated input count (not 0).
    expect(events[0].data.message.usage.input_tokens).toBeGreaterThan(0);
    // The router received the tools (request conversion, not just SSE shape).
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0].tools).toEqual([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get the current weather for a city",
          parameters: WEATHER_TOOL.input_schema,
        },
      },
    ]);
    expect(seenBodies[0].tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
  });

  it("keeps text-then-tool ordering (text block 0, then tool_use at 1)", async () => {
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
    nextChunks = [
      { ...base, choices: [{ index: 0, delta: { content: "Hi " }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: '{"path":"/tmp/x"}' } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const res = await postMessages({ ...anthropicBody(), stream: true });
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    expect(events[2].data).toEqual({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hi " },
    });
    expect(events[4].data.content_block).toEqual({ type: "tool_use", id: "call_1", name: "Write", input: {} });
    expect(events[7].data.delta.stop_reason).toBe("tool_use");
  });

  it("tool-only response still emits the (empty) text block 0, then tool_use", async () => {
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
    nextChunks = [
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: "{}" } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const res = await postMessages({ ...anthropicBody(), stream: true });
    const events = parseSse(await res.text());
    expect(events[1].data.content_block).toEqual({ type: "text", text: "" });
    expect(events[3].data.content_block.type).toBe("tool_use");
    expect(events.find((e) => e.event === "message_delta")!.data.delta.stop_reason).toBe("tool_use");
  });

  it("drops reasoning_content deltas — they never become text", async () => {
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
    nextChunks = [
      { ...base, choices: [{ index: 0, delta: { reasoning_content: "SECRET-REASONING-123" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { content: "Hello", reasoning_content: "SECRET-REASONING-456" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    const res = await postMessages({ ...anthropicBody(), stream: true });
    const text = await res.text();
    expect(text).not.toContain("SECRET-REASONING");
    const events = parseSse(text);
    const textDeltas = events.filter((e) => e.data?.delta?.type === "text_delta");
    expect(textDeltas).toHaveLength(1);
    expect(textDeltas[0].data.delta.text).toBe("Hello");
    expect(events.find((e) => e.event === "message_delta")!.data.delta.stop_reason).toBe("end_turn");
  });

  it("forwards real usage when the final chunk carries it", async () => {
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
    nextChunks = [
      { ...base, choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } },
    ];
    const res = await postMessages({ ...anthropicBody(), stream: true });
    const events = parseSse(await res.text());
    const delta = events.find((e) => e.event === "message_delta")!;
    expect(delta.data.usage).toEqual({ input_tokens: 12, output_tokens: 8 });
  });

  it("opens a fresh text block when text arrives after a tool block started", async () => {
    const base = { id: "c", object: "chat.completion.chunk", created: 1, model: "stub-gpt" };
    nextChunks = [
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: "{}" } }] }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: { content: "late text" }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    const res = await postMessages({ ...anthropicBody(), stream: true });
    const events = parseSse(await res.text());
    // Late text must NOT write to the stopped block 0 — it gets index 2.
    const starts = events.filter((e) => e.event === "content_block_start");
    expect(starts.map((e) => e.data.index)).toEqual([0, 1, 2]);
    expect(starts[2].data.content_block).toEqual({ type: "text", text: "" });
    const late = events.find((e) => e.data?.delta?.type === "text_delta" && e.data.delta.text === "late text")!;
    expect(late.data.index).toBe(2);
    // Stops come in index order.
    const stops = events.filter((e) => e.event === "content_block_stop").map((e) => e.data.index);
    expect(stops).toEqual([0, 1, 2]);
  });

  it("non-streaming returns a tool_use block with stop_reason tool_use", async () => {
    nextResponse = {
      id: "chatcmpl-1",
      model: "stub-gpt",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "Write", arguments: '{"path":"/tmp/x"}' } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    const res = await postMessages(anthropicBody());
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.stop_reason).toBe("tool_use");
    expect(json.content).toEqual([{ type: "tool_use", id: "call_1", name: "Write", input: { path: "/tmp/x" } }]);
    expect(seenBodies[0].tools).toHaveLength(1);
  });

  it("non-streaming falls back to parsing a ```tool_call text block", async () => {
    nextResponse = {
      id: "chatcmpl-2",
      model: "stub-gpt",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: '```tool_call\n{"name": "Write", "arguments": {"path": "/tmp/x"}}\n```',
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };
    const res = await postMessages(anthropicBody());
    const json = (await res.json()) as any;
    expect(json.stop_reason).toBe("tool_use");
    expect(json.content).toEqual([
      { type: "tool_use", id: expect.any(String), name: "Write", input: { path: "/tmp/x" } },
    ]);
  });
});
