import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, isChromiumUnsafePort } from "../src/config.js";
import { defaultDataDir, findRepoRoot, resolveDashboardDir } from "../src/paths.js";

/**
 * F-02/F-04 regression tests: dashboard + data-dir resolution must not
 * depend on process.cwd(). A fresh clone started via
 * `npm --workspace @llmswitch/core run dev` runs with cwd=packages/core;
 * the old cwd-derived paths 404'd the dashboard and split the SQLite DB
 * in two (one per cwd).
 */
describe("checkout path resolution (F-02/F-04)", () => {
  let fakeRoot: string;

  beforeEach(() => {
    // Fake checkout: <tmp>/llmswitch-fake/{package.json,packages/core/package.json}
    fakeRoot = join(tmpdir(), `llmswitch-paths-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(join(fakeRoot, "packages", "core", "src"), { recursive: true });
    writeFileSync(join(fakeRoot, "package.json"), JSON.stringify({ name: "llmswitch" }));
    writeFileSync(join(fakeRoot, "packages", "core", "package.json"), JSON.stringify({ name: "@llmswitch/core" }));
  });
  afterEach(() => rmSync(fakeRoot, { recursive: true, force: true }));

  it("findRepoRoot walks up from a module deep inside the checkout", () => {
    const from = `file://${join(fakeRoot, "packages", "core", "src", "server.ts")}`;
    expect(findRepoRoot(from)).toBe(fakeRoot);
  });

  it("findRepoRoot returns null outside a checkout", () => {
    expect(findRepoRoot(`file://${join(tmpdir(), "not-a-checkout", "x.ts")}`)).toBeNull();
  });

  it("defaultDataDir is <repo-root>/data inside a checkout", () => {
    const from = `file://${join(fakeRoot, "packages", "core", "src", "config.ts")}`;
    expect(defaultDataDir(from)).toBe(join(fakeRoot, "data"));
  });

  it("defaultDataDir falls back to ~/.llmswitch/data outside a checkout", () => {
    // A global npm install has no repo root: the old cwd-relative "./data"
    // died with EPERM whenever the shell's cwd was not writable
    // (Git Bash `/` = C:\Program Files\Git). The fallback must be
    // home-based and absolute, never cwd-relative.
    const dir = defaultDataDir(`file://${join(tmpdir(), "not-a-checkout", "x.ts")}`);
    expect(dir).toBe(join(homedir(), ".llmswitch", "data"));
    expect(isAbsolute(dir)).toBe(true);
  });

  it("resolveDashboardDir finds the built dashboard in the checkout", () => {
    mkdirSync(join(fakeRoot, "packages", "dashboard", "dist"), { recursive: true });
    writeFileSync(join(fakeRoot, "packages", "dashboard", "dist", "index.html"), "<html></html>");
    const from = `file://${join(fakeRoot, "packages", "core", "src", "server.ts")}`;
    expect(resolveDashboardDir(from)).toBe(join(fakeRoot, "packages", "dashboard", "dist"));
  });

  it("resolveDashboardDir returns null when the dashboard was never built", () => {
    const from = `file://${join(fakeRoot, "packages", "core", "src", "server.ts")}`;
    expect(resolveDashboardDir(from)).toBeNull();
  });
});

describe("loadConfig dataDir (F-04)", () => {
  const OLD = process.env.DATA_DIR;

  afterEach(() => {
    if (OLD === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = OLD;
  });

  it("defaults to the checkout-root data dir, not a cwd-relative ./data", () => {
    delete process.env.DATA_DIR;
    // This test file lives in the real checkout, so the default must be the
    // absolute repo-root data dir — never the cwd-relative "./data" that
    // created one DB per start directory.
    const config = loadConfig();
    expect(config.dataDir).not.toBe("./data");
    expect(config.dataDir.endsWith(join("llmswitch", "data"))).toBe(true);
  });

  it("an explicit DATA_DIR is used exactly as given", () => {
    process.env.DATA_DIR = "/app/data";
    expect(loadConfig().dataDir).toBe("/app/data");
    process.env.DATA_DIR = "./custom-data";
    expect(loadConfig().dataDir).toBe("./custom-data");
  });
});

describe("loadConfig port (default 8080)", () => {
  const OLD = process.env.PORT;

  afterEach(() => {
    if (OLD === undefined) delete process.env.PORT;
    else process.env.PORT = OLD;
  });

  it("defaults to 8080 — port 6000 is on Chromium's unsafe-ports list, so a fresh user opening the dashboard in desktop Chrome got a blank page (ERR_UNSAFE_PORT)", () => {
    delete process.env.PORT;
    expect(loadConfig().port).toBe(8080);
  });

  it("an explicit PORT still wins over the default", () => {
    process.env.PORT = "6000";
    expect(loadConfig().port).toBe(6000);
    process.env.PORT = "9090";
    expect(loadConfig().port).toBe(9090);
  });
});

describe("isChromiumUnsafePort", () => {
  it("flags 6000 and other restricted ports, passes 8080", () => {
    expect(isChromiumUnsafePort(6000)).toBe(true);
    expect(isChromiumUnsafePort(6667)).toBe(true);
    expect(isChromiumUnsafePort(22)).toBe(true);
    expect(isChromiumUnsafePort(8080)).toBe(false);
    expect(isChromiumUnsafePort(80)).toBe(false);
    expect(isChromiumUnsafePort(443)).toBe(false);
  });
});
