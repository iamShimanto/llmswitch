/**
 * Upstream timeout semantics.
 *
 * Streaming requests use an IDLE timeout: the timer resets on response
 * headers and on every upstream chunk/byte read, so a long generation
 * that keeps producing data is never aborted for its total duration
 * (v0.1.8 and earlier aborted Nemotron streams at exactly 120s total —
 * "This operation was aborted" in Claude Code). Only a stream silent
 * for the whole idle window aborts.
 *
 * Non-streaming requests keep a TOTAL timeout: callers simply never
 * call `touch()`, so the original deadline stands and covers the
 * response-body read too.
 */

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000;
export const MIN_STREAM_IDLE_TIMEOUT_MS = 30_000;
export const MAX_STREAM_IDLE_TIMEOUT_MS = 1_800_000;

/** Dashboard value wins over env; default 300s; clamped to 30s–1800s. */
export function resolveStreamIdleTimeoutMs(
  dashboardValue: string | undefined | null,
  envValue: string | undefined | null,
): number {
  for (const raw of [dashboardValue, envValue]) {
    const n = Number(raw);
    if (raw != null && String(raw).trim() !== "" && Number.isFinite(n) && n > 0) {
      return Math.min(
        MAX_STREAM_IDLE_TIMEOUT_MS,
        Math.max(MIN_STREAM_IDLE_TIMEOUT_MS, Math.floor(n)),
      );
    }
  }
  return DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

export interface IdleAbort {
  signal: AbortSignal;
  /** Reset the idle deadline (headers received / chunk read). */
  touch: () => void;
  /** Stop the timer for good (response fully consumed or failed). */
  clear: () => void;
  /** True when the abort was caused by this timer, not the network. */
  readonly timedOut: boolean;
  /** Honest error text for a timeout abort. */
  timeoutMessage: (streaming: boolean) => string;
}

export function createIdleAbort(timeoutMs: number): IdleAbort {
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cleared = false;

  const arm = () => {
    if (cleared || timedOut) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    // Never keep the process alive just for an upstream deadline.
    timer.unref?.();
  };
  arm();

  return {
    signal: ctrl.signal,
    touch: arm,
    clear: () => {
      cleared = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    get timedOut() {
      return timedOut;
    },
    timeoutMessage: (streaming: boolean) => {
      const secs = timeoutMs / 1000;
      const label = Number.isInteger(secs) ? String(secs) : secs.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
      return streaming
        ? `upstream stream idle timeout after ${label}s (no data received)`
        : `upstream request timeout after ${label}s`;
    },
  };
}
