import { describe, expect, it } from "vitest";
import {
  createOpenAIStreamNormalizer,
  normalizeChatResponse,
} from "../src/translator/openaiCompat.js";

// Antigravity IDE invalid_union regression: reasoning models emit
// delta:{reasoning:"The",channel:"analysis"} with no content field.
describe("openaiCompat stream normalization", () => {
  it("reasoning-only chunk gains content:\"\" and canonical reasoning_content", () => {
    const n = createOpenAIStreamNormalizer({ model: "m", includeUsage: false });
    const out = n.push({
      id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "m",
      system_fingerprint: "fp", x_groq: { id: "x" },
      choices: [{ index: 0, delta: { reasoning: "The", channel: "analysis" }, finish_reason: null }],
    })!;
    const delta = (out.choices as any[])[0].delta;
    expect(delta.content).toBe("");
    expect(delta.reasoning_content).toBe("The");
    expect(delta.reasoning).toBeUndefined();
    expect(delta.channel).toBeUndefined();
    expect(out.x_groq).toBeUndefined();
    expect((out.choices as any[])[0].logprobs).toBeNull();
  });

  it("reasoning_content chunk keeps reasoning and gains content", () => {
    const n = createOpenAIStreamNormalizer({ model: "m", includeUsage: false });
    const out = n.push({
      choices: [{ delta: { role: "assistant", reasoning_content: "hmm" } }],
    })!;
    const delta = (out.choices as any[])[0].delta;
    expect(delta).toMatchObject({ role: "assistant", content: "", reasoning_content: "hmm" });
    expect(out.id).toBeTruthy();
    expect(out.object).toBe("chat.completion.chunk");
    expect(typeof out.created).toBe("number");
  });

  it("usage-only chunk dropped unless client requested include_usage", () => {
    const chunk = { id: "c", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } };
    expect(createOpenAIStreamNormalizer({ model: "m", includeUsage: false }).push(chunk)).toBeNull();
    const kept = createOpenAIStreamNormalizer({ model: "m", includeUsage: true }).push(chunk)!;
    expect(kept.choices).toEqual([]);
    expect((kept.usage as any).total_tokens).toBe(5);
  });

  it("usage on a content chunk is stripped when not requested", () => {
    const n = createOpenAIStreamNormalizer({ model: "m", includeUsage: false });
    const out = n.push({
      choices: [{ delta: { content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })!;
    expect(out.usage).toBeUndefined();
  });

  it("tool-call fragments are completed and id/name carried across fragments", () => {
    const n = createOpenAIStreamNormalizer({ model: "m", includeUsage: false });
    const first = n.push({
      choices: [{ delta: { tool_calls: [{ function: { name: "shell", arguments: "{\"comm" } }] }, finish_reason: null }],
    })!;
    const tc1 = (first.choices as any[])[0].delta.tool_calls[0];
    expect(tc1.index).toBe(0);
    expect(tc1.id).toBeTruthy();
    expect(tc1.type).toBe("function");
    expect((first.choices as any[])[0].delta.content).toBe("");
    const second = n.push({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "and\":\"ls\"}" } }] }, finish_reason: "tool_use" }],
    })!;
    const tc2 = (second.choices as any[])[0].delta.tool_calls[0];
    expect(tc2.id).toBe(tc1.id);
    expect(tc2.function.name).toBe("shell");
    expect((second.choices as any[])[0].finish_reason).toBe("tool_calls");
  });

  it("unknown finish_reason maps onto the OpenAI enum", () => {
    const n = createOpenAIStreamNormalizer({ model: "m", includeUsage: false });
    const out = n.push({ choices: [{ delta: { content: "" }, finish_reason: "end_turn" }] })!;
    expect((out.choices as any[])[0].finish_reason).toBe("stop");
  });
});

describe("openaiCompat non-stream normalization", () => {
  it("tool-call message content:null becomes empty string, reasoning folded", () => {
    const out = normalizeChatResponse({
      id: "chatcmpl-9", created: 5, model: "m",
      choices: [{
        index: 0,
        message: {
          role: "assistant", content: null, reasoning: "plan",
          tool_calls: [{ function: { name: "shell", arguments: "{}" } }],
        },
        finish_reason: "tool_calls",
      }],
      usage: { prompt_tokens: 4, completion_tokens: 6 },
    }, "m");
    const choice = (out.choices as any[])[0];
    expect(choice.message.content).toBe("");
    expect(choice.message.reasoning_content).toBe("plan");
    expect(choice.message.reasoning).toBeUndefined();
    expect(choice.message.tool_calls[0].id).toBeTruthy();
    expect(choice.message.tool_calls[0].type).toBe("function");
    expect(choice.message.tool_calls[0].index).toBeUndefined();
    expect((out.usage as any).total_tokens).toBe(10);
    expect(out.object).toBe("chat.completion");
  });
});
