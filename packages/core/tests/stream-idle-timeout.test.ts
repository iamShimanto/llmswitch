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
import { executeProvider } from "../src/executor/http.js";
import { resolveStreamIdleTimeoutMs } from "../src/executor/idleTimeout.js";
import type { Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const provider: any = {
  id: "nvidia",
  name: "NVIDIA",
  baseUrl: "https://example.invalid/v1",
  wireFormat: "openai",
  models: ["nemotron"],
  defaultModel: "nemotron",
  costTier: 3,
  apiKey: "test-key",
};

function sseChunk(text: string): string {
  return `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "nemotron",
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  })}\n\n`;
}

/** Fetch stub whose SSE body emits chunks after the given delays (ms). */
function delayedSseFetch(delaysMs: number[]) {
  return async (_url: string, init: any) => {
    const signal: AbortSignal = init.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        let closed = false;
        signal.addEventListener("abort", () => {
          if (closed) return;
          closed = true;
          controller.error(new Error("This operation was aborted"));
        });
        let at = 0;
        delaysMs.forEach((delay, i) => {
          at += delay;
          setTimeout(() => {
            if (closed) return;
            controller.enqueue(enc.encode(sseChunk(`part${i} `)));
            if (i === delaysMs.length - 1) {
              controller.enqueue(enc.encode("data: [DONE]\n\n"));
              closed = true;
              controller.close();
            }
          }, at);
        });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

describe("stream idle timeout (executor)", () => {
  it("total duration may exceed the timeout when chunks keep arriving", async () => {
    // Gaps of 40ms, total ~120ms, idle timeout 70ms: a total-duration
    // timer would abort; an idle timer must not.
    const result = await executeProvider(
      provider,
      "nemotron",
      { model: "nemotron", messages: [{ role: "user", content: "hi" }], stream: true },
      delayedSseFetch([40, 40, 40]) as any,
      70,
    );
    const texts: string[] = [];
    for await (const chunk of result.stream!) {
      texts.push((chunk as any).choices[0].delta.content);
    }
    expect(texts.join("")).toBe("part0 part1 part2 ");
  });

  it("silent stream aborts after the idle timeout with a clear message", async () => {
    const result = await executeProvider(
      provider,
      "nemotron",
      { model: "nemotron", messages: [{ role: "user", content: "hi" }], stream: true },
      delayedSseFetch([10, 5_000]) as any,
      60,
    );
    const consume = async () => {
      for await (const _chunk of result.stream!) {
        /* drain */
      }
    };
    await expect(consume()).rejects.toThrow(/upstream stream idle timeout after 0\.06s/);
  });

  it("resolveStreamIdleTimeoutMs: default 300s, env, dashboard wins, clamped", () => {
    expect(resolveStreamIdleTimeoutMs(null, null)).toBe(300_000);
    expect(resolveStreamIdleTimeoutMs(null, "120000")).toBe(120_000);
    expect(resolveStreamIdleTimeoutMs("45000", "120000")).toBe(45_000);
    expect(resolveStreamIdleTimeoutMs("1000", null)).toBe(30_000);
    expect(resolveStreamIdleTimeoutMs("99999999", null)).toBe(1_800_000);
    expect(resolveStreamIdleTimeoutMs("junk", "also-junk")).toBe(300_000);
  });
});

describe("SSE heartbeat + stream idle config (routes)", () => {
  let server: Server;
  let port: number;
  let store: Store;
  let dir: string;
  let key: string;
  let routeOpts: any[] = [];

  async function boot() {
    delete process.env.ADMIN_KEY;
    process.env.LLMSWITCH_SSE_HEARTBEAT_MS = "15";
    dir = mkdtempSync(join(tmpdir(), "lsw-idle-"));
    store = new Store(dir);
    key = store.createApiKey("test").key;
    routeOpts = [];
    const fakeRouter: any = {
      route: async (body: any, opts: any) => {
        routeOpts.push(opts);
        return {
          stream: (async function* () {
            await new Promise((r) => setTimeout(r, 70));
            yield {
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              created: 1,
              model: "stub-gpt",
              choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: "stop" }],
            };
          })(),
          providerId: "stub",
          model: "stub-gpt",
          latencyMs: 1,
        };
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
      config: loadConfig(),
      providers: [{ id: "stub", models: ["stub-gpt"] }] as any,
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
    delete process.env.LLMSWITCH_SSE_HEARTBEAT_MS;
  });

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, text: await res.text() };
  };

  it("/v1/messages emits ping heartbeats while upstream is silent", async () => {
    const { status, text } = await post("/v1/messages", {
      model: "stub:stub-gpt",
      max_tokens: 256,
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain("event: ping");
    expect(text.indexOf("event: ping")).toBeLessThan(text.indexOf("event: message_delta"));
    expect(text).toContain("Hello");
    // Streaming route passes the effective idle timeout to the router.
    expect(routeOpts[0].timeoutMs).toBe(300_000);
  });

  it("/v1/chat/completions emits : ping comment heartbeats", async () => {
    const { status, text } = await post("/v1/chat/completions", {
      model: "stub:stub-gpt",
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain(": ping");
    expect(text).toContain("Hello");
    expect(text).toContain("data: [DONE]");
    expect(routeOpts[0].timeoutMs).toBe(300_000);
  });

  it("config API exposes stream_idle_timeout_ms default and round-trips", async () => {
    const get1: any = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
    expect(get1.stream_idle_timeout_ms).toEqual({ value: 300_000, source: "default" });
    const put: any = await (
      await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stream_idle_timeout_ms: 600_000 }),
      })
    ).json();
    expect(put.stream_idle_timeout_ms).toEqual({ value: 600_000, source: "db" });
  });
});
