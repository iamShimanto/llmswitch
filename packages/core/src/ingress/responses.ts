import { randomBytes } from "node:crypto";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ContentPart,
  ToolDef,
} from "../providers/types.js";

/**
 * OpenAI Responses API (/v1/responses) adapter.
 * Translates to/from the gateway's chat-completions core, including
 * function tools so Codex CLI (wire_api = "responses") can drive
 * tool calling through any OpenAI-wire upstream.
 */

export interface ResponsesRequest {
  model: string;
  input?: string | Array<Record<string, unknown>>;
  instructions?: string;
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  stream?: boolean;
  tools?: unknown;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === "string") return p;
        const part = p as { text?: unknown; output?: unknown };
        if (typeof part?.text === "string") return part.text;
        if (typeof part?.output === "string") return part.output;
        return "";
      })
      .join("");
  }
  return "";
}

function contentParts(content: unknown): string | ContentPart[] {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return textOf(content);
  const parts: ContentPart[] = [];
  let hasImage = false;
  for (const raw of content) {
    const p = raw as { type?: string; text?: unknown; image_url?: unknown };
    if (!p || typeof p !== "object") continue;
    if (
      (p.type === "input_text" || p.type === "output_text" || p.type === "text") &&
      typeof p.text === "string"
    ) {
      parts.push({ type: "text", text: p.text });
    } else if (p.type === "input_image" && typeof p.image_url === "string") {
      hasImage = true;
      parts.push({ type: "image_url", image_url: { url: p.image_url } });
    }
  }
  if (!hasImage) return parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  return parts;
}

/** Responses function tools → chat ToolDef[]. Non-function built-in tool
 *  types (web_search, local_shell, custom, …) are ignored safely: the
 *  gateway cannot execute them upstream, and dropping them beats
 *  crashing the whole request. */
export function responsesToolsToChat(tools: unknown): ToolDef[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out: ToolDef[] = [];
  for (const raw of tools) {
    const t = raw as {
      type?: string;
      name?: unknown;
      description?: unknown;
      parameters?: unknown;
      function?: { name?: unknown; description?: unknown; parameters?: unknown };
    };
    if (!t || typeof t !== "object" || t.type !== "function") continue;
    const name = typeof t.name === "string" ? t.name : t.function?.name;
    if (typeof name !== "string" || !name) continue;
    const description =
      typeof t.description === "string"
        ? t.description
        : typeof t.function?.description === "string"
          ? t.function.description
          : undefined;
    const parameters = t.parameters ?? t.function?.parameters;
    out.push({
      type: "function",
      function: {
        name,
        ...(description !== undefined ? { description } : {}),
        ...(parameters !== undefined ? { parameters } : {}),
      },
    });
  }
  return out.length ? out : undefined;
}

/** Responses tool_choice → chat tool_choice. */
export function responsesToolChoiceToChat(choice: unknown): unknown {
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  if (choice && typeof choice === "object") {
    const c = choice as { type?: string; name?: unknown; function?: { name?: unknown } };
    if (c.type === "function") {
      const name = typeof c.name === "string" ? c.name : c.function?.name;
      if (typeof name === "string" && name) {
        return { type: "function", function: { name } };
      }
    }
    // allowed_tools / hosted-tool choices: fall back to auto.
    return "auto";
  }
  return undefined;
}

