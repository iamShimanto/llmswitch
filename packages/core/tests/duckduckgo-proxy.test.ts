import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { connect as netConnect } from "node:net";
import { request as httpRequest } from "node:http";
import { ProxyAgent } from "undici";
import {
  ddgProxyDispatcher,
  executeDuckDuckGoChat,
} from "../src/executor/duckduckgo.js";
import type { ResolvedProvider } from "../src/providers/types.js";

// LLMSWITCH_DDG_PROXY: Duck.ai 418s flagged datacenter IPs, so all Duck.ai
// calls can be routed through a clean egress proxy. Unset = direct egress.

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  delete process.env.LLMSWITCH_DDG_PROXY;
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

describe("ddgProxyDispatcher", () => {
  it("returns undefined when the env var is unset or blank", () => {
    delete process.env.LLMSWITCH_DDG_PROXY;
    expect(ddgProxyDispatcher()).toBeUndefined();
    process.env.LLMSWITCH_DDG_PROXY = "   ";
    expect(ddgProxyDispatcher()).toBeUndefined();
  });

  it("returns a ProxyAgent for a valid http(s) proxy URL", () => {
    process.env.LLMSWITCH_DDG_PROXY = "http://127.0.0.1:3128";
    const d = ddgProxyDispatcher();
    expect(d).toBeInstanceOf(ProxyAgent);
  });

  it("fails fast on an invalid or non-http(s) value", () => {
    process.env.LLMSWITCH_DDG_PROXY = "not a url";
    expect(() => ddgProxyDispatcher()).toThrow(/LLMSWITCH_DDG_PROXY.*not a valid URL/);
    process.env.LLMSWITCH_DDG_PROXY = "socks5://127.0.0.1:1080";
    expect(() => ddgProxyDispatcher()).toThrow(/must be an http\(s\)/);
  });
});

describe("executeDuckDuckGoChat proxy wiring", () => {
  it("uses undici's own fetch (not the injected one) when the proxy is set", async () => {
    process.env.LLMSWITCH_DDG_PROXY = "http://127.0.0.1:9"; // nothing listens here
    let mockCalls = 0;
    const fetchFn = (async () => {
      mockCalls += 1;
      return new Response("", { status: 200 });
    }) as typeof fetch;
    const provider = {
      id: "duckduckgo-web",
      name: "DuckDuckGo AI Chat",
      baseUrl: "https://duck.ai",
      apiKey: "",
      allKeys: [""],
    } as ResolvedProvider;
    // The injected mock must NOT be called: proxied calls go through
    // undiciFetch + ProxyAgent (version-consistent by construction).
    await expect(
      executeDuckDuckGoChat(
        provider,
        "gpt-5.6-luna",
        { model: "gpt-5.6-luna", messages: [{ role: "user" as const, content: "say ok" }] },
        fetchFn,
        120_000,
        async (h) => `solved:${h}`,
      ),
    ).rejects.toThrow(/duckduckgo network error/);
    expect(mockCalls).toBe(0);
  });

  it("uses the injected fetch unchanged when the proxy is unset", async () => {
    delete process.env.LLMSWITCH_DDG_PROXY;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === "https://duck.ai/") return new Response("<html></html>", { status: 200 });
      if (url.endsWith("/duckchat/v1/status")) {
        return new Response("ok", { status: 200, headers: { "x-vqd-4": "t" } });
      }
      return new Response("data: " + JSON.stringify({ message: "ok" }) + "\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const provider = {
      id: "duckduckgo-web",
      name: "DuckDuckGo AI Chat",
      baseUrl: "https://duck.ai",
      apiKey: "",
      allKeys: [""],
    } as ResolvedProvider;
    const res = await executeDuckDuckGoChat(
      provider,
      "gpt-5.6-luna",
      { model: "gpt-5.6-luna", messages: [{ role: "user" as const, content: "say ok" }] },
      fetchFn,
      120_000,
      async (h) => h,
    );
    expect(res.response!.choices[0]!.message.content).toBe("ok");
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect("dispatcher" in (c.init as Record<string, unknown>)).toBe(false);
    }
  });

  it("a real chat flows end-to-end through a local HTTP proxy (proves the path)", async () => {
    // Fake duck.ai origin (plain http so the proxy needs no TLS of its own).
    const originSeen: string[] = [];
    const origin = createServer((req, res) => {
      originSeen.push(`${req.method} ${req.url}`);
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html>serp_20261201_105407_ET</html>");
        return;
      }
      if (req.url === "/duckchat/v1/status") {
        res.writeHead(200, { "x-vqd-hash-1": "raw-challenge" });
        res.end("ok");
        return;
      }
      if (req.url === "/duckchat/v1/chat") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end("data: " + JSON.stringify({ message: "proxied ok" }) + "\n\ndata: [DONE]\n\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(origin);
    const originPort = await listen(origin);

    // Minimal forward proxy: absolute-form requests are forwarded verbatim,
    // and CONNECT tunnels (what ProxyAgent uses for every target) are
    // dialled through to the origin.
    const seen: string[] = [];
    const proxy = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const target = new URL(req.url!);
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const fwd = httpRequest(
          { method: req.method, hostname: target.hostname, port: target.port, path: target.pathname + target.search, headers: req.headers },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        fwd.on("error", () => {
          res.writeHead(502);
          res.end();
        });
        fwd.end(Buffer.concat(chunks));
      });
    });
    proxy.on("connect", (req, socket) => {
      seen.push(`CONNECT ${req.url}`);
      const [host, port] = (req.url ?? "").split(":");
      const up = netConnect(Number(port), host, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    });
    servers.push(proxy);
    const proxyPort = await listen(proxy);

    process.env.LLMSWITCH_DDG_PROXY = `http://127.0.0.1:${proxyPort}`;
    const provider = {
      id: "duckduckgo-web",
      name: "DuckDuckGo AI Chat",
      baseUrl: `http://127.0.0.1:${originPort}`,
      apiKey: "",
      allKeys: [""],
    } as ResolvedProvider;
    const res = await executeDuckDuckGoChat(
      provider,
      "gpt-5.6-luna",
      { model: "gpt-5.6-luna", messages: [{ role: "user" as const, content: "say ok" }] },
      fetch,
      120_000,
      async (h) => `solved:${h}`,
    );
    expect(res.response!.choices[0]!.message.content).toBe("proxied ok");
    // All three Duck.ai calls went through the proxy as CONNECT tunnels
    // (the tunnel is a pooled keep-alive connection, so the count is ≥1).
    expect(seen.filter((s) => s === `CONNECT 127.0.0.1:${originPort}`).length).toBeGreaterThanOrEqual(1);
    // …and arrived at the origin with the right paths.
    expect(originSeen).toContain("GET /");
    expect(originSeen).toContain("GET /duckchat/v1/status");
    expect(originSeen).toContain("POST /duckchat/v1/chat");
  });
});
