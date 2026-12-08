import { describe, expect, it } from "vitest";
import { fromAnthropicRequest, toAnthropicResponse } from "../src/translator/anthropic.js";

const baseBody = {
  model: "test-model",
  messages: [{ role: "user" as const, content: "Create a file." }],
};

describe("fromAnthropicRequest tools passthrough", () => {
  it("converts Anthropic tool defs to OpenAI tool defs", () => {
    const req = fromAnthropicRequest({
      ...baseBody,
      tools: [
        {
          name: "Write",
          description: "Write a file",
          input_schema: { type: "object", properties: { path: { type: "string" } } },
        },
        { name: "Bash", description: "Run a command", input_schema: { type: "object" } },
      ],
    });
    expect(req.tools).toEqual([
      {
        type: "function",
        function: {
          name: "Write",
          description: "Write a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
      {
        type: "function",
        function: { name: "Bash", description: "Run a command", parameters: { type: "object" } },
      },
    ]);
  });

  it("drops tool defs without a name and leaves tools unset when empty", () => {
    const req = fromAnthropicRequest({
      ...baseBody,
      tools: [{ description: "no name", input_schema: { type: "object" } }],
    });
    expect(req.tools).toBeUndefined();
    expect(fromAnthropicRequest(baseBody).tools).toBeUndefined();
  });

  it("maps tool_choice variants", () => {
    expect(fromAnthropicRequest({ ...baseBody, tool_choice: { type: "auto" } }).tool_choice).toBe("auto");
    expect(fromAnthropicRequest({ ...baseBody, tool_choice: { type: "any" } }).tool_choice).toBe("required");
    expect(fromAnthropicRequest({ ...baseBody, tool_choice: { type: "none" } }).tool_choice).toBe("none");
    expect(
      fromAnthropicRequest({ ...baseBody, tool_choice: { type: "tool", name: "Bash" } }).tool_choice,
    ).toEqual({ type: "function", function: { name: "Bash" } });
  });

  it("still converts tool_use / tool_result messages (regression)", () => {
    const req = fromAnthropicRequest({
      model: "test-model",
      messages: [
        { role: "user" as const, content: "Do it." },
        {
          role: "assistant" as const,
          content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }],
        },
        {
          role: "user" as const,
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
        },
      ],
      tools: [{ name: "Bash", input_schema: { type: "object" } }],
    });
    expect(req.tools).toHaveLength(1);
    expect(req.messages[1].tool_calls).toEqual([
      { id: "toolu_1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } },
    ]);
    expect(req.messages[2]).toMatchObject({ role: "tool", tool_call_id: "toolu_1" });
  });
});

describe("toAnthropicResponse tool_calls round trip", () => {
  it("maps upstream tool_calls to Anthropic tool_use blocks", () => {
    const res = toAnthropicResponse(
      {
        id: "chatcmpl-1",
        model: "test-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "call_1", type: "function", function: { name: "Write", arguments: '{"path":"/tmp/x"}' } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      "test-model",
    );
    expect(res.stop_reason).toBe("tool_use");
    expect(res.content).toEqual([
      { type: "tool_use", id: "call_1", name: "Write", input: { path: "/tmp/x" } },
    ]);
  });

  it("falls back to parsing a ```tool_call text block when finish_reason is tool_calls but no native calls exist", () => {
    const res = toAnthropicResponse(
      {
        id: "chatcmpl-2",
        model: "test-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: '```tool_call\n{"name": "Write", "arguments": {"path": "/tmp/x"}}\n```',
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      "test-model",
    );
    expect(res.stop_reason).toBe("tool_use");
    // The raw fence must NOT leak as a visible text block.
    expect(res.content).toEqual([
      { type: "tool_use", id: expect.any(String), name: "Write", input: { path: "/tmp/x" } },
    ]);
  });

  it("downgrades to end_turn when finish_reason is tool_calls but the text parses to nothing", () => {
    const res = toAnthropicResponse(
      {
        id: "chatcmpl-3",
        model: "test-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "I will write the file now." },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
      "test-model",
    );
    expect(res.stop_reason).toBe("end_turn");
    expect(res.content).toEqual([{ type: "text", text: "I will write the file now." }]);
  });

  it("never leaks reasoning_content into text blocks", () => {
    const res = toAnthropicResponse(
      {
        id: "chatcmpl-4",
        model: "test-model",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: "Hello!",
              reasoning_content: "SECRET-CHAIN-OF-THOUGHT must never surface",
            } as never,
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 51, total_tokens: 61 },
      },
      "test-model",
    );
    expect(JSON.stringify(res)).not.toContain("SECRET-CHAIN-OF-THOUGHT");
    expect(res.content).toEqual([{ type: "text", text: "Hello!" }]);
  });
});

describe("toAnthropicRequest forwards tools to Anthropic-wire providers", () => {
  it("converts OpenAI tool defs + tool_choice to Anthropic shape", async () => {
    const { toAnthropicRequest } = await import("../src/translator/anthropic.js");
    const out = toAnthropicRequest({
      model: "claude-x",
      messages: [{ role: "user", content: "Hi" }],
      tools: [
        { type: "function", function: { name: "Write", description: "Write a file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
      ],
      tool_choice: { type: "function", function: { name: "Write" } },
    });
    expect(out.tools).toEqual([
      {
        name: "Write",
        description: "Write a file",
        input_schema: { type: "object", properties: { path: { type: "string" } } },
      },
    ]);
    expect(out.tool_choice).toEqual({ type: "tool", name: "Write" });
  });

  it("maps tool_choice strings auto/none/required", async () => {
    const { toAnthropicRequest } = await import("../src/translator/anthropic.js");
    const base = { model: "claude-x", messages: [{ role: "user", content: "Hi" }] };
    expect(toAnthropicRequest({ ...base, tool_choice: "auto" }).tool_choice).toEqual({ type: "auto" });
    expect(toAnthropicRequest({ ...base, tool_choice: "none" }).tool_choice).toEqual({ type: "none" });
    expect(toAnthropicRequest({ ...base, tool_choice: "required" }).tool_choice).toEqual({ type: "any" });
    expect(toAnthropicRequest(base)).not.toHaveProperty("tools");
    expect(toAnthropicRequest(base)).not.toHaveProperty("tool_choice");
  });
});

describe("fromAnthropicResponse forwards tool_use (Anthropic-native path)", () => {
  it("maps tool_use blocks to OpenAI tool_calls with finish_reason tool_calls", async () => {
    const { fromAnthropicResponse } = await import("../src/translator/anthropic.js");
    const res = fromAnthropicResponse(
      {
        id: "msg_1",
        content: [
          { type: "text", text: "Calling it now." },
          { type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      "claude-x",
    );
    expect(res.choices[0]!.finish_reason).toBe("tool_calls");
    expect(res.choices[0]!.message.content).toBe("Calling it now.");
    expect(res.choices[0]!.message.tool_calls).toEqual([
      { id: "toolu_9", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } },
    ]);
  });

  it("maps end_turn/max_tokens stop reasons to OpenAI finish reasons", async () => {
    const { fromAnthropicResponse } = await import("../src/translator/anthropic.js");
    const mk = (stop_reason: string) =>
      fromAnthropicResponse(
        { id: "msg_1", content: [{ type: "text", text: "x" }], stop_reason, usage: { input_tokens: 1, output_tokens: 1 } },
        "claude-x",
      );
    expect(mk("end_turn").choices[0]!.finish_reason).toBe("stop");
    expect(mk("max_tokens").choices[0]!.finish_reason).toBe("length");
    expect(mk("stop_sequence").choices[0]!.finish_reason).toBe("stop");
  });
});

describe("anthropicStreamEvent forwards tool_use deltas", () => {
  it("maps content_block_start tool_use to a tool_calls delta", async () => {
    const { anthropicStreamEvent } = await import("../src/translator/anthropic.js");
    const chunk = anthropicStreamEvent(
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_7", name: "Write", input: {} } },
      "claude-x",
    );
    expect(chunk!.choices[0].delta.tool_calls).toEqual([
      { index: 0, id: "toolu_7", type: "function", function: { name: "Write", arguments: "" } },
    ]);
    expect(chunk!.choices[0].finish_reason).toBeNull();
  });

  it("maps input_json_delta to tool_calls argument deltas", async () => {
    const { anthropicStreamEvent } = await import("../src/translator/anthropic.js");
    const chunk = anthropicStreamEvent(
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      "claude-x",
    );
    expect(chunk!.choices[0].delta.tool_calls).toEqual([
      { index: 0, function: { arguments: '{"path":' } },
    ]);
  });

  it("maps message_delta stop_reason and leaves message_stop finish-free", async () => {
    const { anthropicStreamEvent } = await import("../src/translator/anthropic.js");
    const delta = anthropicStreamEvent(
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
      "claude-x",
    );
    expect(delta!.choices[0].finish_reason).toBe("tool_calls");
    // message_stop is a bare terminator — a second finish here would
    // overwrite tool_calls in tapStream's last-wins assembly.
    const stop = anthropicStreamEvent({ type: "message_stop" }, "claude-x");
    expect(stop!.choices[0].finish_reason).toBeNull();
  });
});
