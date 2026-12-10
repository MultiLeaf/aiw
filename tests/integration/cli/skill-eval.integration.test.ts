import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { project } from "../../../src/fixtures/cli-test-helpers.js";

describe("aiw skills test and CI integration", () => {
  it("runs bundled skill evaluations cleanly via CLI in verbose, --compact, and --json modes", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);

    const compact = await run(["skills", "test", "--compact"], cwd);
    expect(compact.exitCode).toBe(0);
    expect(compact.output).toContain("skills_test=PASS");
    expect(compact.output).toContain("P=1.00 R=1.00");

    const single = await run(["skills", "test", "code-review", "--json"], cwd);
    expect(single.exitCode).toBe(0);
    const parsed = JSON.parse(single.output!) as {
      passed: boolean;
      skillsChecked: number;
      skills: { id: string; passed: boolean }[];
    };
    expect(parsed.passed).toBe(true);
    expect(parsed.skillsChecked).toBe(1);
    expect(parsed.skills[0].id).toBe("code-review");
  });

  it("evaluates custom project skills with declarative YAML trigger cases and integrates into aiw ci init", async () => {
    const cwd = await project();
    await run(["install", "--target", "claude"], cwd);

    await mkdir(join(cwd, ".aiw/resources/skills/db-audit"), { recursive: true });
    await writeFile(
      join(cwd, ".aiw/resources/skills/db-audit/SKILL.md"),
      `---
name: db-audit
description: Audit Postgres SQL migrations for zero-downtime safety.
exposure: on-demand
scope:
  lanes: [full]
  stages: [review]
  paths: ["migrations/**/*.sql"]
permissions:
  mode: read-only
  allowedTools: [read, search]
limits:
  maxTokens: 500
---

# DB Migration Audit

Verify locks and concurrent index creation without editing files.
`,
    );

    await mkdir(join(cwd, ".aiw/eval"), { recursive: true });
    await writeFile(
      join(cwd, ".aiw/eval/skill-tests.yml"),
      `suites:
  - skill: db-audit
    shouldTrigger:
      - prompt: "Audit Postgres SQL migrations for zero-downtime safety"
        lane: full
        stage: review
        paths: ["migrations/2026_add_index.sql"]
    shouldNotTrigger:
      - prompt: "Fix frontend button color"
        lane: light
        stage: implementation
        paths: ["src/Button.tsx"]
`,
    );

    const customPass = await run(["skills", "test", "db-audit", "--compact"], cwd);
    expect(customPass.exitCode).toBe(0);
    expect(customPass.output).toContain("skills_test=PASS");
    expect(customPass.output).toContain("triggers=2/2");

    // aiw ci init automatically picks up `.aiw/eval/skill-tests.yml` (and supports --with-skills-test)
    const ciRes = await run(["ci", "init", "--dry-run"], cwd);
    expect(ciRes.exitCode).toBe(0);
    expect(ciRes.output).toContain("AI Workflow skills evaluation");
    expect(ciRes.output).toContain("skills test --compact");
  });
});
