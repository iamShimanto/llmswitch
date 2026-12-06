import { z } from "zod";
import { defaultDataDir } from "./paths.js";
import { STRATEGY_NAMES } from "./router/strategies.js";

/** Gateway configuration. Env vars win; everything has a sane default. */
const ConfigSchema = z.object({
  // Default 8080: port 6000 is on Chromium's unsafe-ports list, so a fresh
  // user opening the dashboard in desktop Chrome got a blank page
  // (ERR_UNSAFE_PORT). An explicit PORT env / --port flag still wins.
  port: z.coerce.number().int().min(1).max(65535).default(8080),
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

/**
 * Ports Chromium refuses outright (its unsafe-ports list): a gateway on
 * one of these still serves the API fine, but desktop Chrome shows a
 * blank page (ERR_UNSAFE_PORT) for the dashboard. Full list mirrors
 * Chromium's net/base/port_util.cc restricted ports.
 */
export const CHROMIUM_UNSAFE_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135,
  139, 143, 179, 389, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 556,
  563, 587, 601, 636, 993, 995, 2049, 3659, 4045, 6000, 6665, 6666, 6667,
  6668, 6669, 6697,
]);

export function isChromiumUnsafePort(port: number): boolean {
  return CHROMIUM_UNSAFE_PORTS.has(port);
}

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
