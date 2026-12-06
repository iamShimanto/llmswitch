import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getCoreVersion } from "../src/version.js";

const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");

/**
 * The startup log used to hardcode v0.1.0 and still said so after the
 * v0.1.1 publish. The version must always come from package.json.
 */
describe("getCoreVersion", () => {
  it("matches packages/core/package.json", () => {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    expect(getCoreVersion()).toBe(pkg.version);
    expect(getCoreVersion()).not.toBe("0.1.0");
  });

  it("reads the version relative to the calling module", () => {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    expect(getCoreVersion(import.meta.url)).toBe(pkg.version);
  });

  it("falls back to 0.0.0 when package.json cannot be read", () => {
    expect(getCoreVersion("file:///definitely/not/a/real/module.ts")).toBe("0.0.0");
  });
});
