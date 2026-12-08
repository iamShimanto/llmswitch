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

/**
 * Regression coverage for the v0.1.7 production crash: an upstream stream
 * threw after SSE headers (and a first chunk) had already been sent. The
 * route catch then called res.status().json(), which threw
 * ERR_HTTP_HEADERS_SENT inside the async handler and killed the process —
 * every connected client saw ECONNRESET. A mid-stream failure must instead
 * terminate the already-started SSE response with a protocol error frame,
 * log the error, and leave the server able to answer the next request.
 */
describe("mid-stream upstream failure after SSE headers sent", () => {
  let server: Server;
  let port: number;
  let store: Store;
  let dir: string;
  let key: string;
  let inspector: Inspector;

  const chunk = {
    id: "chatcmpl-stub-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "stub-gpt",
    choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }],
  };

  async function boot() {
    delete process.env.ADMIN_KEY;
    dir = mkdtempSync(join(tmpdir(), "lsw-stream-error-"));
    store = new Store(dir);
    key = store.createApiKey("test").key;
    inspector = new Inspector();
    const fakeRouter: any = {
      route: async () => ({
        stream: (async function* () {
          yield chunk;
          throw new Error("upstream socket reset mid-stream");
        })(),
        providerId: "stub",
        model: "stub-gpt",
        latencyMs: 1,
      }),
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
      inspector,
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

  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, text: await res.text() };
  };

  const expectServerAliveAndErrorLogged = async () => {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5_000),
    });
    expect(health.status).toBe(200);
    await health.text();
    expect(store.recentUsage(1)[0]?.status).toBe("error");
    expect(inspector.list(1)[0]?.status).toBe("error");
  };

  it("/v1/messages ends the SSE stream with an Anthropic error event", async () => {
    const { status, text } = await post("/v1/messages", {
      model: "stub:stub-gpt",
      max_tokens: 256,
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain("event: message_start");
    expect(text).toContain("Hello");
    expect(text).toContain("event: error");
    expect(text).toContain('"type":"error"');
    expect(text).toContain('"type":"api_error"');
    expect(text).toContain("upstream socket reset mid-stream");
    await expectServerAliveAndErrorLogged();
  });

  it("/v1/chat/completions ends the SSE stream with an OpenAI error frame + [DONE]", async () => {
    const { status, text } = await post("/v1/chat/completions", {
      model: "stub:stub-gpt",
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain("Hello");
    expect(text).toContain('"error"');
    expect(text).toContain("upstream socket reset mid-stream");
    expect(text).toContain("data: [DONE]");
    await expectServerAliveAndErrorLogged();
  });

  it("/v1/responses ends the SSE stream with an error event + [DONE]", async () => {
    const { status, text } = await post("/v1/responses", {
      model: "stub:stub-gpt",
      input: "Say hello",
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain("event: response.created");
    expect(text).toContain("Hello");
    expect(text).toContain("event: error");
    expect(text).toContain("upstream socket reset mid-stream");
    expect(text).toContain("data: [DONE]");
    await expectServerAliveAndErrorLogged();
  });

  it("/v1/completions ends the SSE stream with an OpenAI error frame + [DONE]", async () => {
    const { status, text } = await post("/v1/completions", {
      model: "stub:stub-gpt",
      prompt: "Say hello",
      stream: true,
    });
    expect(status).toBe(200);
    expect(text).toContain("Hello");
    expect(text).toContain('"error"');
    expect(text).toContain("upstream socket reset mid-stream");
    expect(text).toContain("data: [DONE]");
    await expectServerAliveAndErrorLogged();
  });
});
