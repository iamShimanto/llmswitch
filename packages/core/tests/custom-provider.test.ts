import { describe, expect, it, afterEach } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { ProviderRegistry } from "../src/providers/registry.js";
import { validateCustomProvider, slugifyProviderName } from "../src/providers/custom.js";
import { memoryStore } from "../src/store/db.js";
import { createServer as createApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

describe("custom provider validation", () => {
  it("slugifies names and normalizes base URLs", () => {
    expect(slugifyProviderName("My Cool Provider!")).toBe("my-cool-provider");
    const v = validateCustomProvider(
      { name: "Local LLM", baseUrl: "http://localhost:11434/v1/", models: ["llama3"], apiKey: "x" },
      new Set(),
    );
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.id).toBe("local-llm");
      expect(v.value.baseUrl).toBe("http://localhost:11434/v1");
      expect(v.value.defaultModel).toBe("llama3");
    }
  });

  it("rejects duplicates, bad URLs, empty models, bad default", () => {
    const base = { name: "X Provider", baseUrl: "https://api.example.com/v1", models: ["m1"] };
    expect(validateCustomProvider({ ...base, id: "openai" }, new Set(["openai"])).ok).toBe(false);
    expect(validateCustomProvider({ ...base, baseUrl: "ftp://x" }, new Set()).ok).toBe(false);
    expect(validateCustomProvider({ ...base, baseUrl: "https://user:pass@x.example" }, new Set()).ok).toBe(false);
    expect(validateCustomProvider({ ...base, models: [] }, new Set()).ok).toBe(false);
    expect(validateCustomProvider({ ...base, defaultModel: "nope" }, new Set()).ok).toBe(false);
    expect(validateCustomProvider({ ...base, wireFormat: "gemini" }, new Set()).ok).toBe(false);
  });
});

describe("custom provider CRUD + routing (e2e)", () => {
  it("creates, lists, routes, edits, disables and deletes without leaking the key", async () => {
    // Stub OpenAI-compatible upstream capturing the Authorization header.
    let seenAuth = "";
    const upstream = createHttpServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url?.endsWith("/models")) {
          res.end(JSON.stringify({ data: [{ id: "stub-model" }, { id: "stub-2" }] }));
          return;
        }
        res.end(JSON.stringify({
          id: "chatcmpl-stub",
          model: "stub-model",
          choices: [{ index: 0, message: { role: "assistant", content: "stub ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      });
    });
    servers.push(upstream);
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as AddressInfo).port;

    const store = memoryStore();
    const reg = new ProviderRegistry();
    const providers = reg.connected({});
    try {
      const { app } = createApp(loadConfig(), providers, store, reg);
      const srv = app.listen(0, "127.0.0.1");
      servers.push(srv);
      await new Promise<void>((r) => srv.on("listening", r));
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const json = async (path: string, init?: RequestInit) => {
        const r = await fetch(`${base}${path}`, {
          ...init,
          headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
        });
        return { status: r.status, body: (await r.json()) as any };
      };

      // Duplicate built-in id is rejected.
      const dup = await json("/api/providers/custom", {
        method: "POST",
        body: JSON.stringify({ id: "openai", name: "Fake", baseUrl: "https://x.example/v1", models: ["m"] }),
      });
      expect(dup.status).toBe(400);

      const created = await json("/api/providers/custom", {
        method: "POST",
        body: JSON.stringify({
          name: "Stub Provider",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          models: ["stub-model"],
          apiKey: "sk-test-secret-123",
        }),
      });
      expect(created.status).toBe(201);
      expect(created.body.provider.id).toBe("stub-provider");
      expect(created.body.provider.hasKey).toBe(true);
      expect(JSON.stringify(created.body)).not.toContain("sk-test-secret-123");

      const catalog = (await (await fetch(`${base}/api/catalog`)).json()) as any[];
      const entry = catalog.find((c) => c.id === "stub-provider");
      expect(entry?.custom).toBe(true);
      expect(entry?.connected).toBe(true);
      expect(JSON.stringify(entry)).not.toContain("sk-test-secret-123");

      // /v1/models + routed chat with the saved key.
      const key = store.createApiKey("test");
      const models = (await (await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${key.key}` },
      })).json()) as any;
      expect(models.data.some((m: any) => m.id === "stub-provider:stub-model")).toBe(true);

      const chat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.key}` },
        body: JSON.stringify({ model: "stub-provider:stub-model", messages: [{ role: "user", content: "hi" }] }),
      });
      expect(chat.status).toBe(200);
      const chatBody = (await chat.json()) as any;
      expect(chatBody.choices[0].message.content).toBe("stub ok");
      expect(seenAuth).toBe("Bearer sk-test-secret-123");

      // Provider test pinning works for custom providers.
      const test = await json("/api/providers/stub-provider/test", {
        method: "POST",
        body: JSON.stringify({ model: "stub-model" }),
      });
      expect(test.body.ok).toBe(true);

      // Edit: rename + add model, key kept when apiKey absent.
      const edited = await json("/api/providers/custom/stub-provider", {
        method: "PUT",
        body: JSON.stringify({
          name: "Stub Renamed",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          models: ["stub-model", "stub-2"],
          defaultModel: "stub-2",
          enabled: true,
        }),
      });
      expect(edited.body.provider.name).toBe("Stub Renamed");
      expect(edited.body.provider.hasKey).toBe(true);
      expect(edited.body.provider.defaultModel).toBe("stub-2");

      // Disable: leaves routing/models.
      await json("/api/providers/custom/stub-provider", {
        method: "PUT",
        body: JSON.stringify({
          name: "Stub Renamed",
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          models: ["stub-model", "stub-2"],
          defaultModel: "stub-2",
          enabled: false,
        }),
      });
      const models2 = (await (await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${key.key}` },
      })).json()) as any;
      expect(models2.data.some((m: any) => String(m.id).startsWith("stub-provider:"))).toBe(false);

      // Delete: gone from catalog + key setting removed.
      const del = await json("/api/providers/custom/stub-provider", { method: "DELETE" });
      expect(del.body.ok).toBe(true);
      const catalog2 = (await (await fetch(`${base}/api/catalog`)).json()) as any[];
      expect(catalog2.some((c) => c.id === "stub-provider")).toBe(false);
      expect(store.getSetting("provider_key:CUSTOM_STUB_PROVIDER_API_KEY")).toBeNull();
    } finally {
      store.close();
    }
  });
});
