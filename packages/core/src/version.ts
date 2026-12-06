import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Gateway version, read from packages/core/package.json at runtime so the
 * startup log, MCP serverInfo and any other version string never go stale
 * again (the log line used to hardcode v0.1.0 and still said so after the
 * v0.1.1 publish). Works both from src (tsx/vitest) and from the compiled
 * dist output: package.json sits one level above src/ and dist/.
 * Falls back to "0.0.0" when the file cannot be read (e.g. a bundled
 * binary shipped without package.json next to it).
 */
export function getCoreVersion(fromUrl: string | URL = import.meta.url): string {
  try {
    const url = typeof fromUrl === "string" ? new URL(fromUrl) : fromUrl;
    const dir = dirname(fileURLToPath(url));
    const pkg = JSON.parse(readFileSync(join(dir, "..", "package.json"), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
  } catch {
    /* unreadable package.json — fall through to the fallback below */
  }
  return "0.0.0";
}
