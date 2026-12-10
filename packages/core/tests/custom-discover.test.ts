import { describe, expect, it, afterEach } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import {
  discoverCustomModels,
  discoverUrl,
  parseDiscoveredModels,
  validateDiscoverInput,
} from "../src/providers/customDiscover.js";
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

describe("custom discover validation + parsing", () => {
  it("validates URL/wire and builds wire URLs", () => {
    expect(validateDiscoverInput({ baseUrl: "ftp://x" }).ok).toBe(false);
    expect(validateDiscoverInput({ baseUrl: "https://user:pass@x.example/v1" }).ok).toBe(false);
    expect(validateDiscoverInput({ baseUrl: "https://x.example/v1", wireFormat: "gemini" }).ok).toBe(false);
    const v = validateDiscoverInput({ baseUrl: "https://x.example/v1/", apiKey: " k " });
    expect(v.ok && v.baseUrl).toBe("https://x.example/v1");
    expect(v.ok && v.apiKey).toBe("k");
    expect(discoverUrl("https://x.example/v1", "openai")).toBe("https://x.example/v1/models");
    expect(discoverUrl("https://x.example", "anthropic")).toBe("https://x.example/v1/models");
    expect(discoverUrl("https://x.example/v1", "anthropic")).toBe("https://x.example/v1/models");
  });

  it("parses variants, dedupes, sorts, drops junk", () => {
    expect(parseDiscoveredModels({ data: [{ id: "b" }, { id: "a" }, { id: "a" }, { id: "bad id" }, {}] }))
      .toEqual(["a", "b"]);
    expect(parseDiscoveredModels({ models: [{ name: "models/g1" }, "g2"] })).toEqual(["g1", "g2"]);
    expect(parseDiscoveredModels([{ id: "z" }])).toEqual(["z"]);
    expect(parseDiscoveredModels({ nope: true })).toEqual([]);
  });
});

describe("custom discover upstream fetch", () => {
  it("openai: sends Bearer key; no-key sends no auth header", async () => {
    const seen: Array<string | undefined> = [];
    const up = createHttpServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m2" }, { id: "m1" }] }));
    });
    const port = await listen(up);
    await expect(discoverCustomModels(`http://127.0.0.1:${port}/v1`, "openai", "secret-key"))
      .resolves.toEqual(["m1", "m2"]);
    await expect(discoverCustomModels(`http://127.0.0.1:${port}/v1`, "openai", ""))
      .resolves.toEqual(["m1", "m2"]);
    expect(seen).toEqual(["Bearer secret-key", undefined]);
  });

  it("anthropic: x-api-key + anthropic-version, /v1/models path", async () => {
    let url = "";
    let key = "";
    let ver = "";
    const up = createHttpServer((req, res) => {
      url = req.url ?? "";
      key = String(req.headers["x-api-key"] ?? "");
      ver = String(req.headers["anthropic-version"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-x" }] }));
    });
    const port = await listen(up);
    await expect(discoverCustomModels(`http://127.0.0.1:${port}`, "anthropic", "akey"))
      .resolves.toEqual(["claude-x"]);
    expect(url).toBe("/v1/models");
    expect(key).toBe("akey");
    expect(ver).toBe("2023-06-01");
  });

  it("strips auth on cross-host redirect, keeps same-host", async () => {
    const seenAuth: Array<string | undefined> = [];
    const target = createHttpServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "redir-model" }] }));
    });
    const targetPort = await listen(target);
    const redir = createHttpServer((_req, res) => {
      // Different host (localhost vs 127.0.0.1) — key must not follow.
      res.writeHead(302, { location: `http://localhost:${targetPort}/v1/models` });
      res.end();
    });
    const redirPort = await listen(redir);
    await expect(discoverCustomModels(`http://127.0.0.1:${redirPort}/v1`, "openai", "secret-key"))
      .resolves.toEqual(["redir-model"]);
    expect(seenAuth).toEqual([undefined]);
  });

  it("errors are key-free: HTTP status, timeout, non-JSON", async () => {
    const up = createHttpServer((req, res) => {
      if (req.url?.includes("slow")) return; // never respond
      if (req.url?.includes("html")) {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>nope</html>");
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad key secret-key" }));
    });
    const port = await listen(up);
    await expect(discoverCustomModels(`http://127.0.0.1:${port}/v1`, "openai", "secret-key"))
      .rejects.toThrow("upstream HTTP 401");
    await expect(discoverCustomModels(`http://127.0.0.1:${port}/html`, "openai", ""))
      .rejects.toThrow("not JSON");
    await expect(
      discoverCustomModels(`http://127.0.0.1:${port}/slow`, "openai", "", { timeoutMs: 200 }),
    ).rejects.toThrow("timed out");
  });
});

describe("POST /api/providers/custom/discover (e2e)", () => {
  it("discovers unsaved, validates, never returns/stores the key", async () => {
    let seenAuth = "";
    const up = createHttpServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "kitani-1" }, { id: "kitani-2" }] }));
    });
    const upPort = await listen(up);

    const store = memoryStore();
    const reg = new ProviderRegistry();
    try {
      const { app } = createApp(loadConfig(), reg.connected({}), store, reg);
      const srv = app.listen(0, "127.0.0.1");
      const port = await listen(srv);
      const post = async (body: unknown) => {
        const r = await fetch(`http://127.0.0.1:${port}/api/providers/custom/discover`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as any };
      };

      const bad = await post({ baseUrl: "https://user:pass@x.example/v1" });
      expect(bad.status).toBe(400);

      const ok = await post({
        baseUrl: `http://127.0.0.1:${upPort}/v1`,
        wireFormat: "openai",
        apiKey: "typed-secret",
      });
      expect(ok.status).toBe(200);
      expect(ok.body.models).toEqual(["kitani-1", "kitani-2"]);
      expect(seenAuth).toBe("Bearer typed-secret");
      expect(JSON.stringify(ok.body)).not.toContain("typed-secret");
      // Nothing persisted: no custom provider, no key setting.
      expect(store.getSetting("custom_providers")).toBeNull();
      expect(JSON.stringify(store.listAudit(50))).not.toContain("typed-secret");
    } finally {
      store.close();
    }
  });
});
