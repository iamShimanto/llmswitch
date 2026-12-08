import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/db.js";

/**
 * v0.1.6 — logging must never crash the gateway. On 2026-12-08 the live
 * v0.1.5 probe crashed the gateway twice: its second SQLite connection
 * held a lock, a concurrent Store.logUsage hit SQLITE_BUSY ("database is
 * locked"), and the throw escaped from the chat handler's catch block,
 * killing the process. Two defences: PRAGMA busy_timeout (wait out a
 * transient lock) and logUsage never throwing (drop the row, log to
 * stderr, keep serving).
 */
describe("logUsage never crashes the gateway", () => {
  const entry = (model = "groq:openai/gpt-oss-120b") => ({
    keyId: "k1",
    provider: "groq",
    model,
    promptTokens: 10,
    completionTokens: 5,
    latencyMs: 123,
    status: "ok",
    costUsd: 0,
  });

  it("does not throw when the database is locked, and waits out the timeout first", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmswitch-lock-"));
    try {
      // Short timeout so the test stays fast; production default is 5000 ms.
      const store = new Store(dir, { busyTimeoutMs: 200 });
      const locker = new DatabaseSync(join(dir, "llmswitch.db"));
      try {
        locker.exec("BEGIN IMMEDIATE"); // holds a write lock for the whole test body
        const started = Date.now();
        expect(() => store.logUsage(entry())).not.toThrow();
        const waited = Date.now() - started;
        // The pragma is really set: the write waited ~busyTimeoutMs
        // instead of failing instantly (default busy_timeout is 0).
        expect(waited).toBeGreaterThanOrEqual(150);
        // The row was dropped, not half-written.
        expect(store.recentUsage(10)).toHaveLength(0);
      } finally {
        locker.exec("ROLLBACK");
        locker.close();
      }
      // Once the lock clears, logging works again on the same store.
      store.logUsage(entry());
      expect(store.recentUsage(10)).toHaveLength(1);
      expect(store.recentUsage(10)[0].promptTokens).toBe(10);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("two Store instances on the same DB (the v0.1.5 probe scenario) both log without throwing", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmswitch-two-conn-"));
    try {
      const s1 = new Store(dir);
      const s2 = new Store(dir);
      try {
        for (let i = 0; i < 5; i++) {
          expect(() => s1.logUsage(entry("model-a"))).not.toThrow();
          expect(() => s2.logUsage(entry("model-b"))).not.toThrow();
        }
        // Both writers' rows landed.
        expect(s1.recentUsage(20)).toHaveLength(10);
      } finally {
        s1.close();
        s2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not throw on a closed store", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmswitch-closed-"));
    try {
      const store = new Store(dir);
      store.close();
      expect(() => store.logUsage(entry())).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