export function responsesToChat(body: ResponsesRequest): ChatCompletionRequest {
  const messages: ChatMessage[] = [];
  if (body.instructions) {
    messages.push({ role: "system", content: body.instructions });
  }
  const input = body.input ?? "";
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
  } else {
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      const type = typeof item.type === "string" ? item.type : undefined;
      if (type === "function_call") {
        const callId =
          typeof item.call_id === "string"
            ? item.call_id
            : typeof item.id === "string"
              ? item.id
              : `call_${randomBytes(8).toString("hex")}`;
        const name = typeof item.name === "string" ? item.name : "";
        const args =
          typeof item.arguments === "string"
            ? item.arguments
            : JSON.stringify(item.arguments ?? {});
        const prev = messages[messages.length - 1];
        const call = { id: callId, type: "function", function: { name, arguments: args } };
        if (prev && prev.role === "assistant" && prev.tool_calls) {
          prev.tool_calls.push(call);
        } else {
          messages.push({ role: "assistant", content: null, tool_calls: [call] });
        }
        continue;
      }
      if (type === "function_call_output") {
        const callId =
          typeof item.call_id === "string"
            ? item.call_id
            : typeof item.id === "string"
              ? item.id
              : "";
        messages.push({
          role: "tool",
          content: textOf(item.output),
          ...(callId ? { tool_call_id: callId } : {}),
        });
        continue;
      }
      if (type === "reasoning" || type === "item_reference") continue;
      // Message item (type "message" or bare {role, content}).
      const roleRaw = typeof item.role === "string" ? item.role : "user";
      const role =
        roleRaw === "assistant" || roleRaw === "system" || roleRaw === "developer"
          ? roleRaw === "developer"
            ? "system"
            : roleRaw
          : "user";
      messages.push({ role, content: contentParts(item.content) });
    }
  }
  const tools = responsesToolsToChat(body.tools);
  const toolChoice = tools ? responsesToolChoiceToChat(body.tool_choice) : undefined;
  return {
    model: body.model,
    messages,
    max_tokens: body.max_output_tokens,
    temperature: body.temperature,
    top_p: body.top_p,
    stream: body.stream,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(typeof body.parallel_tool_calls === "boolean"
      ? { parallel_tool_calls: body.parallel_tool_calls }
      : {}),
  };
}

export type ResponsesOutputItem =
  | {
      type: "message";
      id: string;
      status: "completed";
      role: "assistant";
      content: Array<{ type: "output_text"; text: string; annotations: unknown[] }>;
    }
  | {
      type: "function_call";
      id: string;
      call_id: string;
      name: string;
      arguments: string;
      status: "completed";
    };

export interface ResponsesResponse {
  id: string;
  object: "response";
  created_at: number;
  model: string;
  status: "completed" | "incomplete";
  output: ResponsesOutputItem[];
  usage: { input_tokens: number; output_tokens: number; total_tokens: number };
}

