import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadBundledResources,
  loadStackPackResources,
} from "../../../src/packages/bundled-resources.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import { CLAUDE_HOOK_COMMAND, inspectHarnessHooks } from "../../../src/adapters/hook-installer.js";
import type { ProjectProfile } from "../../../src/intelligence/profile.js";
import { recommendCapabilities } from "../../../src/intelligence/recommendations.js";
import { TARGETS } from "../../../src/core/types.js";
import { runCommand } from "../../../src/workflow.js";

function baseProfile(overrides: Partial<ProjectProfile> = {}): ProjectProfile {
  return {
    runtime: { languages: ["typescript"] },
    frameworks: [],
    packageManager: "npm",
    quality: {},
    ci: [],
    workspaces: [],
    facts: [],
    ...overrides,
  };
}

describe("FLOW-004 bundled skills/agents/templates and doctor hook validation", () => {
  it.each(TARGETS)("renders new stage and stack resources cleanly for target %s", (target) => {
    const resources = loadBundledResources(target);
    const skillIds = resources.filter((r) => r.type === "skills").map((r) => r.id);
    const agentIds = resources.filter((r) => r.type === "agents").map((r) => r.id);
    const templateIds = resources.filter((r) => r.type === "templates").map((r) => r.id);

    expect(skillIds).toEqual(
      expect.arrayContaining(["product-requirements", "bugfix-diagnosis", "release-management"]),
    );
    expect(agentIds).toEqual(expect.arrayContaining(["bugfix-investigator", "frontend-engineer"]));
    expect(templateIds).toContain("diagnosis");

    // Python and Go specialist packs live in the curated stack-pack registry (V100-003).
    const pyResources = loadStackPackResources("python", target);
    const goResources = loadStackPackResources("go", target);
    expect(pyResources.map((r) => `${r.type}/${r.id}`)).toEqual(
      expect.arrayContaining(["skills/python-development", "agents/python-engineer"]),
    );
    expect(goResources.map((r) => `${r.type}/${r.id}`)).toEqual(
      expect.arrayContaining(["skills/go-development", "agents/go-engineer"]),
    );
  });

  it("recommends new workflow capabilities universally and stack specialists when detected", () => {
    const pyRecs = recommendCapabilities(
      baseProfile({ runtime: { languages: ["python"] }, frameworks: ["nextjs"] }),
    );
    const pyIds = pyRecs.map((item) => item.id);
    expect(pyIds).toEqual(
      expect.arrayContaining([
        "product-requirements",
        "bugfix-diagnosis",
        "release-management",
        "python-development",
        "nextjs-development",
      ]),
    );
    expect(pyIds).not.toContain("go-development");
    expect(
      pyRecs
        .find((item) => item.id === "nextjs-development")
        ?.resources.some((r) => r.type === "agents" && r.id === "frontend-engineer"),
    ).toBe(true);

    const goRecs = recommendCapabilities(baseProfile({ runtime: { languages: ["go"] } }));
    expect(goRecs.map((item) => item.id)).toContain("go-development");
    expect(goRecs.map((item) => item.id)).not.toContain("python-development");
  });

  it("detects invalid and partial harness hooks in aiw doctor and repairs partial hooks with --fix", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "aiw-flow-004-"));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "flow-004-demo" }));
    expect(
      (await runCommand(["install", "--target", "claude"], cwd, nodeFileSystem)).exitCode,
    ).toBe(0);

    // Partial Claude hooks: only Stop present, UserPromptSubmit missing
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    writeFileSync(
      join(cwd, ".claude/settings.json"),
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: "command", command: CLAUDE_HOOK_COMMAND, timeout: 15 }] }],
          },
        },
        null,
        2,
      ),
    );

    const checkPartial = await runCommand(["doctor"], cwd, nodeFileSystem);
    expect(checkPartial.exitCode).toBe(0);
    expect(checkPartial.output).toContain("Advisory: partial harness hooks detected");
    expect(checkPartial.output).toContain("missing UserPromptSubmit");

    const fixed = await runCommand(["doctor", "--fix"], cwd, nodeFileSystem);
    expect(fixed.exitCode).toBe(0);
    expect(fixed.output).toContain("Repaired partial harness hooks: claude-code");
    expect(inspectHarnessHooks(nodeFileSystem, cwd, "claude-code").state).toBe("installed");

    // Invalid hook JSON causes doctor to fail clearly
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents/hooks.json"), "{not-valid-json");
    const invalid = await runCommand(["doctor"], cwd, nodeFileSystem);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.error).toContain("Invalid harness hook configuration detected");
    expect(invalid.error).toContain(".agents/hooks.json");

    // Sanity check package.yaml stays synced on disk
    expect(readFileSync("resources/package.yaml", "utf8")).toContain("bugfix-diagnosis");
  });
});
