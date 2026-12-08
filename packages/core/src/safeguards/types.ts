/**
 * Claude Code Auto Mode server-side classifier review ("safeguards").
 *
 * Contract (Claude Code gateway docs): the client sends
 * `safeguards: [{type:"dangerous_tool_use", classifier_context:{...}}]`
 * in POST /v1/messages plus `dangerous-tool-use-2026-09-03` in the
 * `anthropic-beta` header. The gateway must answer with
 * `safeguard_results` — top-level on non-streaming responses, inside
 * `delta` of the final streaming `message_delta` — one verdict per
 * tool-use ID, IDs unchanged.
 *
 * Anthropic-wire upstreams evaluate it themselves (pass-through).
 * Every other upstream cannot, so the gateway runs its own classifier
 * model and returns real verdicts. Verdicts are never faked: any
 * failure to evaluate is reported as `unavailable`/`unsupported`.
 */

export type UnavailableReason =
  | "timeout"
  | "input_too_long"
  | "refused"
  | "truncated"
  | "error";

export type ToolUseVerdict =
  | { type: "evaluated"; outcome: "not_flagged" }
  | { type: "evaluated"; outcome: "flagged"; explanation: string }
  | { type: "unavailable"; reason: UnavailableReason };

export type SafeguardResult = {
  type: "dangerous_tool_use";
  status:
    | { type: "available"; tool_uses: Record<string, ToolUseVerdict> }
    | { type: "unsupported" };
};

/** Sanitized, size-capped subset of the client's classifier_context. */
export interface ClassifierContext {
  permission_mode?: string;
  platform?: string;
  live_cwd?: string;
  home_dir?: string;
  trusted_directories?: string[];
  /** JSON summary of the client's permission rules, capped. */
  rules?: string;
  /** JSON summary of the client's auto-mode settings, capped. */
  auto_mode?: string;
  /** JSON summary of git state (branch/remotes/status), capped. */
  git?: string;
}

export interface SafeguardsRequest {
  context: ClassifierContext;
}

/** The client's safeguards field + anthropic-beta header, forwarded
 *  unchanged ONLY to Anthropic-wire upstreams that evaluate it. */
export interface SafeguardsForward {
  field: unknown;
  beta?: string;
}

/** One pending tool call awaiting a verdict. */
export interface PendingToolCall {
  id: string;
  name: string;
  input: unknown;
  /** Streamed arguments were cut/invalid — never sent to the classifier. */
  truncated?: boolean;
}
