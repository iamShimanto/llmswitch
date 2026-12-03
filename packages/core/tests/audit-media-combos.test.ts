import { afterEach, describe, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/db.js";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/server.js";
import type { ResolvedProvider } from "../src/providers/types.js";

/**
 * Audit fixes A3 + A4, over real HTTP against a stub upstream:
 * A3 — media endpoints resolve per media type (a chat-only provider must
 * never receive a speech/rerank/embeddings call) and every attempt is
 * visible in the inspector log.
 * A4 — POST /api/combos/:name/test runs pipeline combos instead of 404.
 */
describe("audit media + pipeline-combo test", () => {
  let upstream: Server;
  let server: Server;
  let store: Store;
  let dir: string;
  let port: number;

  afterEach(async () => {
    server?.close();
    upstream?.close();
    store?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    delete process.env.ADMIN_KEY;
  });

  async function boot(models: string[], message: Record<string, unknown> = { role: "assistant", content: "AUDIT-OK" }) {
    upstream = createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "audit-stub",
            model: "stub-1",
            choices: [{ index: 0, message, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            data: [{ b64_json: "aGVsbG8=" }],
          }),
        );
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as { port: number }).port;

    process.env.ADMIN_KEY = "audit-admin";
    dir = mkdtempSync(join(tmpdir(), "lsw-audit-"));
    store = new Store(dir);
    const stub = {
      id: "stub",
      name: "Stub",
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      wireFormat: "openai",
      models,
      defaultModel: models[0],
      costTier: 3,
      apiKey: "stub-key",
    } as unknown as ResolvedProvider;
    const fakeRegistry = {
      all: () => [
        {
          id: "stub",
          name: "Stub",
          baseUrl: stub.baseUrl,
          wireFormat: "openai",
          envKey: "STUB_API_KEY",
          models,
          defaultModel: models[0],
          costTier: 3,
          authType: "api-key",
        },
      ],
      connected: () => [stub],
    } as unknown as import("../src/providers/registry.js").ProviderRegistry;
    const { app } = createServer(loadConfig(), [stub], store, fakeRegistry);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", r));
    port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const admin = { "x-admin-key": "audit-admin", "content-type": "application/json" };
    const keyRes = await fetch(`${base}/api/keys`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ name: "audit-key" }),
    });
    expect(keyRes.status).toBe(200);
    const { key } = (await keyRes.json()) as { key: string };
    return { base, admin, auth: { authorization: `Bearer ${key}`, "content-type": "application/json" } };
  }

  it("A3: speech auto with a chat-only provider returns a clear 503, not the upstream error", async () => {
    const { base, auth } = await boot(["smoke-1"]);
    const r = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "auto", input: "hello", voice: "alloy" }),
    });
    expect(r.status).toBe(503);
    const body = (await r.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/no provider serves speech models/);
  });

  it("A3: rerank + embeddings auto with a chat-only provider return clear 503s", async () => {
    const { base, auth } = await boot(["smoke-1"]);
    for (const [path, payload, kind] of [
      ["/v1/rerank", { model: "auto", query: "q", documents: ["a"] }, "rerank"],
      ["/v1/embeddings", { model: "auto", input: "hello" }, "embeddings"],
    ] as const) {
      const r = await fetch(`${base}${path}`, { method: "POST", headers: auth, body: JSON.stringify(payload) });
      expect(r.status).toBe(503);
      const body = (await r.json()) as { error: { message: string } };
      expect(body.error.message).toMatch(new RegExp(`no provider serves ${kind} models`));
    }
  });

  it("A3: pinning a chat-only provider for speech is rejected with a clear message", async () => {
    const { base, auth } = await boot(["smoke-1"]);
    const r = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "stub:smoke-1", input: "hello", voice: "alloy" }),
    });
    expect(r.status).toBe(503);
    const body = (await r.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/provider stub has no speech model/);
  });

  it("A3: speech works when the provider serves a TTS model", async () => {
    const { base, auth } = await boot(["smoke-1", "tts-1"]);
    const r = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "auto", input: "hello", voice: "alloy" }),
    });
    expect(r.status).toBe(200);
  });

  it("A3: failed media attempts appear in the inspector log", async () => {
    const { base, admin, auth } = await boot(["smoke-1"]);
    const r = await fetch(`${base}/v1/audio/speech`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "auto", input: "hello", voice: "alloy" }),
    });
    expect(r.status).toBe(503);
    const list = await fetch(`${base}/api/inspector`, { headers: admin });
    expect(list.status).toBe(200);
    const entries = (await list.json()) as Array<{ strategy: string; status: string; provider: string; model: string }>;
    const media = entries.find((e) => e.strategy === "media");
    expect(media).toBeDefined();
    expect(media!.status).toBe("error");
    expect(media!.model).toBe("auto");
  });

  it("A4: pipeline combo Test runs the pipeline instead of 404", async () => {
    const { base, admin } = await boot(["smoke-1"]);
    const create = await fetch(`${base}/api/combos`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ name: "audit-pipe", kind: "pipeline", steps: [{ model: "stub:smoke-1" }] }),
    });
    expect(create.status).toBe(201);
    const test = await fetch(`${base}/api/combos/audit-pipe/test`, { method: "POST", headers: admin, body: JSON.stringify({ message: "Say ok" }) });
    expect(test.status).toBe(200);
    const body = (await test.json()) as { ok: boolean; kind: string; text: string; results: Array<{ ok: boolean }> };
    expect(body.kind).toBe("pipeline");
    expect(body.ok).toBe(true);
    expect(body.text).toBe("AUDIT-OK");
    expect(body.results).toHaveLength(1);
    expect(body.results[0]!.ok).toBe(true);
  });

  it("A4: router combo Test still works (regression guard)", async () => {
    const { base, admin } = await boot(["smoke-1"]);
    const create = await fetch(`${base}/api/combos`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ name: "audit-router", strategy: "priority", targets: [{ model: "stub:smoke-1" }] }),
    });
    expect(create.status).toBe(201);
    const test = await fetch(`${base}/api/combos/audit-router/test`, { method: "POST", headers: admin, body: JSON.stringify({ message: "Say ok" }) });
    expect(test.status).toBe(200);
    const body = (await test.json()) as { ok: boolean; results: Array<{ ok: boolean }> };
    expect(body.ok).toBe(true);
    expect(body.results.length).toBeGreaterThan(0);
  });

  it("B7: provider Test surfaces a reasoning excerpt when content is null", async () => {
    const { base, admin } = await boot(["smoke-1"], { role: "assistant", content: null, reasoning_content: "thought it through" });
    const test = await fetch(`${base}/api/providers/stub/test`, { method: "POST", headers: admin, body: JSON.stringify({}) });
    expect(test.status).toBe(200);
    const body = (await test.json()) as { ok: boolean; text: string };
    expect(body.ok).toBe(true);
    expect(body.text).toContain("thought it through");
  });
});
