import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locate the LLMSwitch checkout root by walking up from a module inside it.
 * A checkout root holds packages/core/package.json next to the root
 * package.json. Returns null outside a checkout (e.g. a global npm install
 * or a bundled binary), where callers must fall back to home-based paths.
 *
 * This exists because `npm --workspace` runs scripts with cwd set to the
 * workspace package (packages/core), not the repo root — any path derived
 * from process.cwd() silently points at the wrong place (F-02, F-04).
 */
export function findRepoRoot(fromUrl: string | URL): string | null {
  const url = typeof fromUrl === "string" ? new URL(fromUrl) : fromUrl;
  let dir = dirname(fileURLToPath(url));
  for (let i = 0; i < 10; i++) {
    if (
      existsSync(join(dir, "packages", "core", "package.json")) &&
      existsSync(join(dir, "package.json"))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Dashboard build dir: the checkout's packages/dashboard/dist first,
 * the cwd-based layout (repo root as cwd) as fallback. Returns null when
 * the dashboard was never built (pure-API mode).
 */
export function resolveDashboardDir(fromUrl: string | URL): string | null {
  const candidates: string[] = [];
  const root = findRepoRoot(fromUrl);
  if (root) candidates.push(join(root, "packages", "dashboard", "dist"));
  candidates.push(join(process.cwd(), "packages", "dashboard", "dist"));
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  return null;
}

/**
 * Default data dir: <repo-root>/data inside a checkout, so the gateway
 * always uses one SQLite DB no matter which directory it was started
 * from (F-04). Outside a checkout (global npm install, bundled binary)
 * there is no repo root, so a cwd-relative "./data" would point at
 * wherever the user happened to start the gateway from — e.g.
 * `C:\Program Files\Git\data` when run from Git Bash `/`, which is not
 * writable and dies with EPERM. Use the per-user home dir instead:
 * ~/.llmswitch/data on every OS. An explicit DATA_DIR always wins over
 * this default (see config.ts).
 */
export function defaultDataDir(fromUrl: string | URL): string {
  const root = findRepoRoot(fromUrl);
  if (root) return join(root, "data");
  return join(homedir(), ".llmswitch", "data");
}
