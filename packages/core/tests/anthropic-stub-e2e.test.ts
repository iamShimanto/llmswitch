import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRouter } from "../src/router/index.js";
import { fromAnthropicRequest, toAnthropicResponse } from "../src/translator/anthropic.js";
import type { ResolvedProvider } from "../src/providers/types.js";

/**
 * End-to-end: the REAL router + executor against scripts/stub-upstream.mjs.
 * Proves an Anthropic /v1/messages request's tools actually reach the
 * upstream (the stub logs the tools it received) and the tool_calls come
 * back as a proper tool_use — the exact chain RC-1 + RC-2 broke.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const STUB = join(REPO, "scripts", "stub-upstream.mjs");

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

let stub: ChildProcess;
let stubLog = "";
let stubPort = 0;

/**
 * Child-process stdout arrives asynchronously — on a loaded CI runner the
 * pipe 'data' event can lag the test's assertions even after the response
 * was fully consumed. Poll for the expected line instead of asserting
 * immediately (same pattern as the "listening on" wait in beforeAll).
 */
async function waitForLog(substr: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!stubLog.includes(substr)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

beforeAll(async () => {
  stubPort = await freePort();
  stub = spawn(process.execPath, [STUB, String(stubPort)], { stdio: ["ignore", "pipe", "pipe"] });
  stub.stdout?.on("data", (d) => (stubLog += d.toString()));
  stub.stderr?.on("data", (d) => (stubLog += d.toString()));
  // Wait for the listening line (bounded).
  const deadline = Date.now() + 10_000;
  while (!stubLog.includes("listening on")) {
    if (Date.now() > deadline) throw new Error(`stub did not start; log so far: ${stubLog}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}, 20_000);

afterAll(() => {
  stub?.kill();
});

function stubProvider(): ResolvedProvider {
  return {
    id: "stub",
    name: "Stub",
    baseUrl: `http://127.0.0.1:${stubPort}/v1`,
    wireFormat: "openai",
    models: ["stub-gpt"],
    defaultModel: "stub-gpt",
    costTier: 1,
    apiKey: "",
    authType: "none",
  } as ResolvedProvider;
}

const anthropicBody = (stream = false) => ({
  model: "stub:stub-gpt",
  max_tokens: 1024,
  tools: [
    {
      name: "get_weather",
      description: "Get the current weather for a city",
      input_schema: {
        type: "object",
        properties: { city: { type: "string", description: "City name" } },
        required: ["city"],
      },
    },
  ],
  tool_choice: { type: "tool", name: "get_weather" },
  messages: [{ role: "user", content: "What is the weather in Dhaka? Use the get_weather tool." }],
  ...(stream ? { stream: true } : {}),
});

describe("anthropic tools end-to-end via stub upstream", () => {
  it("non-streaming: tools reach upstream and tool_calls come back as tool_use", async () => {
    stubLog = "";
    const router = createRouter([stubProvider()]);
    const chatBody = fromAnthropicRequest(anthropicBody() as any);
    expect(chatBody.tools).toHaveLength(1);
    const result = await router.route(chatBody, { strategy: "priority", bypassCache: true });
    expect(result.response).toBeDefined();
    // The stub logged the tools it received — proof they were forwarded.
    expect(await waitForLog('"name":"get_weather"')).toBe(true);
    expect(stubLog).toContain('tool_choice: {"type":"function","function":{"name":"get_weather"}}');
    const anthropic = toAnthropicResponse(result.response!, "stub:stub-gpt") as any;
    expect(anthropic.stop_reason).toBe("tool_use");
    expect(anthropic.content).toEqual([
      {
        type: "tool_use",
        id: "call_stub_1",
        name: "Write",
        input: { path: "/tmp/claude-smoke-gw.txt", content: "SMOKE-OK" },
      },
    ]);
  }, 20_000);

  it("streaming: tool_calls split across chunks reassemble in order", async () => {
    stubLog = "";
    const router = createRouter([stubProvider()]);
    const chatBody = fromAnthropicRequest(anthropicBody(true) as any);
    const result = await router.route(chatBody, { strategy: "priority", bypassCache: true });
    expect(result.stream).toBeDefined();
    const toolDeltas: any[] = [];
    let finish: string | null = null;
    for await (const chunk of result.stream!) {
      const c = chunk as any;
      for (const tc of c.choices?.[0]?.delta?.tool_calls ?? []) toolDeltas.push(tc);
      if (c.choices?.[0]?.finish_reason) finish = c.choices[0].finish_reason;
    }
    expect(await waitForLog('"name":"get_weather"')).toBe(true);
    expect(finish).toBe("tool_calls");
    // First delta carries id+name, later ones only argument fragments.
    expect(toolDeltas[0].id).toBe("call_stub_1");
    expect(toolDeltas[0].function.name).toBe("Write");
    const args = toolDeltas.map((t) => t.function?.arguments ?? "").join("");
    expect(args).toBe('{"path":"/tmp/claude-smoke-gw.txt","content":"SMOKE-OK"}');
  }, 20_000);
});
