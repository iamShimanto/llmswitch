import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chatToResponses,
  responsesStreamEvents,
  responsesToChat,
  ResponsesStreamTranslator,
} from "../src/ingress/responses.js";
import { createRouter } from "../src/router/index.js";
import type { ChatCompletionResponse, ResolvedProvider } from "../src/providers/types.js";

function chatResp(text: string): ChatCompletionResponse {
  return {
    id: "chatcmpl-1", model: "m",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  };
}

describe("responsesToChat", () => {
  it("maps string input + instructions", () => {
    const c = responsesToChat({ model: "auto", input: "hello", instructions: "be nice" });
    expect(c.messages).toEqual([
      { role: "system", content: "be nice" },
      { role: "user", content: "hello" },
    ]);
    expect(c.model).toBe("auto");
  });

  it("maps message array with content parts", () => {
    const c = responsesToChat({
      model: "auto",
      input: [
        { role: "user", content: [{ type: "input_text", text: "hi" }, { type: "input_text", text: " there" }] },
        { role: "assistant", content: "yo" },
      ],
    });
    expect(c.messages[0]).toEqual({ role: "user", content: "hi there" });
    expect(c.messages[1]).toEqual({ role: "assistant", content: "yo" });
  });

  it("maps max_output_tokens → max_tokens", () => {
    const c = responsesToChat({ model: "auto", input: "x", max_output_tokens: 50 });
    expect(c.max_tokens).toBe(50);
  });

  it("maps function tools + specific tool_choice (Codex shape)", () => {
    const c = responsesToChat({
      model: "auto",
      input: "run it",
      tools: [
        {
          type: "function",
          name: "shell",
          description: "Run a shell command",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
        { type: "web_search" },
        { type: "local_shell" },
        { type: "custom", name: "apply_patch" },
      ],
      tool_choice: { type: "function", name: "shell" },
      parallel_tool_calls: false,
    });
    expect(c.tools).toEqual([
      {
        type: "function",
        function: {
          name: "shell",
          description: "Run a shell command",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
      },
    ]);
    expect(c.tool_choice).toEqual({ type: "function", function: { name: "shell" } });
    expect(c.parallel_tool_calls).toBe(false);
  });

  it("maps tool_choice auto/none/required", () => {
    const tools = [{ type: "function", name: "shell", parameters: { type: "object" } }];
    for (const choice of ["auto", "none", "required"]) {
      expect(responsesToChat({ model: "m", input: "x", tools, tool_choice: choice }).tool_choice).toBe(choice);
    }
  });

  it("maps function_call + function_call_output round-trip items", () => {
    const c = responsesToChat({
      model: "auto",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "echo hi" }] },
        { type: "function_call", call_id: "call_1", name: "shell", arguments: '{"command":"echo hi"}' },
        { type: "function_call_output", call_id: "call_1", output: "hi" },
      ],
    });
    expect(c.messages).toEqual([
      { role: "user", content: "echo hi" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "shell", arguments: '{"command":"echo hi"}' } },
        ],
      },
      { role: "tool", content: "hi", tool_call_id: "call_1" },
    ]);
  });
});

