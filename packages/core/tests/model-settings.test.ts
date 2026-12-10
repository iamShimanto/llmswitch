import { describe, expect, it, afterEach } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import {
  applyModelSettings,
  parseModelSettings,
  validateModelSettings,
} from "../src/providers/modelSettings.js";
import { ModelLimitError } from "../src/router/errors.js";
import { createRouter } from "../src/router/index.js";
import type { ResolvedProvider } from "../src/providers/types.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { memoryStore } from "../src/store/db.js";
import { createServer as createApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
async function listen(srv: Server): Promise<number> {
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return (srv.address() as AddressInfo).port;
}

describe("model settings validation + apply", () => {
  it("validates ints and cross-field rules; empty = unset", () => {
    expect(validateModelSettings({}).ok).toBe(true);
    expect(validateModelSettings({ maxInputTokens: 0 }).ok).toBe(false);
    expect(validateModelSettings({ maxOutputTokens: -5 }).ok).toBe(false);
    expect(validateModelSettings({ maxInputTokens: 1.5 }).ok).toBe(false);
    expect(validateModelSettings({ maxInputTokens: 900, contextWindow: 800 }).ok).toBe(false);
    expect(validateModelSettings({ maxInputTokens: 500, maxOutputTokens: 400, contextWindow: 800 }).ok).toBe(false);
    const v = validateModelSettings({ systemPrompt: " hi ", maxOutputTokens: "128" });
    expect(v.ok && v.value).toEqual({ systemPrompt: "hi", maxOutputTokens: 128 });
    expect(parseModelSettings('{"a:m":{"maxOutputTokens":5},"b:m":{"maxOutputTokens":-1}}'))
      .toEqual({ "a:m": { maxOutputTokens: 5 } });
  });

  it("prepends prompt once, caps output, rejects over-limit input/context", () => {
    const body = { model: "m", messages: [{ role: "user" as const, content: "hello" }], max_tokens: 999 };
    const out = applyModelSettings(body, "p", "m", { systemPrompt: "Be terse.", maxOutputTokens: 64 });
    expect(out.messages[0]).toEqual({ role: "system", content: "Be terse." });
    expect(out.max_tokens).toBe(64);
    expect(body.messages).toHaveLength(1); // input untouched
    const again = applyModelSettings(out, "p", "m", { systemPrompt: "Be terse." });
    expect(again.messages.filter((x) => x.content === "Be terse.")).toHaveLength(1);

    const long = { model: "m", messages: [{ role: "user" as const, content: "x".repeat(4000) }] };
    expect(() => applyModelSettings(long, "p", "m", { maxInputTokens: 10 })).toThrow(ModelLimitError);
    expect(() => applyModelSettings(long, "p", "m", { contextWindow: 100 })).toThrow(/context window/);
    // Context reduces an explicit output cap to the remaining room.
    const capped = applyModelSettings(
      { model: "m", messages: [{ role: "user" as const, content: "hi" }], max_tokens: 5000 },
      "p", "m", { contextWindow: 1000 },
    );
    expect(capped.max_tokens).toBeLessThan(1000);
    expect(capped.max_tokens).toBeGreaterThan(900);
  });

  it("fallback attempt does not inherit/duplicate the first model's prompt", async () => {
    const bodies: any[] = [];
    const mk = (id: string): ResolvedProvider => ({
      id, name: id, baseUrl: `http://${id}.example/v1`, wireFormat: "openai",
      models: ["shared-model"], defaultModel: "shared-model", costTier: 3, apiKey: "k",
    });
    const fetchFn = (async (url: string, init: any) => {
      bodies.push(JSON.parse(init.body));
      if (String(url).includes("first")) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 });
      }
      return new Response(JSON.stringify({
        id: "x", model: "shared-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const router = createRouter([mk("first"), mk("second")], {
      modelSettings: (pid) => (pid === "first" ? { systemPrompt: "FIRST ONLY" } : undefined),
    });
    const r = await router.route(
      { model: "first:shared-model", messages: [{ role: "user", content: "hi" }] },
      { fetchFn },
    );
    expect(r.providerId).toBe("second");
    expect(bodies[0].messages[0].content).toBe("FIRST ONLY");
    expect(JSON.stringify(bodies[1].messages)).not.toContain("FIRST ONLY");
  });
});

describe("model settings API + enforcement (e2e)", () => {
  it("CRUD, OpenAI+Anthropic injection, caps, 400, metadata, reset", async () => {
    const seen: any[] = [];
    const up = createHttpServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ url: req.url, body: JSON.parse(raw || "{}") });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.endsWith("/v1/messages")) {
          res.end(JSON.stringify({
            id: "msg_1", type: "message", role: "assistant", model: "anth-model",
            content: [{ type: "text", text: "anth ok" }], stop_reason: "end_turn",
            usage: { input_tokens: 3, output_tokens: 2 },
          }));
        } else {
          res.end(JSON.stringify({
            id: "chatcmpl-1", model: "stub-model",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }));
        }
      });
    });
    const upPort = await listen(up);

    const store = memoryStore();
    const reg = new ProviderRegistry();
    try {
      const { app } = createApp(loadConfig(), reg.connected({}), store, reg);
      const srv = app.listen(0, "127.0.0.1");
      const port = await listen(srv);
      const base = `http://127.0.0.1:${port}`;
      const json = async (path: string, init?: RequestInit) => {
        const r = await fetch(`${base}${path}`, {
          ...init,
          headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
        });
        return { status: r.status, body: (await r.json()) as any };
      };

      // Custom OpenAI + Anthropic providers on the stub.
      await json("/api/providers/custom", {
        method: "POST",
        body: JSON.stringify({ name: "Stub OA", baseUrl: `http://127.0.0.1:${upPort}/v1`, models: ["stub-model"] }),
      });
      await json("/api/providers/custom", {
        method: "POST",
        body: JSON.stringify({
          name: "Stub AN", baseUrl: `http://127.0.0.1:${upPort}`,
          wireFormat: "anthropic", models: ["anth-model"],
        }),
      });

      // Validation rejects bad combos; built-in provider accepts settings.
      const bad = await json("/api/providers/stub-oa/models/settings", {
        method: "PUT",
        body: JSON.stringify({ model: "stub-model", maxInputTokens: 900, contextWindow: 100 }),
      });
      expect(bad.status).toBe(400);
      const builtin = await json("/api/providers/groq/models/settings", {
        method: "PUT",
        body: JSON.stringify({ model: "openai/gpt-oss-120b", maxOutputTokens: 256 }),
      });
      expect(builtin.status).toBe(200);
      await json("/api/providers/groq/models/settings?model=openai%2Fgpt-oss-120b", { method: "DELETE" });

      const put = await json("/api/providers/stub-oa/models/settings", {
        method: "PUT",
        body: JSON.stringify({
          model: "stub-model", systemPrompt: "Answer in Bangla.",
          maxOutputTokens: 32, maxInputTokens: 500, contextWindow: 1000,
        }),
      });
      expect(put.status).toBe(200);
      await json("/api/providers/stub-an/models/settings", {
        method: "PUT",
        body: JSON.stringify({ model: "anth-model", systemPrompt: "Be brief.", maxOutputTokens: 16 }),
      });

      const key = store.createApiKey("test");
      const auth = { authorization: `Bearer ${key.key}` };
      const chat = await json("/v1/chat/completions", {
        method: "POST", headers: auth,
        body: JSON.stringify({
          model: "stub-oa:stub-model", max_tokens: 999,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(chat.status).toBe(200);
      const oaBody = seen.find((s) => s.url?.endsWith("/chat/completions")).body;
      expect(oaBody.messages[0]).toEqual({ role: "system", content: "Answer in Bangla." });
      expect(oaBody.max_tokens).toBe(32);

      const anth = await json("/v1/chat/completions", {
        method: "POST", headers: auth,
        body: JSON.stringify({
          model: "stub-an:anth-model", max_tokens: 999,
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      expect(anth.status).toBe(200);
      const anBody = seen.find((s) => s.url?.endsWith("/v1/messages")).body;
      expect(JSON.stringify(anBody.system)).toContain("Be brief.");
      expect(anBody.max_tokens).toBe(16);

      // Over-limit input → clear 400, upstream not called again.
      const before = seen.length;
      const over = await json("/v1/chat/completions", {
        method: "POST", headers: auth,
        body: JSON.stringify({
          model: "stub-oa:stub-model",
          messages: [{ role: "user", content: "x".repeat(4000) }],
        }),
      });
      expect(over.status).toBe(400);
      expect(over.body.error.type).toBe("model_limit_exceeded");
      expect(over.body.error.message).toContain("stub-oa:stub-model");
      expect(seen.length).toBe(before);

      // /v1/models metadata reflects overrides.
      const models = (await (await fetch(`${base}/v1/models`, { headers: auth })).json()) as any;
      const entry = models.data.find((m: any) => m.id === "stub-oa:stub-model");
      expect(entry.context_length).toBe(1000);
      expect(entry.max_input_tokens).toBe(500);
      expect(entry.max_output_tokens).toBe(32);

      // Reset removes enforcement.
      const del = await json("/api/providers/stub-oa/models/settings?model=stub-model", { method: "DELETE" });
      expect(del.body.ok).toBe(true);
      const got = await json("/api/providers/stub-oa/models/settings");
      expect(got.body.settings).toEqual({});
    } finally {
      store.close();
    }
  });
});
