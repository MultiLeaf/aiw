import { describe, expect, it } from "vitest";
import { memoryFileSystem } from "../fixtures/plugin-files.js";
import { evaluateSkills } from "../eval/skill-eval.js";
import { loadInstalledPackSkills, validatePackSkillContracts } from "../packages/pack-manager.js";
import { validatePackageContract } from "../packages/package-contract.js";
import { discoverCatalogSkills } from "./skill-router.js";
import { scaffoldTeamSkill, validateSkillScaffoldOptions } from "./skill-scaffolder.js";

describe("team skill scaffolder and v1.6 pack skill contracts", () => {
  it("validates skill scaffold options strictly", () => {
    expect(() => validateSkillScaffoldOptions({ id: "Bad Name" })).toThrow("lowercase kebab-case");
    expect(() =>
      validateSkillScaffoldOptions({ id: "my-skill", description: "x".repeat(300) }),
    ).toThrow("too long");
    expect(() =>
      validateSkillScaffoldOptions({
        id: "my-skill",
        stages: ["nonexistent-stage" as never],
      }),
    ).toThrow("Invalid stage");
  });

  it("scaffolds a v1.6 skill + trigger suite that passes evaluateSkills across all 7 targets immediately", () => {
    const fs = memoryFileSystem();
    const res = scaffoldTeamSkill(fs, "/repo/.aiw", {
      id: "payments-audit",
      exposure: "on-demand",
      mode: "read-only",
      stages: ["review"],
      paths: ["src/payments/**"],
    });

    expect(res.skillPath).toBe(".aiw/resources/skills/payments-audit/SKILL.md");
    expect(res.testSuitePath).toBe(".aiw/eval/skill-tests.yml");
    expect(fs.exists("/repo/.aiw/resources/skills/payments-audit/SKILL.md")).toBe(true);
    expect(fs.exists("/repo/.aiw/eval/skill-tests.yml")).toBe(true);

    // Refuses overwrite without --force
    expect(() => scaffoldTeamSkill(fs, "/repo/.aiw", { id: "payments-audit" })).toThrow(
      "already exists",
    );

    // Preserves previous suites when scaffolding a second team skill
    scaffoldTeamSkill(fs, "/repo/.aiw", {
      id: "db-migration-check",
      exposure: "on-demand",
      mode: "write",
      stages: ["implementation"],
    });

    const evalPayments = evaluateSkills(fs, "/repo/.aiw", { skillFilter: "payments-audit" });
    expect(evalPayments.passed).toBe(true);
    expect(evalPayments.skillsPassed).toBe(1);
    expect(evalPayments.triggers.passed).toBe(2);
    expect(evalPayments.triggers.precision).toBe(1);
    expect(evalPayments.triggers.recall).toBe(1);

    const evalDb = evaluateSkills(fs, "/repo/.aiw", { skillFilter: "db-migration-check" });
    expect(evalDb.passed).toBe(true);
    expect(evalDb.triggers.passed).toBe(2);
  });

  it("validates pack v1.6 skill contracts and discovers pack skills + trigger suites in skill-router and eval", () => {
    const packManifest = [
      "schema: 1",
      "id: acme/pack-graphql",
      "version: 1.0.0",
      "description: Optional GraphQL review pack.",
      "language: en",
      "provider: git",
      "source: https://github.com/acme/graphql-pack.git",
      "engines:",
      '  ai_workflow: ">=1.0.0"',
      "dependencies: []",
      "permissions: []",
      "policies: []",
      "provenance:",
      "  source: https://github.com/acme/graphql-pack.git",
      "  checksum: sha256:pending",
      "targets: [codex, claude, cursor, gemini, antigravity, copilot, universal]",
      "resources:",
      "  skills:",
      "    - { id: graphql-schema-review, version: 1.0.0, path: skills/graphql-schema-review.md }",
      "  rules: []",
      "  agents: []",
      "  hooks: []",
      "  templates: []",
      "provides:",
      "  skills: [graphql-schema-review]",
      "  rules: []",
      "  agents: []",
      "  hooks: []",
      "  templates: []",
    ].join("\n");

    const validSkill = [
      "---",
      "name: graphql-schema-review",
      'description: "Review GraphQL schemas for breaking changes and N+1 resolver risks."',
      "exposure: on-demand",
      "scope:",
      "  lanes: [adaptive, full]",
      "  stages: [review]",
      '  paths: ["src/graphql/**"]',
      "permissions:",
      "  mode: read-only",
      "  allowedTools: [Read, Grep]",
      "limits:",
      "  maxTokens: 1200",
      "---",
      "",
      "# GraphQL Schema Review",
      "",
      "Check GraphQL schemas for breaking field removals and N+1 resolver patterns.",
      "",
    ].join("\n");

    const packSuites = [
      "schema: 1",
      "suites:",
      "  - skill: graphql-schema-review",
      "    shouldTrigger:",
      '      - prompt: "Review GraphQL schema for breaking changes"',
      "        stage: review",
      '        paths: ["src/graphql/schema.ts"]',
      "    shouldNotTrigger:",
      '      - prompt: "Update README badge styling"',
      "        stage: implementation",
      '        paths: ["README.md"]',
    ].join("\n");

    const fs = memoryFileSystem({
      "/repo/.aiw/packs/graphql/package.yaml": packManifest,
      "/repo/.aiw/packs/graphql/skills/graphql-schema-review.md": validSkill,
      "/repo/.aiw/packs/graphql/eval/skill-tests.yml": packSuites,
    });

    const contract = validatePackageContract(packManifest, (rel) =>
      fs.exists(`/repo/.aiw/packs/graphql/${rel}`),
    );
    const report = validatePackSkillContracts(fs, "/repo/.aiw/packs/graphql", contract);
    expect(report.total).toBe(1);
    expect(report.validated).toBe(1);
    expect(report.issues).toEqual([]);

    const packSkills = loadInstalledPackSkills(fs, "/repo/.aiw");
    expect(packSkills.map((s) => s.id)).toEqual(["graphql-schema-review"]);

    const catalog = discoverCatalogSkills(fs, "/repo/.aiw", { includeBundled: false });
    expect(catalog.map((s) => s.id)).toEqual(["graphql-schema-review"]);

    const evalRes = evaluateSkills(fs, "/repo/.aiw", { skillFilter: "graphql-schema-review" });
    expect(evalRes.passed).toBe(true);
    expect(evalRes.triggers.passed).toBe(2);
    expect(evalRes.triggers.precision).toBe(1);
    expect(evalRes.triggers.recall).toBe(1);
  });
});
