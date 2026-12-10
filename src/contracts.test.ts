import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCKING_REASON_CODES } from "./core/blocking-reasons.js";
import { run } from "./cli.js";
import {
  V1_BLOCKING_REASON_CODES,
  V1_CONTRACT_VERSION,
  V1_MCP_RESOURCES,
  V1_MCP_TOOLS,
  V1_PUBLIC_EXPORTS,
  V1_SCHEMA_VERSIONS,
  verifyV1McpSurface,
} from "./contracts.js";
import { MCP_RESOURCES, MCP_TOOLS } from "./mcp/server.js";
import { TELEMETRY_COMMANDS } from "./observability/telemetry.js";
import { REGISTERED_COMMANDS, REMOVED_V0_ALIASES } from "./workflow.js";

describe("frozen v1.x public contracts, exports, and removed CLI aliases", () => {
  it("freezes package.json public exports for cli, plugin-sdk, orchestration, mcp, and contracts", () => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8")) as {
      exports?: Record<string, string | { types: string; default: string }>;
    };
    expect(pkg.exports).toBeDefined();
    expect(Object.keys(pkg.exports!).sort()).toEqual([...V1_PUBLIC_EXPORTS].sort());

    for (const subpath of V1_PUBLIC_EXPORTS) {
      const target = pkg.exports![subpath];
      if (typeof target === "string") {
        expect(existsSync(resolve(target)), `Missing built export ${target}`).toBe(true);
      } else {
        expect(existsSync(resolve(target.default)), `Missing built export ${target.default}`).toBe(
          true,
        );
        expect(existsSync(resolve(target.types)), `Missing built types ${target.types}`).toBe(true);
      }
    }
  });

  it("freezes all 23 BlockingError reason codes, .aiw/* schemas, and MCP tool/resource names", () => {
    expect(V1_CONTRACT_VERSION).toBe("1.0.0");
    expect(V1_BLOCKING_REASON_CODES).toHaveLength(23);
    expect([...BLOCKING_REASON_CODES]).toEqual([...V1_BLOCKING_REASON_CODES]);

    expect(V1_SCHEMA_VERSIONS["manifest.yml"]).toBe(1);
    expect(V1_SCHEMA_VERSIONS["workflow.yml"]).toBe(1);
    expect(V1_SCHEMA_VERSIONS["approvals.yml"]).toBe(1);
    expect(V1_SCHEMA_VERSIONS["semantic/index.json"]).toBe(2);
    expect(V1_SCHEMA_VERSIONS["checkpoints/usage-sidecar.yml"]).toBe(1);

    expect(verifyV1McpSurface()).toEqual({ missingTools: [], missingResources: [] });
    const activeToolNames = MCP_TOOLS.map((t) => t.name);
    for (const v1Tool of V1_MCP_TOOLS) {
      expect(activeToolNames).toContain(v1Tool);
    }
    expect(activeToolNames).toContain("aiw_load_skill");
    expect(MCP_RESOURCES.map((r) => r.uri)).toEqual([...V1_MCP_RESOURCES]);
  });

  it("removes all deprecated v0.x CLI aliases from REGISTERED_COMMANDS and TELEMETRY_COMMANDS and returns clear migration errors", async () => {
    const removed = Object.keys(REMOVED_V0_ALIASES);
    expect(removed).toHaveLength(13);

    for (const alias of removed) {
      expect(REGISTERED_COMMANDS).not.toContain(alias);
      expect(TELEMETRY_COMMANDS.has(alias)).toBe(false);
    }

    const cwd = await mkdtemp(join(tmpdir(), "aiw-contracts-removed-"));
    try {
      for (const [alias, replacement] of Object.entries(REMOVED_V0_ALIASES)) {
        const res = await run([alias], cwd);
        expect(res.exitCode).toBe(1);
        expect(res.error).toContain(alias);
        expect(res.error).toContain("v1.0.0");
        if (replacement.startsWith("aiw ")) {
          expect(res.error).toContain(replacement);
        }
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
