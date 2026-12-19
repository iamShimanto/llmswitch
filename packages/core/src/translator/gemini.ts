import { randomBytes } from "node:crypto";
import {
  contentText,
  parseDataUrl,
  type ChatCompletionRequest,
  type ChatCompletionResponse,
  type ChatMessage,
  type ImageContentPart,
  type ToolCall,
} from "../providers/types.js";

/** Google Gemini (Generative Language API) translator. */

type GeminiPart =
  | { text: string }
  | { inline_data: { mime_type: string; data: string } }
  | { file_data: { file_uri: string } }
  | {
      functionCall: { name: string; args: Record<string, unknown> };
      thoughtSignature?: string;
    }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

/** JSON-object parse for tool arguments/results (null when not an object). */
function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** OpenAI image part → Gemini native shape: data URLs inline as base64;
 *  remote URLs ride as file_data URIs (the native API serves Files-API
 *  URIs; arbitrary https URLs are the upstream's call). */
function imagePartToGemini(part: ImageContentPart): GeminiPart {
  const url = part.image_url?.url ?? "";
  const data = parseDataUrl(url);
  if (data) return { inline_data: { mime_type: data.mediaType, data: data.data } };
  return { file_data: { file_uri: url } };
}

/** Message content → Gemini parts. Empty text parts are dropped when the
 *  turn carries anything else (the API rejects empty parts); a turn with
 *  nothing at all keeps the legacy single empty text part. */
function contentPartsToGemini(content: ChatMessage["content"]): GeminiPart[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: GeminiPart[] = [];
  for (const p of content) {
    if (p?.type === "text") {
      if (p.text) parts.push({ text: p.text });
    } else if (p?.type === "image_url") {
      parts.push(imagePartToGemini(p));
    }
  }
  return parts;
}

const GEMINI_SCHEMA_KEYS = new Set([
  "description", "format", "nullable", "enum", "properties", "required",
  "items", "minimum", "maximum", "minLength", "maxLength", "pattern",
  "minItems", "maxItems", "propertyOrdering", "anyOf",
]);

/** JSON Schema → Gemini Schema subset: uppercase type enums, strip
 *  unsupported keywords ($schema, additionalProperties, $ref, …). */
export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "OBJECT", properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let type = src.type;
  if (Array.isArray(type)) {
    if (type.includes("null")) out.nullable = true;
    type = type.find((t) => t !== "null");
  }
  out.type = typeof type === "string" ? type.toUpperCase() : "OBJECT";
  for (const [key, value] of Object.entries(src)) {
    if (key === "type" || !GEMINI_SCHEMA_KEYS.has(key)) continue;
    if (key === "properties" && value && typeof value === "object") {
      const props: Record<string, unknown> = {};
      for (const [name, prop] of Object.entries(value as Record<string, unknown>)) {
        props[name] = sanitizeGeminiSchema(prop);
      }
      out.properties = props;
    } else if (key === "items") {
      out.items = sanitizeGeminiSchema(value);
    } else if (key === "anyOf" && Array.isArray(value)) {
      out.anyOf = value.map((v) => sanitizeGeminiSchema(v));
    } else {
      out[key] = value;
    }
  }
  if (out.type === "OBJECT" && !out.properties) out.properties = {};
  return out;
}

/** OpenAI tools/tool_choice → Gemini tools + toolConfig. */
export function geminiToolsConfig(body: ChatCompletionRequest): Record<string, unknown> {
  if (!body.tools?.length) return {};
  const declarations = body.tools
    .filter((t) => t?.function?.name)
    .map((t) => ({
      name: t.function.name,
      ...(t.function.description ? { description: t.function.description } : {}),
      parameters: sanitizeGeminiSchema(t.function.parameters),
    }));
  if (!declarations.length) return {};
  const choice = body.tool_choice;
  let mode = "AUTO";
  let allowedFunctionNames: string[] | undefined;
  if (choice === "none") mode = "NONE";
  else if (choice === "required") mode = "ANY";
  else if (choice && typeof choice === "object") {
    const name = (choice as { function?: { name?: unknown } }).function?.name;
    if (typeof name === "string" && name) {
      mode = "ANY";
      allowedFunctionNames = [name];
    }
  }
  return {
    tools: [{ functionDeclarations: declarations }],
    toolConfig: {
      functionCallingConfig: {
        mode,
        ...(allowedFunctionNames ? { allowedFunctionNames } : {}),
      },
    },
  };
}

