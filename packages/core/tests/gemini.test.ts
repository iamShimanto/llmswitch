import { describe, expect, it } from "vitest";
import {
  fromGeminiResponse,
  geminiStreamEvent,
  geminiUrl,
  toGeminiRequest,
} from "../src/translator/gemini.js";

const req = {
  model: "gemini-2.5-flash",
  messages: [
    { role: "system" as const, content: "Be brief." },
    { role: "user" as const, content: "Hi" },
    { role: "assistant" as const, content: "Hello" },
  ],
  temperature: 0.5,
};

describe("gemini translator", () => {
  it("builds systemInstruction + contents with model roles", () => {
    const out: any = toGeminiRequest(req);
    expect(out.systemInstruction.parts[0].text).toBe("Be brief.");
    expect(out.contents).toEqual([
      { role: "user", parts: [{ text: "Hi" }] },
      { role: "model", parts: [{ text: "Hello" }] },
    ]);
    expect(out.generationConfig.temperature).toBe(0.5);
  });

  it("builds stream and non-stream URLs", () => {
    expect(geminiUrl("https://x", "m", false, "k")).toContain(":generateContent?key=k");
    expect(geminiUrl("https://x", "m", true, "k")).toContain(":streamGenerateContent?alt=sse");
  });

  it("converts response to OpenAI shape", () => {
    const res = fromGeminiResponse(
      {
        candidates: [{ content: { parts: [{ text: "Hi!" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 },
      },
      "gemini-2.5-flash",
    );
    expect(res.choices[0]!.message.content).toBe("Hi!");
    expect(res.usage.total_tokens).toBe(11);
  });

  it("converts SSE candidates to OpenAI chunks", () => {
    const chunk: any = geminiStreamEvent(
      { candidates: [{ content: { parts: [{ text: "Hi" }] } }] },
      "m",
    );
    expect(chunk.choices[0].delta.content).toBe("Hi");
    expect(chunk.choices[0].finish_reason).toBeNull();
  });

  it("sends functionDeclarations + toolConfig from tools/tool_choice", () => {
    const out: any = toGeminiRequest({
      model: "gemini-3-flash",
      messages: [{ role: "user", content: "echo hi" }],
      tools: [{
        type: "function",
        function: {
          name: "shell",
          description: "Run a shell command",
          parameters: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            additionalProperties: false,
            properties: {
              command: { type: "string", description: "cmd" },
              timeout: { type: ["integer", "null"] },
            },
            required: ["command"],
          },
        },
      }],
      tool_choice: { type: "function", function: { name: "shell" } },
    });
    const decl = out.tools[0].functionDeclarations[0];
    expect(decl.name).toBe("shell");
    expect(decl.parameters.type).toBe("OBJECT");
    expect(decl.parameters.$schema).toBeUndefined();
    expect(decl.parameters.additionalProperties).toBeUndefined();
    expect(decl.parameters.properties.command).toEqual({ type: "STRING", description: "cmd" });
    expect(decl.parameters.properties.timeout).toEqual({ type: "INTEGER", nullable: true });
    expect(decl.parameters.required).toEqual(["command"]);
    expect(out.toolConfig.functionCallingConfig).toEqual({
      mode: "ANY",
      allowedFunctionNames: ["shell"],
    });
  });

  it("maps tool_choice auto/none/required to AUTO/NONE/ANY", () => {
    const tools = [{ type: "function" as const, function: { name: "shell", parameters: { type: "object" } } }];
    const mode = (choice: unknown) =>
      (toGeminiRequest({ model: "m", messages: [{ role: "user", content: "x" }], tools, tool_choice: choice }) as any)
        .toolConfig.functionCallingConfig.mode;
    expect(mode("auto")).toBe("AUTO");
    expect(mode("none")).toBe("NONE");
    expect(mode("required")).toBe("ANY");
    expect(mode(undefined)).toBe("AUTO");
  });

  it("converts functionCall parts to tool_calls with thoughtSignature", () => {
    const res = fromGeminiResponse(
      {
        candidates: [{
          content: { parts: [{ functionCall: { name: "shell", args: { command: "echo hi" } }, thoughtSignature: "sig-1" }] },
          finishReason: "STOP",
        }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 },
      },
      "gemini-3-flash",
    );
    expect(res.choices[0]!.finish_reason).toBe("tool_calls");
    const tc = res.choices[0]!.message.tool_calls![0]!;
    expect(tc.function).toEqual({ name: "shell", arguments: '{"command":"echo hi"}' });
    expect(tc.id).toBeTruthy();
    expect(tc.thought_signature).toBe("sig-1");
  });

  it("streams functionCall parts as tool_calls deltas", () => {
    const chunk: any = geminiStreamEvent(
      {
        candidates: [{
          content: { parts: [{ functionCall: { name: "shell", args: { command: "echo hi" } }, thoughtSignature: "sig-2" }] },
          finishReason: "STOP",
        }],
      },
      "m",
    );
    expect(chunk.choices[0].finish_reason).toBe("tool_calls");
    expect(chunk.choices[0].delta.tool_calls[0].function).toEqual({
      name: "shell",
      arguments: '{"command":"echo hi"}',
    });
    expect(chunk.choices[0].delta.tool_calls[0].thought_signature).toBe("sig-2");
  });

  it("echoes thoughtSignature on functionCall history parts", () => {
    const out: any = toGeminiRequest({
      model: "m",
      messages: [
        { role: "user", content: "echo hi" },
        {
          role: "assistant", content: null,
          tool_calls: [{
            id: "call_1", type: "function",
            function: { name: "shell", arguments: '{"command":"echo hi"}' },
            thought_signature: "sig-3",
          }],
        },
        { role: "tool", content: "hi", tool_call_id: "call_1" },
      ],
    });
    expect(out.contents[1].parts[0]).toEqual({
      functionCall: { name: "shell", args: { command: "echo hi" } },
      thoughtSignature: "sig-3",
    });
    expect(out.contents[2].parts[0].functionResponse.name).toBe("shell");
  });
});
