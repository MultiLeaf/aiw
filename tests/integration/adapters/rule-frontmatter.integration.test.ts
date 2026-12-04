import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderResourcePath } from "../../../src/adapters/adapter.js";
import { run } from "../../../src/cli.js";

async function approveSync(cwd: string): Promise<void> {
  const preview = await run(["sync", "--preview"], cwd);
  expect(preview.exitCode).toBe(0);
  const { fingerprint } = JSON.parse(preview.output ?? "{}") as { fingerprint: string };
  const synced = await run(["sync", `--approve-plan=${fingerprint}`], cwd);
  expect(synced.exitCode).toBe(0);
}

describe("target-native rule frontmatter sync integration", () => {
  it.each([
    {
      target: "cursor",
      tddPath: ".cursor/rules/tdd-policy.mdc",
      corePath: ".cursor/rules/core-workflow-standards.mdc",
      expectTdd: ["globs:", "alwaysApply: false"],
      expectCore: ["alwaysApply: true"],
      forbidCore: ["globs:"],
    },
    {
      target: "claude",
      tddPath: ".claude/rules/tdd-policy.md",
      corePath: ".claude/rules/core-workflow-standards.md",
      expectTdd: ["paths:", "**/*.test.*"],
      expectCore: ["# Core Workflow Standards"],
      forbidCore: ["paths:"],
    },
    {
      target: "antigravity",
      tddPath: ".agents/rules/tdd-policy.md",
      corePath: ".agents/rules/core-workflow-standards.md",
      expectTdd: ["trigger: glob", "globs:"],
      expectCore: ["trigger: always_on"],
      forbidCore: ["globs:"],
    },
  ] as const)(
    "syncs target-native rule frontmatter for $target with zero false drift on aiw update",
    async ({ target, tddPath, corePath, expectTdd, expectCore, forbidCore }) => {
      const cwd = await mkdtemp(join(tmpdir(), `aiw-rules-${target}-`));
      try {
        await writeFile(
          join(cwd, "package.json"),
          JSON.stringify({
            scripts: { test: "vitest run" },
            devDependencies: { vitest: "^4.0.0" },
          }),
        );
        await run(["install", `--target=${target}`], cwd);
        await run(["scan"], cwd);
        await run(["recommend", "--select=brainstorming,tdd-development"], cwd);
        await approveSync(cwd);

        const tddContent = await readFile(join(cwd, tddPath), "utf8");
        for (const snippet of expectTdd) expect(tddContent).toContain(snippet);
        expect(tddContent).toContain("Test command: `vitest run`");

        const coreContent = await readFile(join(cwd, corePath), "utf8");
        for (const snippet of expectCore) expect(coreContent).toContain(snippet);
        for (const forbidden of forbidCore) expect(coreContent).not.toContain(forbidden);

        const neutralTdd = await readFile(
          join(cwd, renderResourcePath("universal", "rules", "tdd-policy")),
          "utf8",
        );
        expect(neutralTdd).toMatch(/^# TDD Policy/);

        const updateDry = await run(["update", "--dry-run"], cwd);
        expect(updateDry.exitCode).toBe(0);
        expect(updateDry.output).toContain("updated: 0");
        expect(updateDry.output).not.toContain("conflicts");
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  );
});