export function chatToResponses(
  chat: ChatCompletionResponse,
  model: string,
): ResponsesResponse {
  const message = chat.choices[0]?.message;
  const text = message?.content ?? "";
  const output: ResponsesOutputItem[] = [];
  if (text) {
    output.push({
      type: "message",
      id: `msg_${randomBytes(12).toString("hex")}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const tc of message?.tool_calls ?? []) {
    output.push({
      type: "function_call",
      id: `fc_${randomBytes(12).toString("hex")}`,
      call_id: tc.id || `call_${randomBytes(8).toString("hex")}`,
      name: tc.function?.name ?? "",
      arguments: tc.function?.arguments ?? "{}",
      status: "completed",
    });
  }
  if (!output.length) {
    output.push({
      type: "message",
      id: `msg_${randomBytes(12).toString("hex")}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "", annotations: [] }],
    });
  }
  return {
    id: `resp_${randomBytes(12).toString("hex")}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "completed",
    output,
    usage: {
      input_tokens: chat.usage.prompt_tokens,
      output_tokens: chat.usage.completion_tokens,
      total_tokens: chat.usage.total_tokens,
    },
  };
}

export interface ResponsesStreamDelta {
  content?: string | null;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

interface OpenItem {
  kind: "message" | "function_call";
  id: string;
  outputIndex: number;
  text: string;
  callId?: string;
  name?: string;
  args?: string;
  toolIndex?: number;
}

/**
 * Stateful chat-chunk → Responses SSE translator. Emits the spec event
 * sequence for text and function_call items and builds the final
 * `output` array for response.completed.
 */
export class ResponsesStreamTranslator {
  private seq = 0;
  private nextOutputIndex = 0;
  private open: OpenItem | null = null;
  private readonly doneItems: ResponsesOutputItem[] = [];
  private readonly toolItems = new Map<number, OpenItem>();

  constructor(
    private readonly respId: string,
    private readonly model: string,
  ) {}

  private ev(type: string, data: Record<string, unknown>): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: this.seq++, ...data })}\n\n`;
  }

  createdEvent(): string {
    return this.ev("response.created", {
      response: {
        id: this.respId,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        model: this.model,
        status: "in_progress",
        output: [],
      },
    });
  }

  private closeOpen(events: string[]): void {
    const item = this.open;
    if (!item) return;
    this.open = null;
    if (item.kind === "message") {
      events.push(
        this.ev("response.output_text.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: 0,
          text: item.text,
        }),
        this.ev("response.content_part.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          content_index: 0,
          part: { type: "output_text", text: item.text, annotations: [] },
        }),
      );
      const done: ResponsesOutputItem = {
        type: "message",
        id: item.id,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: item.text, annotations: [] }],
      };
      this.doneItems.push(done);
      events.push(
        this.ev("response.output_item.done", { output_index: item.outputIndex, item: done }),
      );
    } else {
      const args = item.args ?? "";
      events.push(
        this.ev("response.function_call_arguments.done", {
          item_id: item.id,
          output_index: item.outputIndex,
          arguments: args,
        }),
      );
      const done: ResponsesOutputItem = {
        type: "function_call",
        id: item.id,
        call_id: item.callId ?? `call_${randomBytes(8).toString("hex")}`,
        name: item.name ?? "",
        arguments: args || "{}",
        status: "completed",
      };
      this.doneItems.push(done);
      events.push(
        this.ev("response.output_item.done", { output_index: item.outputIndex, item: done }),
      );
      if (item.toolIndex !== undefined) this.toolItems.delete(item.toolIndex);
    }
  }

  pushDelta(delta: ResponsesStreamDelta): string[] {
    const events: string[] = [];
    if (typeof delta.content === "string" && delta.content) {
      if (!this.open || this.open.kind !== "message") {
        this.closeOpen(events);
        const item: OpenItem = {
          kind: "message",
          id: `msg_${randomBytes(12).toString("hex")}`,
          outputIndex: this.nextOutputIndex++,
          text: "",
        };
        this.open = item;
        events.push(
          this.ev("response.output_item.added", {
            output_index: item.outputIndex,
            item: {
              type: "message",
              id: item.id,
              status: "in_progress",
              role: "assistant",
              content: [],
            },
          }),
          this.ev("response.content_part.added", {
            item_id: item.id,
            output_index: item.outputIndex,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          }),
        );
      }
      this.open.text += delta.content;
      events.push(
        this.ev("response.output_text.delta", {
          item_id: this.open.id,
          output_index: this.open.outputIndex,
          content_index: 0,
          delta: delta.content,
        }),
      );
    }
    for (const tc of delta.tool_calls ?? []) {
      const toolIndex = typeof tc.index === "number" ? tc.index : 0;
      let item = this.toolItems.get(toolIndex);
      if (!item) {
        this.closeOpen(events);
        item = {
          kind: "function_call",
          id: `fc_${randomBytes(12).toString("hex")}`,
          outputIndex: this.nextOutputIndex++,
          text: "",
          callId: tc.id || `call_${randomBytes(8).toString("hex")}`,
          name: tc.function?.name ?? "",
          args: "",
          toolIndex,
        };
        this.toolItems.set(toolIndex, item);
        this.open = item;
        events.push(
          this.ev("response.output_item.added", {
            output_index: item.outputIndex,
            item: {
              type: "function_call",
              id: item.id,
              call_id: item.callId,
              name: item.name,
              arguments: "",
              status: "in_progress",
            },
          }),
        );
      } else if (this.open !== item) {
        this.closeOpen(events);
        this.open = item;
      }
      if (tc.id && item.callId !== tc.id && !(item.args ?? "")) item.callId = tc.id;
      if (tc.function?.name && !item.name) item.name = tc.function.name;
      const frag = tc.function?.arguments;
      if (typeof frag === "string" && frag) {
        item.args = (item.args ?? "") + frag;
        events.push(
          this.ev("response.function_call_arguments.delta", {
            item_id: item.id,
            output_index: item.outputIndex,
            delta: frag,
          }),
        );
      }
    }
    return events;
  }

  finish(usage: { input_tokens: number; output_tokens: number }): string[] {
    const events: string[] = [];
    this.closeOpen(events);
    // Any parallel tool items still tracked but not open (interleaved).
    for (const item of [...this.toolItems.values()]) {
      this.open = item;
      this.closeOpen(events);
    }
    const output = [...this.doneItems].sort(() => 0);
    events.push(
      this.ev("response.completed", {
        response: {
          id: this.respId,
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          model: this.model,
          status: "completed",
          output,
          usage: {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            total_tokens: usage.input_tokens + usage.output_tokens,
          },
        },
      }),
    );
    return events;
  }
}

/** SSE event lines for a streaming Responses API reply (text only). */
export function responsesStreamEvents(
  respId: string,
  model: string,
  deltas: string[],
): string[] {
  const t = new ResponsesStreamTranslator(respId, model);
  const events = [t.createdEvent()];
  for (const d of deltas) events.push(...t.pushDelta({ content: d }));
  events.push(...t.finish({ input_tokens: 0, output_tokens: 0 }));
  return events;
}
