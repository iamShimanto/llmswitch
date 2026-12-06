import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { isChromiumUnsafePort, loadConfig } from "./config.js";
import { findRepoRoot } from "./paths.js";
import { getCoreVersion } from "./version.js";
import { detectLocalProviders } from "./providers/local.js";
import { registry } from "./providers/registry.js";
import { createServer, listenWithFallback } from "./server.js";
import { attachWs } from "./ws/index.js";
import { Store } from "./store/db.js";

// .env support for source runs (F-03): docker-compose reads .env itself,
// but a plain `npm run dev` never did — provider keys in .env were silently
// ignored. Load .env from the cwd first, then from the checkout root, so a
// repo-root .env works no matter which directory the gateway is started
// from. dotenv never overrides variables already set in the real
// environment (or by an earlier file), so explicit env always wins.
dotenv.config();
{
  const repoRoot = findRepoRoot(import.meta.url);
  if (repoRoot && resolve(repoRoot) !== resolve(process.cwd())) {
    const rootEnv = join(repoRoot, ".env");
    if (existsSync(rootEnv)) dotenv.config({ path: rootEnv });
  }
}

// Re-exports for the CLI and embedders
export { loadConfig } from "./config.js";
export { registry } from "./providers/registry.js";
export { createRouter } from "./router/index.js";
export { detectLocalProviders } from "./providers/local.js";
export { compressText, isCompressionMode } from "./compression/index.js";
export { Store } from "./store/db.js";
export { startMcp } from "./mcp/server.js";

function log(level: string, ...args: unknown[]): void {
  console.log(`[${new Date().toISOString()}] [${level}]`, ...args);
}

/** First-run: ensure at least one API key exists and show it once. */
function ensureFirstRunKey(store: Store): void {
  const keys = store.listApiKeys();
  if (keys.length > 0) return;
  const { key } = store.createApiKey("default");
  console.log("");
  console.log("  🔑 First run — your gateway API key (shown once):");
  console.log("");
  console.log(`     ${key}`);
  console.log("");
  console.log("  Use it as:  Authorization: Bearer <key>");
  console.log("  Manage keys any time in the dashboard.");
  console.log("");
}

export async function start(): Promise<void> {
  const config = loadConfig();

  // best-effort: pick up local Ollama / LM Studio servers
  try {
    for (const def of await detectLocalProviders()) {
      registry.register(def);
    }
  } catch {
    /* local detection never blocks boot */
  }

  const store = new Store(config.dataDir);
  const bootEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(store.listSettings("provider_key:"))) {
    bootEnv[k.slice("provider_key:".length)] = v;
  }
  const providers = registry.connected(bootEnv);
  ensureFirstRunKey(store);

  const { app, router, store: serverStore } = createServer(config, providers, store, registry);
  const { port, host, server } = await listenWithFallback(app, config.port);

  // realtime websocket: GET /v1/ws (same gateway-key auth as /v1/*)
  attachWs(server, { router, store: serverStore });

  log("info", `LLMSwitch v${getCoreVersion()} listening on http://${host}:${port}`);
  log("info", `API: http://${host}:${port}/v1   Dashboard: http://${host}:${port}/`);
  if (isChromiumUnsafePort(port)) {
    // Chromium refuses unsafe-list ports outright — the dashboard page
    // stays blank with ERR_UNSAFE_PORT even though the gateway is up.
    log("warn", `Port ${port} is on Chromium's unsafe-ports list: desktop Chrome shows a blank page (ERR_UNSAFE_PORT). Start Chrome with --explicitly-allowed-ports=${port}, or run with PORT=8080.`);
  }
  if (providers.length === 0) {
    log("warn", "No providers connected — set e.g. GROQ_API_KEY and restart.");
  } else {
    log("info", `Connected providers: ${providers.map((p) => p.id).join(", ")}`);
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("info", "shutting down…");
    server.close(() => {
      store.close();
      process.exit(0);
    });
    // force-exit if connections hang
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 5000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Run when executed directly (not when imported by tests/CLI wrapper).
// Works both as compiled dist/index.js and via tsx src/index.ts.
const isMain = /[\\/]index\.(js|ts)$/.test(process.argv[1] ?? "");
if (isMain) {
  start().catch((err) => {
    console.error("fatal:", err);
    process.exit(1);
  });
}
