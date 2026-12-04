import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadBundledResources } from "./bundled-resources.js";
import { recommendCapabilities } from "../intelligence/recommendations.js";
import { TARGETS } from "../core/types.js";
import { HELP_OUTPUT, REMOVED_V0_ALIASES } from "../workflow.js";

describe("bundled resources loader", () => {
  it.each(TARGETS)("loads all bundled resources with non-empty content for %s", (target) => {
    const resources = loadBundledResources(target);
    expect(resources.length).toBeGreaterThan(50);
    const skillIds = resources.filter((r) => r.type === "skills").map((r) => r.id);
    expect(skillIds).toContain("brainstorming");
    expect(skillIds).toContain("pr-submission");
    for (const resource of resources) {
      expect(resource.path.length).toBeGreaterThan(0);
      expect(resource.content.trim().length).toBeGreaterThan(0);
    }
  });

  it("rejects unsupported targets clearly", () => {
    expect(() =>
      loadBundledResources("unsupported-target" as unknown as (typeof TARGETS)[number]),
    ).toThrow("do not support target: unsupported-target");
  });

  it("uses workflow-scoped artifact paths in brainstorming, spec, and planning skills", async () => {
    const brainstorming = await readFile("resources/skills/brainstorming.md", "utf8");
    const spec = await readFile("resources/skills/requirements-specification.md", "utf8");
    const plan = await readFile("resources/skills/implementation-planning.md", "utf8");

    expect(brainstorming).toContain(".aiw/generated/specs/<workflowId>/brainstorm.md");
    expect(brainstorming).not.toContain("`.aiw/generated/specs/brainstorm.md`");
    expect(spec).toContain(".aiw/generated/specs/<workflowId>/specification.md");
    expect(spec).not.toContain("`.aiw/generated/specs/specification.md`");
    expect(plan).toContain(".aiw/generated/plans/<workflowId>/implementation-plan.md");
    expect(plan).toContain(".aiw/generated/reports/<workflowId>/implementation-report.md");
    expect(plan).not.toContain("`.aiw/generated/plans/implementation-plan.md`");
  });

  it("retires passive markdown hooks from bundled resources and recommendations, and documents grouped namespaces in HELP_OUTPUT", () => {
    const bundledHooks = loadBundledResources("codex").filter((r) => r.type === "hooks");
    expect(bundledHooks).toEqual([]);

    const recs = recommendCapabilities({
      runtime: { languages: ["typescript"] },
      frameworks: [],
      packageManager: "npm",
      testing: { name: "vitest", command: "vitest run" },
      quality: {},
      ci: [],
      workspaces: [],
      facts: [],
    });
    const recommendedHooks = recs.flatMap((rec) =>
      rec.resources.filter((res) => res.type === "hooks"),
    );
    expect(recommendedHooks).toEqual([]);

    expect(HELP_OUTPUT).toContain("aiw usage <record|import|report|tasks|cost|tokens>");
    expect(HELP_OUTPUT).toContain("aiw package <validate|resolve|audit|verify>");
    expect(HELP_OUTPUT).toContain("aiw policy <init|check|approve>");
    expect(Object.keys(REMOVED_V0_ALIASES).length).toBeGreaterThanOrEqual(10);
  });
});
