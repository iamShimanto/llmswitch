import { describe, expect, it } from "vitest";
import { DDG_SUPERSEDED_MODELS, executeDuckDuckGoChat } from "../src/executor/duckduckgo.js";
import { CATALOG_PROVIDERS } from "../src/providers/catalog.js";
import type { ResolvedProvider } from "../src/providers/types.js";

// Duck.ai free-tier catalog verified live via GET /duckchat/v1/models
// (2026-12-10): gpt-6-luna (new-chat default), gpt-5.4-mini,
// claude-haiku-5-5, mistral-small-2603 (Mistral Small 4),
// tinfoil/gpt-oss-120b, tinfoil/gemma4-31b. Paid-tier ids from that
// catalog must not be listed for the anonymous provider.

const FREE_MODELS = [
  "gpt-6-luna",
  "gpt-5.4-mini",
  "claude-haiku-5-5",
  "mistral-small-2603",
  "tinfoil/gpt-oss-120b",
  "tinfoil/gemma4-31b",
];

function ddgProvider(): ResolvedProvider {
  return {
    id: "duckduckgo-web",
    name: "DuckDuckGo AI Chat",
    baseUrl: "https://duck.ai",
    wireFormat: "openai",
    models: FREE_MODELS,
    defaultModel: "gpt-6-luna",
    costTier: 1,
    authType: "none",
    apiKey: "",
    allKeys: [""],
  } as ResolvedProvider;
}

async function chatPayload(model: string): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> = {};
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/duckchat/v1/status")) {
      return new Response("ok", { status: 200, headers: { "x-vqd-4": "t" } });
    }
    if (url.endsWith("/duckchat/v1/chat")) {
      payload = JSON.parse(init.body as string) as Record<string, unknown>;
      return new Response('data: {"message":"ok"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("", { status: 200 });
  }) as typeof fetch;
  await executeDuckDuckGoChat(
    ddgProvider(),
    model,
    { model, messages: [{ role: "user" as const, content: "say ok" }] },
    fetchFn,
    30_000,
    async (h) => h,
  );
  return payload;
}

describe("duckduckgo model catalog (v0.1.10)", () => {
  it("superseded map migrates saved dashboard state", () => {
    expect(DDG_SUPERSEDED_MODELS).toEqual({
      "gpt-5.6-luna": "gpt-6-luna",
      "claude-haiku-4-5": "claude-haiku-5-5",
    });
  });

  it("lists exactly the current free models + duck-image, Luna default", () => {
    const byId = new Map(CATALOG_PROVIDERS.map((p) => [p.id, p]));
    const web = byId.get("duckduckgo-web")!;
    expect(web.models).toEqual([...FREE_MODELS, "duck-image"]);
    expect(web.defaultModel).toBe("gpt-6-luna");
    const cookie = byId.get("duckduckgo")!;
    expect(cookie.models).toEqual(FREE_MODELS);
    expect(cookie.defaultModel).toBe("gpt-6-luna");
  });

  it("maps legacy ids onto current wire models", async () => {
    expect((await chatPayload("gpt-5.6-luna")).model).toBe("gpt-6-luna");
    expect((await chatPayload("claude-haiku-4-5")).model).toBe("claude-haiku-5-5");
    expect((await chatPayload("mistral-small-4")).model).toBe("mistral-small-2603");
    expect((await chatPayload("gpt-6-luna")).model).toBe("gpt-6-luna");
    expect((await chatPayload("claude-haiku-5-5")).model).toBe("claude-haiku-5-5");
  });

  it("sends per-model reasoningEffort (omit for Mistral, low for gpt-oss)", async () => {
    expect("reasoningEffort" in (await chatPayload("mistral-small-2603"))).toBe(false);
    expect((await chatPayload("tinfoil/gpt-oss-120b")).reasoningEffort).toBe("low");
    expect((await chatPayload("gpt-6-luna")).reasoningEffort).toBe("none");
    expect((await chatPayload("claude-haiku-5-5")).reasoningEffort).toBe("none");
    expect((await chatPayload("tinfoil/gemma4-31b")).reasoningEffort).toBe("none");
  });
});
