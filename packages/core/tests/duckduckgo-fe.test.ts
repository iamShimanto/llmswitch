import { describe, expect, it } from "vitest";
import {
  executeDuckDuckGoChat,
  extractDuckAiBundlePath,
  extractDuckAiFeVersion,
} from "../src/executor/duckduckgo.js";
import type { ResolvedProvider } from "../src/providers/types.js";

// Regression tests for the Dec 2026 Duck.ai breakage (dead since 26 Nov):
// the live homepage's fe-version dropped its trailing `-<hex>` suffix and
// the entry bundle became cache-busted (entry.duckai.<hash>.js). The old
// extractor pattern required the suffix, so every chat silently sent the
// stale April-2026 fallback version, and the solved challenge's meta.stack
// pointed at a bundle that no longer exists — upstream 418 ERR_CHALLENGE.

const HOME_HTML = `<html><head>
<script src="/dist/duckai-dist/lib.07b5a4fd2727018021299dfb.js"></script>
<script src="/dist/duckai-dist/entry.duckai.d7ad69d8bb5ea6faa1ee.js"></script>
</head><body>serp_20261201_105407_ET</body></html>`;

function ddgProvider(): ResolvedProvider {
  return {
    id: "duckduckgo-web",
    name: "DuckDuckGo AI Chat",
    baseUrl: "https://duck.ai",
    apiKey: "",
    allKeys: [""],
  } as ResolvedProvider;
}

describe("extractDuckAiFeVersion", () => {
  it("matches the current suffix-less format (Dec 2026)", () => {
    expect(extractDuckAiFeVersion(HOME_HTML)).toBe("serp_20261201_105407_ET");
  });

  it("still matches the old format with the -hex suffix", () => {
    expect(extractDuckAiFeVersion("x serp_20260424_180649_ET-0bdc33b2a02ebf8f235def65d887787f694720a1 y")).toBe(
      "serp_20260424_180649_ET-0bdc33b2a02ebf8f235def65d887787f694720a1",
    );
  });

  it("returns null when no version is present", () => {
    expect(extractDuckAiFeVersion("<html></html>")).toBeNull();
  });
});

describe("extractDuckAiBundlePath", () => {
  it("extracts the live cache-busted entry bundle path", () => {
    expect(extractDuckAiBundlePath(HOME_HTML)).toBe(
      "/dist/duckai-dist/entry.duckai.d7ad69d8bb5ea6faa1ee.js",
    );
  });

  it("returns null for the old unhashed bundle name (solver default covers it)", () => {
    expect(extractDuckAiBundlePath('<script src="/dist/duckai-dist/entry.duckai.js"></script>')).toBeNull();
  });

  it("returns null when no entry bundle is present", () => {
    expect(extractDuckAiBundlePath("<html></html>")).toBeNull();
  });
});

describe("executeDuckDuckGoChat warm-up (live fe-version + bundle path)", () => {
  it("sends the live fe-version and passes the live bundle path to the solver", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    let solverOpts: { bundlePath?: string } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init.headers as HeadersInit).entries());
      calls.push({ url, headers });
      if (url === "https://duck.ai/") {
        return new Response(HOME_HTML, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.endsWith("/duckchat/v1/status")) {
        return new Response("ok", { status: 200, headers: { "x-vqd-hash-1": "raw-challenge" } });
      }
      const body =
        "data: " + JSON.stringify({ message: "ok" }) + "\n\n" + "data: [DONE]\n\n";
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const res = await executeDuckDuckGoChat(
      ddgProvider(),
      "gpt-5.6-luna",
      { model: "gpt-5.6-luna", messages: [{ role: "user" as const, content: "say ok" }] },
      fetchFn,
      120_000,
      async (h, opts) => {
        solverOpts = opts;
        return `solved:${h}`;
      },
    );
    expect(res.response!.choices[0]!.message.content).toBe("ok");
    // The solver must see the LIVE bundle path so meta.stack points at it.
    expect(solverOpts).toEqual({ bundlePath: "/dist/duckai-dist/entry.duckai.d7ad69d8bb5ea6faa1ee.js" });
    const chat = calls.find((c) => c.url.endsWith("/duckchat/v1/chat"))!;
    // The chat call must carry the LIVE fe-version, not the April-2026 fallback.
    expect(chat.headers["x-fe-version"]).toBe("serp_20261201_105407_ET");
    expect(chat.headers["x-vqd-hash-1"]).toBe("solved:raw-challenge");
  });

  it("falls back to the solver default when the homepage has no bundle path", async () => {
    let solverOpts: { bundlePath?: string } | undefined = { bundlePath: "sentinel" };
    const fetchFn = (async (url: string) => {
      if (url === "https://duck.ai/") {
        return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      if (url.endsWith("/duckchat/v1/status")) {
        return new Response("ok", { status: 200, headers: { "x-vqd-hash-1": "raw" } });
      }
      return new Response("data: " + JSON.stringify({ message: "ok" }) + "\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    await executeDuckDuckGoChat(
      ddgProvider(),
      "gpt-5.6-luna",
      { model: "gpt-5.6-luna", messages: [{ role: "user" as const, content: "say ok" }] },
      fetchFn,
      120_000,
      async (h, opts) => {
        solverOpts = opts;
        return `solved:${h}`;
      },
    );
    expect(solverOpts).toBeUndefined();
  });
});