export function toGeminiRequest(body: ChatCompletionRequest): Record<string, unknown> {
  const systemParts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];

  // tool_call_id → function name, so tool results can be named on the wire.
  const callNames = new Map<string, string>();
  for (const m of body.messages) {
    for (const tc of m.tool_calls ?? []) {
      if (tc.id && tc.function?.name) callNames.set(tc.id, tc.function.name);
    }
  }

  for (const m of body.messages) {
    if (m.role === "system") {
      const text = contentText(m.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (m.role === "tool") {
      // Tool results ride as functionResponse parts on a user turn —
      // dropping them (the old behaviour) silently broke tool history.
      const text = contentText(m.content);
      const response = parseJsonObject(text) ?? { result: text };
      const name = m.name ?? (m.tool_call_id ? callNames.get(m.tool_call_id) : undefined) ?? "tool";
      contents.push({ role: "user", parts: [{ functionResponse: { name, response } }] });
      continue;
    }
    const parts = contentPartsToGemini(m.content);
    if (m.role === "assistant") {
      for (const tc of m.tool_calls ?? []) {
        const name = tc.function?.name;
        if (!name) continue;
        parts.push({
          functionCall: { name, args: parseJsonObject(tc.function?.arguments) ?? {} },
          // Gemini 3 requires the thoughtSignature from the original
          // functionCall part to be echoed back on the next turn.
          ...(tc.thought_signature ? { thoughtSignature: tc.thought_signature } : {}),
        });
      }
    }
    if (parts.length === 0) parts.push({ text: "" });
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts,
    });
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join("\n") }] } }
      : {}),
    contents,
    ...geminiToolsConfig(body),
    generationConfig: {
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.max_tokens !== undefined ? { maxOutputTokens: body.max_tokens } : {}),
    },
  };
}

export function geminiUrl(baseUrl: string, model: string, stream: boolean, apiKey: string): string {
  const action = stream ? "streamGenerateContent?alt=sse" : "generateContent";
  return `${baseUrl}/v1beta/models/${model}:${action}?key=${encodeURIComponent(apiKey)}`;
}

/** Gemini parts → OpenAI tool_calls (functionCall parts, with ids +
 *  thoughtSignature preserved for the next turn). */
export function geminiPartsToToolCalls(parts: unknown): ToolCall[] {
  if (!Array.isArray(parts)) return [];
  const calls: ToolCall[] = [];
  for (const p of parts as Array<Record<string, any>>) {
    const fc = p?.functionCall;
    if (!fc || typeof fc.name !== "string" || !fc.name) continue;
    calls.push({
      id: `call_${randomBytes(8).toString("hex")}`,
      type: "function",
      function: {
        name: fc.name,
        arguments: JSON.stringify(fc.args ?? {}),
      },
      ...(typeof p.thoughtSignature === "string" && p.thoughtSignature
        ? { thought_signature: p.thoughtSignature }
        : {}),
    });
  }
  return calls;
}

export function fromGeminiResponse(json: any, model: string): ChatCompletionResponse {
  const candidate = json.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts
    .filter((p: any) => !p.thought)
    .map((p: any) => p.text ?? "")
    .join("");
  const toolCalls = geminiPartsToToolCalls(parts);
  const usage = json.usageMetadata ?? {};
  return {
    id: `chatcmpl-${Date.now()}`,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls.length
          ? "tool_calls"
          : candidate?.finishReason === "MAX_TOKENS"
            ? "length"
            : "stop",
      },
    ],
    usage: {
      prompt_tokens: usage.promptTokenCount ?? 0,
      completion_tokens: usage.candidatesTokenCount ?? 0,
      total_tokens: usage.totalTokenCount ?? 0,
    },
  };
}

/** Convert one Gemini SSE data payload to an OpenAI chunk (or null to skip). */
export function geminiStreamEvent(data: any, model: string): Record<string, unknown> | null {
  const candidate = data.candidates?.[0];
  if (!candidate) return null;
  const parts = candidate.content?.parts ?? [];
  const text = parts
    .filter((p: any) => !p.thought)
    .map((p: any) => p.text ?? "")
    .join("");
  const toolCalls = geminiPartsToToolCalls(parts);
  const done = candidate.finishReason !== undefined;
  const delta: Record<string, unknown> = {};
  if (text) delta.content = text;
  if (toolCalls.length) {
    delta.tool_calls = toolCalls.map((tc, index) => ({
      index,
      id: tc.id,
      type: "function",
      function: { name: tc.function.name, arguments: tc.function.arguments },
      ...(tc.thought_signature ? { thought_signature: tc.thought_signature } : {}),
    }));
  }
  const chunk: Record<string, unknown> = {
    id: `chatcmpl-${Date.now()}`,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: done
          ? toolCalls.length
            ? "tool_calls"
            : candidate.finishReason === "MAX_TOKENS"
              ? "length"
              : "stop"
          : null,
      },
    ],
  };
  // Gemini reports usage in usageMetadata on the final chunk — forward it
  // so stream logging can use real tokens instead of local estimates.
  const u = data.usageMetadata;
  if (u && typeof u === "object") {
    chunk.usage = {
      prompt_tokens: u.promptTokenCount ?? 0,
      completion_tokens: u.candidatesTokenCount ?? 0,
      total_tokens: u.totalTokenCount ?? 0,
    };
  }
  return chunk;
}
