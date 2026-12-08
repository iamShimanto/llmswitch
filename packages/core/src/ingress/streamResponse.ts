import type { NextFunction, Request, Response } from "express";

/**
 * Terminal response handling for streaming routes.
 *
 * Once SSE headers have been sent, a route catch must NEVER call
 * res.status().json(): Express throws ERR_HTTP_HEADERS_SENT, and inside an
 * async handler that becomes an unhandled rejection which kills the whole
 * gateway process (v0.1.7 production crash — every client saw ECONNRESET).
 * These helpers make the terminal write safe in every state: headers not
 * sent yet (normal JSON error), headers sent (protocol error frame, then
 * end), or client already gone (write/end quietly no-op).
 */

export type StreamErrorFormat = "anthropic" | "openai" | "responses";

function responseGone(res: Response): boolean {
  return res.writableEnded || res.destroyed || res.closed;
}

/** Write one SSE chunk; false only when the client/response is gone. */
export function safeStreamWrite(res: Response, chunk: string): boolean {
  if (responseGone(res)) return false;
  try {
    res.write(chunk);
    return true;
  } catch {
    return false;
  }
}

/** End the response if it is still open; never throws. */
export function safeStreamEnd(res: Response): void {
  if (responseGone(res)) return;
  try {
    res.end();
  } catch {
    /* client already gone */
  }
}

/** Start an SSE response, swallowing late socket errors from disconnects. */
export function beginSseResponse(
  res: Response,
  extraHeaders: Record<string, string> = {},
): void {
  // A client disconnect mid-stream can surface as an async 'error' event on
  // the response; without a listener Node treats it as uncaught.
  res.once("error", () => {});
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    ...extraHeaders,
  });
}

function streamErrorFrame(
  format: StreamErrorFormat,
  message: string,
  errorType: string,
): string {
  if (format === "anthropic") {
    return `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: { type: errorType, message },
    })}\n\n`;
  }
  if (format === "responses") {
    return (
      `event: error\ndata: ${JSON.stringify({
        type: "error",
        error: { type: errorType, message },
      })}\n\n` + "data: [DONE]\n\n"
    );
  }
  return (
    `data: ${JSON.stringify({ error: { message, type: errorType } })}\n\n` +
    "data: [DONE]\n\n"
  );
}

/**
 * Send a route's terminal error exactly once, in whatever shape the
 * response state allows. When headers were already sent (mid-stream
 * failure), the status line can no longer change, so the client gets a
 * protocol-shaped SSE error frame and a clean end instead of a reset.
 */
export function sendTerminalRouteError(
  res: Response,
  args: {
    status: number;
    body: unknown;
    streamFormat: StreamErrorFormat;
    message: string;
    errorType: string;
  },
): void {
  if (res.headersSent || responseGone(res)) {
    safeStreamWrite(res, streamErrorFrame(args.streamFormat, args.message, args.errorType));
    safeStreamEnd(res);
    return;
  }
  try {
    res.status(args.status).json(args.body);
  } catch {
    safeStreamEnd(res);
  }
}

/**
 * Last-resort Express error middleware: any error that reaches it after
 * headers were sent ends the response instead of re-throwing into
 * Express's default handler (which would attempt its own response).
 */
export function terminalErrorMiddleware(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const message = err instanceof Error ? err.message : String(err);
  sendTerminalRouteError(res, {
    status: 500,
    body: { error: { message, type: "internal_error" } },
    streamFormat: "openai",
    message,
    errorType: "internal_error",
  });
}

/**
 * Periodic SSE heartbeat while waiting on a silent upstream (long
 * reasoning with no chunks). Keeps Cloudflare/client connections from
 * dropping the idle proxied response. Anthropic clients get the
 * protocol `ping` event; OpenAI-wire clients get an SSE comment, which
 * every SSE parser ignores. Returns an idempotent stop function; the
 * timer also stops itself on client close or write failure.
 */
export function startSseHeartbeat(
  res: Response,
  format: StreamErrorFormat,
  intervalMs = 15_000,
): () => void {
  const frame =
    format === "anthropic" ? `event: ping\ndata: {"type":"ping"}\n\n` : ": ping\n\n";
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (!safeStreamWrite(res, frame)) stop();
  }, intervalMs);
  timer.unref?.();
  res.once("close", stop);
  return stop;
}
