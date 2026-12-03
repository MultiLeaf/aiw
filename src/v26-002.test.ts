import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledResources } from "./bundled-resources.js";
import { run } from "./cli.js";
import { recommendCapabilities } from "./recommendations.js";
import { DEPRECATED_COMMAND_ALIASES, HELP_OUTPUT } from "./workflow.js";

describe("V26-002 grouped CLI namespaces, soft deprecations, and passive hook retirement", () => {
  it("routes aiw usage <record|report|tasks|cost|tokens> without deprecation notices", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-002-usage-"));
    try {
      await run(["install", "--target=codex"], cwd);

      const rec = await run(
        [
          "usage",
          "record",
          "--command=implementation",
          "--model=claude-sonnet-4",
          "--workflow=TEAM-1",
          "--fresh-input=1000",
          "--output=400",
        ],
        cwd,
      );
      expect(rec.exitCode).toBe(0);
      expect(rec.deprecation).toBeUndefined();

      const report = await run(["usage", "report"], cwd);
      expect(report.exitCode).toBe(0);
      expect(report.output).toContain("claude-sonnet-4");
      expect(report.deprecation).toBeUndefined();

      const tasks = await run(["usage", "tasks", "--workflow=TEAM-1"], cwd);
      expect(tasks.exitCode).toBe(0);
      expect(tasks.output).toContain("TEAM-1");
      expect(tasks.deprecation).toBeUndefined();

      const cost = await run(["usage", "cost"], cwd);
      expect(cost.error).toContain("Traceability graph is missing");
      expect(cost.deprecation).toBeUndefined();

      const tokens = await run(["usage", "tokens"], cwd);
      expect(tokens.exitCode).toBe(0);
      expect(tokens.output).toContain("Unified usage sidecar");
      expect(tokens.deprecation).toBeUndefined();

      // Legacy aliases remain functional but attach a soft deprecation notice
      const legacy = await run(["token-usage"], cwd);
      expect(legacy.exitCode).toBe(0);
      expect(legacy.deprecation).toContain("aiw usage tokens");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("routes aiw context <set|get|summary|quality|digest> and emits soft deprecations on legacy aliases", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-002-context-"));
    try {
      await run(["install", "--target=codex"], cwd);

      const setRes = await run(
        ["context", "set", "--layer=project", "--content=TypeScript service"],
        cwd,
      );
      expect(setRes.exitCode).toBe(0);
      expect(setRes.deprecation).toBeUndefined();

      const getRes = await run(["context", "get"], cwd);
      expect(getRes.exitCode).toBe(0);
      expect(getRes.output).toContain("TypeScript service");

      const sumRes = await run(["context", "summary", "--summary=Short summary"], cwd);
      expect(sumRes.exitCode).toBe(0);
      expect(sumRes.deprecation).toBeUndefined();

      const qualRes = await run(["context", "quality"], cwd);
      expect(qualRes.exitCode).toBe(0);
      expect(qualRes.deprecation).toBeUndefined();

      const digRes = await run(["context", "digest"], cwd);
      expect(digRes.exitCode).toBe(0);
      expect(digRes.output).toContain("No digests yet");

      // Legacy island commands still work with soft deprecation notices
      const legacyQuality = await run(["context-quality"], cwd);
      expect(legacyQuality.exitCode).toBe(0);
      expect(legacyQuality.deprecation).toContain("aiw context quality");

      const legacyRouting = await run(["routing", "init"], cwd);
      expect(legacyRouting.exitCode).toBe(0);
      expect(legacyRouting.deprecation).toContain("v1.0.0");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("routes aiw package <validate|audit|verify> and aiw policy <init|check>", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-v26-002-pkgpol-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
      execFileSync("git", ["config", "user.email", "t@e.c"], { cwd });
      execFileSync("git", ["config", "user.name", "T"], { cwd });
      await run(["install", "--target=codex"], cwd);

      await writeFile(join(cwd, "skill.md"), "# Demo Skill\n");
      const pkgYaml = [
        "schema: 1",
        "id: demo-pack",
        "version: 1.0.0",
        "provider: multileaf",
        "source: local",
        "dependencies: []",
        "permissions: []",
        "provenance:",
        "  source: local",
        "resources:",
        "  skills:",
        "    - { id: demo, version: 1.0.0, path: skill.md }",
        "  rules: []",
        "  agents: []",
        "  hooks: []",
        "  templates: []",
        "",
      ].join("\n");
      await writeFile(join(cwd, "package.yaml"), pkgYaml);

      const val = await run(["package", "validate", "--package=package.yaml"], cwd);
      expect(val.exitCode).toBe(0);
      expect(val.deprecation).toBeUndefined();

      const audit = await run(["package", "audit", "--package=package.yaml"], cwd);
      expect(audit.exitCode).toBe(0);
      expect(audit.deprecation).toBeUndefined();

      // Policy init + check via grouped namespace
      await writeFile(
        join(cwd, "org.yml"),
        "schema: 1\nname: Demo Org\napproved_sources: [multileaf:local]\ndenied_permissions: []\n",
      );
      const polInit = await run(["policy", "init", "--file=org.yml"], cwd);
      expect(polInit.exitCode).toBe(0);
      expect(polInit.deprecation).toBeUndefined();

      execFileSync("git", ["add", ".aiw/organization.yml"], { cwd });
      execFileSync("git", ["commit", "-qm", "track policy"], { cwd });

      const polCheck = await run(["policy", "check", "--package=package.yaml"], cwd);
      expect(polCheck.exitCode).toBe(0);
      expect(polCheck.output).toContain("Organization policy gate passed");
      expect(polCheck.deprecation).toBeUndefined();

      // Legacy alias emits soft deprecation notice without breaking exit code/stdout
      const legacyCheck = await run(["policy-check", "--package=package.yaml"], cwd);
      expect(legacyCheck.exitCode).toBe(0);
      expect(legacyCheck.output).toContain("Organization policy gate passed");
      expect(legacyCheck.deprecation).toContain("aiw policy check");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("retires passive markdown hooks from bundled resources and recommendations, and documents grouped namespaces in HELP_OUTPUT", () => {
    const bundledHooks = loadBundledResources("codex").filter((r) => r.type === "hooks");
    expect(bundledHooks).toEqual([]);

    const recs = recommendCapabilities({
      schema: 1,
      status: "scanned",
      runtime: { languages: ["typescript"] },
      frameworks: [],
      packageManager: "npm",
      testing: { name: "vitest", command: "vitest run" },
      quality: {},
      ci: [],
      facts: [],
    });
    const recommendedHooks = recs.flatMap((rec) =>
      rec.resources.filter((res) => res.type === "hooks"),
    );
    expect(recommendedHooks).toEqual([]);

    expect(HELP_OUTPUT).toContain("aiw usage <record|import|report|tasks|cost|tokens>");
    expect(HELP_OUTPUT).toContain("aiw package <validate|resolve|audit|verify>");
    expect(HELP_OUTPUT).toContain("aiw policy <init|check|approve>");
    expect(Object.keys(DEPRECATED_COMMAND_ALIASES).length).toBeGreaterThanOrEqual(10);
  });
});