describe("chatToResponses", () => {
  it("shapes a Responses API object", () => {
    const r = chatToResponses(chatResp("Paris"), "gpt-4o");
    expect(r.object).toBe("response");
    expect(r.status).toBe("completed");
    expect(r.id.startsWith("resp_")).toBe(true);
    expect(r.output[0]).toMatchObject({ type: "message" });
    expect((r.output[0] as any).content[0].text).toBe("Paris");
    expect(r.usage).toEqual({ input_tokens: 5, output_tokens: 7, total_tokens: 12 });
  });

  it("emits function_call output items from tool_calls", () => {
    const chat: ChatCompletionResponse = {
      id: "chatcmpl-2", model: "m",
      choices: [{
        index: 0,
        message: {
          role: "assistant", content: "",
          tool_calls: [{ id: "call_9", type: "function", function: { name: "shell", arguments: '{"command":"echo hi"}' } }],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    };
    const r = chatToResponses(chat, "m");
    expect(r.output).toHaveLength(1);
    expect(r.output[0]).toMatchObject({
      type: "function_call", call_id: "call_9", name: "shell",
      arguments: '{"command":"echo hi"}', status: "completed",
    });
  });
});

describe("responsesStreamEvents", () => {
  it("emits created → deltas → completed", () => {
    const evs = responsesStreamEvents("resp_1", "m", ["Hel", "lo"]);
    const joined = evs.join("");
    expect(joined).toContain("event: response.created");
    expect(joined).toContain("event: response.output_text.delta");
    expect(joined).toContain('"delta":"Hel"');
    expect(joined).toContain("event: response.completed");
  });

  it("emits spec function_call event sequence", () => {
    const t = new ResponsesStreamTranslator("resp_2", "m");
    const events = [t.createdEvent()];
    events.push(...t.pushDelta({
      tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "shell", arguments: '{"command":' } }],
    }));
    events.push(...t.pushDelta({
      tool_calls: [{ index: 0, function: { arguments: '"echo hi"}' } }],
    }));
    events.push(...t.finish({ input_tokens: 10, output_tokens: 5 }));
    const types = events.map((e) => /^event: (.+)$/m.exec(e)?.[1]);
    expect(types).toEqual([
      "response.created",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    const completed = JSON.parse(events[events.length - 1]!.split("data: ")[1]!);
    expect(completed.response.output[0]).toMatchObject({
      type: "function_call", call_id: "call_1", name: "shell",
      arguments: '{"command":"echo hi"}', status: "completed",
    });
    expect(completed.response.usage).toEqual({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  });
});

// ---- e2e via stub upstream (real router + executor) ----
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const STUB = join(REPO, "scripts", "stub-upstream.mjs");
let stub: ChildProcess;
let stubLog = "";
let stubPort = 0;

async function waitForLog(substr: string, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!stubLog.includes(substr)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

beforeAll(async () => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  stubPort = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  stub = spawn(process.execPath, [STUB, String(stubPort)], { stdio: ["ignore", "pipe", "pipe"] });
  stub.stdout?.on("data", (d) => (stubLog += d.toString()));
  stub.stderr?.on("data", (d) => (stubLog += d.toString()));
  const deadline = Date.now() + 10_000;
  while (!stubLog.includes("listening on")) {
    if (Date.now() > deadline) throw new Error(`stub did not start; log: ${stubLog}`);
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
    authType: "none",
  } as ResolvedProvider;
}

const codexBody = (stream = false) => ({
  model: "stub:stub-gpt",
  instructions: "You are a coding agent.",
  input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "write the file" }] }],
  tools: [{
    type: "function", name: "shell", description: "Run a shell command",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  }],
  tool_choice: { type: "function", name: "shell" },
  ...(stream ? { stream: true } : {}),
});

describe("responses tools end-to-end via stub upstream", () => {
  it("non-streaming: tools reach upstream, function_call comes back", async () => {
    stubLog = "";
    const router = createRouter([stubProvider()]);
    const chatBody = responsesToChat(codexBody() as any);
    const result = await router.route(chatBody, { strategy: "priority", bypassCache: true });
    expect(await waitForLog('"name":"shell"')).toBe(true);
    expect(stubLog).toContain('tool_choice: {"type":"function","function":{"name":"shell"}}');
    const out = chatToResponses(result.response!, "stub:stub-gpt");
    expect(out.output[0]).toMatchObject({ type: "function_call", call_id: "call_stub_1", name: "Write" });
  }, 20_000);

  it("streaming: upstream tool_call deltas become function_call events", async () => {
    const router = createRouter([stubProvider()]);
    const chatBody = responsesToChat(codexBody(true) as any);
    const result = await router.route(chatBody, { strategy: "priority", bypassCache: true });
    expect(result.stream).toBeDefined();
    const t = new ResponsesStreamTranslator("resp_e2e", "stub:stub-gpt");
    const events = [t.createdEvent()];
    for await (const chunk of result.stream!) {
      const delta = (chunk as any).choices?.[0]?.delta;
      if (delta) events.push(...t.pushDelta(delta));
    }
    events.push(...t.finish({ input_tokens: 12, output_tokens: 8 }));
    const joined = events.join("");
    expect(joined).toContain("event: response.output_item.added");
    expect(joined).toContain('"type":"function_call"');
    expect(joined).toContain("event: response.function_call_arguments.delta");
    const completed = JSON.parse(events[events.length - 1]!.split("data: ")[1]!);
    expect(completed.response.output[0]).toMatchObject({
      type: "function_call", call_id: "call_stub_1", name: "Write", status: "completed",
    });
    expect(JSON.parse(completed.response.output[0].arguments)).toMatchObject({ content: "SMOKE-OK" });
  }, 20_000);

  it("round-trip: function_call_output becomes tool message, final text returns", async () => {
    const router = createRouter([stubProvider()]);
    const chatBody = responsesToChat({
      model: "stub:stub-gpt",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "write the file" }] },
        { type: "function_call", call_id: "call_stub_1", name: "Write", arguments: '{"path":"/tmp/x","content":"SMOKE-OK"}' },
        { type: "function_call_output", call_id: "call_stub_1", output: "written" },
      ],
      tools: codexBody().tools,
    } as any);
    const result = await router.route(chatBody, { strategy: "priority", bypassCache: true });
    const out = chatToResponses(result.response!, "stub:stub-gpt");
    expect(out.output[0]).toMatchObject({ type: "message" });
    expect((out.output[0] as any).content[0].text).toContain("DONE");
  }, 20_000);
});
