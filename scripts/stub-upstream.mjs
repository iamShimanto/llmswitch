// Stub OpenAI-compatible upstream for the LLMSwitch gateway tools test.
// Serves canned responses (no real model, no key) so the gateway's
// Anthropic->OpenAI translation + streaming tool_use conversion can be
// verified end to end locally.
//  - POST /v1/chat/completions (non-streaming): one tool_call (Write)
//  - POST /v1/chat/completions (stream: true): SSE deltas with tool_calls
//    (id + name first, then arguments in two chunks) + finish_reason
//    "tool_calls"
//  - GET  /v1/models: lists the stub model
// Usage: node stub-upstream.mjs [port]   (default 6120)
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 6120);
const MODEL = "stub-gpt";

function toolCallResponse() {
  return {
    id: "chatcmpl-stub-1",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_stub_1",
              type: "function",
              function: { name: "Write", arguments: '{"path":"/tmp/claude-smoke-gw.txt","content":"SMOKE-OK"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  };
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "GET" && url.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model", owned_by: "stub" }] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      let parsed = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        /* keep {} */
      }
      // Echo the tools we received into the log (proves the gateway forwarded them).
      console.log(
        `[stub] tools received: ${JSON.stringify(parsed.tools ?? null)} tool_choice: ${JSON.stringify(parsed.tool_choice ?? null)}`,
      );
      // Second+ call (the model already got a tool result back) -> plain text,
      // so Claude Code finishes instead of looping on tool calls forever.
      const sawToolResult = Array.isArray(parsed.messages) && parsed.messages.some((m) => m?.role === "tool");
      if (sawToolResult) {
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
          res.write(`data: ${JSON.stringify({ id: "chatcmpl-stub-2", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "DONE" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "chatcmpl-stub-2", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "chatcmpl-stub-2", object: "chat.completion", created: 1, model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "DONE" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 2, total_tokens: 22 } }));
        return;
      }
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const chunks = [
          { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
          { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_stub_1", type: "function", function: { name: "Write", arguments: "" } }] }, finish_reason: null }] },
          { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }, finish_reason: null }] },
          { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/tmp/claude-smoke-gw.txt","content":"SMOKE-OK"}' } }] }, finish_reason: null }] },
          { id: "chatcmpl-stub-1", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ];
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(toolCallResponse()));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`[stub] listening on http://127.0.0.1:${port}`);
});
