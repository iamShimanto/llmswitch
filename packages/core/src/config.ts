import { z } from "zod";
import { defaultDataDir } from "./paths.js";
import { STRATEGY_NAMES } from "./router/strategies.js";

/** Gateway configuration. Env vars win; everything has a sane default. */
const ConfigSchema = z.object({
  port: z.coerce.number().int().min(1).max(65535).default(6000),
  // Default data dir is resolved against the checkout root (see paths.ts):
  // starting from packages/core or the repo root must use the SAME
  // ./data/llmswitch.db instead of creating one DB per cwd (F-04).
  // Outside a checkout (global npm install) the default is
  // ~/.llmswitch/data, never a cwd-relative ./data (EPERM when the cwd
  // is not writable, e.g. Git Bash `/` = C:\Program Files\Git).
  // An explicit DATA_DIR (env or .env) is used exactly as given.
  dataDir: z.string().default(defaultDataDir(import.meta.url)),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  strategy: z.enum(STRATEGY_NAMES).default("priority"),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.safeParse({
    port: env.PORT,
    dataDir: env.DATA_DIR,
    logLevel: env.LOG_LEVEL,
    strategy: env.ROUTING_STRATEGY,
  });
  if (!parsed.success) {
    throw new Error(`Invalid config: ${parsed.error.message}`);
  }
  return parsed.data;
}
