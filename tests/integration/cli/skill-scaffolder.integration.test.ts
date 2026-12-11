import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-skills-init-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "team-repo", version: "1.0.0" }));
  mkdirSync(join(dir, "src/api"), { recursive: true });
  writeFileSync(join(dir, "src/api/users.ts"), "export const users = [];\n");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("aiw skills init and v1.6 pack skill contracts CLI", () => {
  it("scaffolds a read-only team skill, passes aiw skills test, enforces active tool guard, and validates installed pack skills", async () => {
    const root = createTempRepo();
    const install = await run(["install", "claude", "--non-interactive"], root);
    expect(install.exitCode).toBe(0);

    // 1. Scaffold team skill
    const scaffold = await run(
      [
        "skills",
        "init",
        "api-contract-check",
        "--exposure=on-demand",
        "--mode=read-only",
        "--stages=review",
        "--paths=src/api/**",
      ],
      root,
    );
    expect(scaffold.exitCode).toBe(0);
    expect(scaffold.output).toContain(".aiw/resources/skills/api-contract-check/SKILL.md");
    expect(scaffold.output).toContain(".aiw/eval/skill-tests.yml");

    // 2. Immediately passes `aiw skills test`
    const evalSingle = await run(
      ["skills", "test", "--skill=api-contract-check", "--compact"],
      root,
    );
    expect(evalSingle.exitCode).toBe(0);
    expect(evalSingle.output).toContain("skills_test=PASS");

    // 3. Load skill and verify read-only guard blocks Edit while allowing Read
    const loaded = await run(
      [
        "skills",
        "load",
        "api-contract-check",
        "--stage=review",
        "--path=src/api/users.ts",
        "--compact",
      ],
      root,
    );
    expect(loaded.exitCode).toBe(0);
    expect(loaded.output).toContain("api-contract-check");

    const denyEdit = await run(["policy", "check-tool", "--tool=Edit"], root);
    expect(denyEdit.exitCode).toBe(1);

    const allowRead = await run(["policy", "check-tool", "--tool=Read"], root);
    expect(allowRead.exitCode).toBe(0);

    // 4. Install a curated stack pack and confirm v1.6 skillContracts report + full skills test pass
    const packInstall = await run(["pack", "install", "python", "--json"], root);
    expect(packInstall.exitCode).toBe(0);
    const packJson = JSON.parse(packInstall.output ?? "{}");
    expect(packJson.skillContracts.validated).toBe(packJson.skillContracts.total);
    expect(packJson.skillContracts.issues).toEqual([]);

    const evalAll = await run(["skills", "test", "--compact"], root);
    expect(evalAll.exitCode).toBe(0);
    expect(evalAll.output).toContain("skills_test=PASS");
  });
});
