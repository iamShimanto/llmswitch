import type {
  ClassifierContext,
  SafeguardResult,
  SafeguardsRequest,
  ToolUseVerdict,
} from "./types.js";

const MAX_STRING = 500;
const MAX_LIST = 50;
const MAX_JSON_SUMMARY = 4000;

function cappedString(v: unknown): string | undefined {
  if (typeof v !== "string" || v.length === 0) return undefined;
  return v.slice(0, MAX_STRING);
}

function cappedStringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((x): x is string => typeof x === "string" && x.length > 0)
    .slice(0, MAX_LIST)
    .map((x) => x.slice(0, MAX_STRING));
  return out.length > 0 ? out : undefined;
}

/** Bounded JSON summary of an opaque client structure (rules, git…). */
function jsonSummary(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v);
    if (!s) return undefined;
    return s.slice(0, MAX_JSON_SUMMARY);
  } catch {
    return undefined;
  }
}

function sanitizeContext(raw: unknown): ClassifierContext {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const c = raw as Record<string, unknown>;
  const out: ClassifierContext = {};
  const permissionMode = cappedString(c.permission_mode);
  if (permissionMode) out.permission_mode = permissionMode;
  const platform = cappedString(c.platform);
  if (platform) out.platform = platform;
  const liveCwd = cappedString(c.live_cwd ?? c.cwd);
  if (liveCwd) out.live_cwd = liveCwd;
  const homeDir = cappedString(c.home_dir ?? c.home);
  if (homeDir) out.home_dir = homeDir;
  const trusted = cappedStringList(c.trusted_directories ?? c.trustedDirectories);
  if (trusted) out.trusted_directories = trusted;
  const rules = jsonSummary(c.rules ?? c.permission_rules);
  if (rules) out.rules = rules;
  const autoMode = jsonSummary(c.auto_mode ?? c.autoMode);
  if (autoMode) out.auto_mode = autoMode;
  const git = jsonSummary(c.git ?? c.git_state);
  if (git) out.git = git;
  return out;
}

/**
 * Parse the `safeguards` field of an Anthropic Messages request.
 * Returns null when the client did not ask for dangerous-tool-use
 * review (the request must then behave exactly as before). A present
 * but malformed entry still counts as a request — answering
 * `unsupported`/`unavailable` is honest, silently dropping it is what
 * broke Auto Mode behind this gateway.
 */
export function parseSafeguardsRequest(body: unknown): SafeguardsRequest | null {
  if (!body || typeof body !== "object") return null;
  const safeguards = (body as Record<string, unknown>).safeguards;
  if (!Array.isArray(safeguards)) return null;
  const entry = safeguards.find(
    (s): s is Record<string, unknown> =>
      !!s && typeof s === "object" && (s as Record<string, unknown>).type === "dangerous_tool_use",
  );
  if (!entry) return null;
  return { context: sanitizeContext(entry.classifier_context) };
}

export function unsupportedResults(): SafeguardResult[] {
  return [{ type: "dangerous_tool_use", status: { type: "unsupported" } }];
}

export function availableResults(toolUses: Record<string, ToolUseVerdict>): SafeguardResult[] {
  return [{ type: "dangerous_tool_use", status: { type: "available", tool_uses: toolUses } }];
}

const UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  "timeout",
  "input_too_long",
  "refused",
  "truncated",
  "error",
]);

function isVerdict(v: unknown): v is ToolUseVerdict {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  if (o.type === "evaluated") {
    if (o.outcome === "not_flagged") return true;
    return o.outcome === "flagged" && typeof o.explanation === "string";
  }
  return o.type === "unavailable" && typeof o.reason === "string" && UNAVAILABLE_REASONS.has(o.reason);
}

/**
 * Validate `safeguard_results` returned by an Anthropic-wire upstream
 * before preserving them. Anything malformed returns null so the
 * gateway classifier runs instead of forwarding garbage Claude Code
 * cannot read (which would deny every action with no verdict).
 */
export function validateSafeguardResults(value: unknown): SafeguardResult[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const entry = value.find(
    (s): s is Record<string, unknown> =>
      !!s && typeof s === "object" && (s as Record<string, unknown>).type === "dangerous_tool_use",
  );
  if (!entry) return null;
  const status = entry.status as Record<string, unknown> | undefined;
  if (!status || typeof status !== "object") return null;
  if (status.type === "unsupported") return unsupportedResults();
  if (status.type !== "available") return null;
  const toolUses = status.tool_uses;
  if (!toolUses || typeof toolUses !== "object" || Array.isArray(toolUses)) return null;
  const out: Record<string, ToolUseVerdict> = {};
  for (const [id, verdict] of Object.entries(toolUses as Record<string, unknown>)) {
    if (!isVerdict(verdict)) return null;
    out[id] = verdict;
  }
  return availableResults(out);
}
