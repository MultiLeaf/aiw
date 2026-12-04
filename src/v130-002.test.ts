import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildCiWorkflowPlan, DEFAULT_CI_WORKFLOW_PATH } from "./ci-init.js";
import { nodeFileSystem } from "./files.js";
import { memoryFileSystem } from "./fixtures/plugin-files.js";
import type { ProjectProfile } from "./profile.js";
import { runCommand } from "./workflow.js";

const tempDirs: string[] = [];

function createTempProject(options?: {
  packageManager?: "npm" | "pnpm";
  withLockfile?: boolean;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-v130-002-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "ci-init-demo",
        version: "1.0.0",
        scripts: {
          lint: "eslint .",
          format: 'prettier --write "src/**/*.ts"',
          typecheck: "tsc --noEmit",
          test: "vitest run",
        },
        devDependencies: {
          eslint: "^9.0.0",
          prettier: "^3.0.0",
          typescript: "^5.0.0",
          vitest: "^3.0.0",
        },
      },
      null,
      2,
    ),
  );
  if (options?.withLockfile !== false) {
    if (options?.packageManager === "pnpm") {
      writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    } else {
      writeFileSync(
        join(dir, "package-lock.json"),
        '{"name":"ci-init-demo","lockfileVersion":3}\n',
      );
    }
  }
  return dir;
}

const run = (args: string[], dir: string): ReturnType<typeof runCommand> =>
  runCommand(args, dir, nodeFileSystem);

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("V130-002: aiw ci init GitHub Actions scaffolding", () => {
  it("scaffolds a valid, least-privilege GitHub Actions workflow from the scanned project profile", async () => {
    const dir = createTempProject();
    expect((await run(["install", "--target=codex"], dir)).exitCode).toBe(0);
    expect((await run(["scan"], dir)).exitCode).toBe(0);

    const dryRes = await run(["ci", "init", "--dry-run", "--node=20,22,24", "--with-verify"], dir);
    expect(dryRes.exitCode).toBe(0);
    expect(dryRes.output).toContain("Dry-run:");
    expect(existsSync(join(dir, DEFAULT_CI_WORKFLOW_PATH))).toBe(false);

    const initRes = await run(["ci", "init", "--node=20,22,24", "--with-verify"], dir);
    expect(initRes.exitCode).toBe(0);
    expect(initRes.output).toContain(DEFAULT_CI_WORKFLOW_PATH);

    const written = readFileSync(join(dir, DEFAULT_CI_WORKFLOW_PATH), "utf8");
    const parsed = parseYaml(written) as {
      name: string;
      permissions: { contents: string };
      jobs: {
        quality: {
          strategy?: { matrix?: { "node-version"?: number[] } };
          steps: { uses?: string; name?: string; run?: string }[];
        };
      };
    };

    expect(parsed.name).toBe("AI Workflow CI");
    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(parsed.jobs.quality.strategy?.matrix?.["node-version"]).toEqual([20, 22, 24]);

    const usesSteps = parsed.jobs.quality.steps.map((s) => s.uses).filter(Boolean);
    expect(usesSteps).toContain("actions/checkout@v5");
    expect(usesSteps).toContain("actions/setup-node@v5");

    const runSteps = parsed.jobs.quality.steps.map((s) => s.run).filter(Boolean);
    expect(runSteps).toContain("npm ci");
    expect(runSteps).toContain("npx --yes @multileaf/ai-workflow doctor");
    expect(runSteps).toContain("npx --yes @multileaf/ai-workflow verify");
    expect(runSteps.some((cmd) => cmd?.includes("eslint"))).toBe(true);
    expect(runSteps.some((cmd) => cmd?.includes("vitest"))).toBe(true);
    // Prettier --write is automatically converted to --check for CI safety.
    expect(runSteps.some((cmd) => cmd?.includes("prettier") && cmd.includes("--check"))).toBe(true);
    expect(runSteps.some((cmd) => cmd?.includes("--write"))).toBe(false);
  });

  it("refuses to overwrite existing workflows unless --force is passed and auto-enables policy check when organization.yml exists", async () => {
    const dir = createTempProject();
    expect((await run(["install", "--target=codex"], dir)).exitCode).toBe(0);
    writeFileSync(join(dir, ".aiw/organization.yml"), "schema: 1\nname: Demo Org\n");

    const first = await run(["ci", "init", "--json"], dir);
    expect(first.exitCode).toBe(0);
    const json = JSON.parse(first.output ?? "{}") as {
      written: boolean;
      includePolicy: boolean;
      yaml: string;
    };
    expect(json.written).toBe(true);
    expect(json.includePolicy).toBe(true);
    expect(json.yaml).toContain("npx --yes @multileaf/ai-workflow policy check");

    // Second run without --force fails safely.
    const conflict = await run(["ci", "init"], dir);
    expect(conflict.exitCode).toBe(1);
    expect(conflict.error).toContain("--force");

    // --no-policy with --force overwrites and omits policy check.
    const forced = await run(["ci", "init", "--force", "--no-policy"], dir);
    expect(forced.exitCode).toBe(0);
    const updated = readFileSync(join(dir, DEFAULT_CI_WORKFLOW_PATH), "utf8");
    expect(updated).not.toContain("policy check");
  });

  it("validates flags, output paths, node versions, and installation requirement", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "aiw-v130-002-empty-"));
    tempDirs.push(emptyDir);
    expect((await run(["ci", "init"], emptyDir)).exitCode).toBe(1);

    const dir = createTempProject();
    expect((await run(["install", "--target=codex"], dir)).exitCode).toBe(0);

    expect((await run(["ci"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--out=../escape.yml"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--out=/tmp/evil.yml"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--out=.github/workflows/ci.txt"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--node=18"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--node=abc"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--with-policy", "--no-policy"], dir)).exitCode).toBe(1);
    expect((await run(["ci", "init", "--unknown"], dir)).exitCode).toBe(1);
  });

  it("supports pnpm, python, and go profiles cleanly", () => {
    const fs = memoryFileSystem({
      "/repo/pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "/repo/.aiw/organization.yml": "schema: 1\n",
    });
    const profile: ProjectProfile = {
      runtime: { languages: ["typescript", "python", "go"] },
      frameworks: [],
      packageManager: "pnpm",
      quality: {
        linter: { name: "ruff", command: "ruff check ." },
      },
      testing: { name: "pytest", command: "pytest" },
      ci: [],
      workspaces: [],
      facts: [],
    };
    const plan = buildCiWorkflowPlan("/repo", "/repo/.aiw", fs, profile, {
      outPath: ".github/workflows/team-ci.yml",
    });
    expect(plan.includePolicy).toBe(true);
    expect(plan.yaml).toContain("pnpm/action-setup@v4");
    expect(plan.yaml).toContain("cache: pnpm");
    expect(plan.yaml).toContain("pnpm install --frozen-lockfile");
    expect(plan.yaml).toContain("actions/setup-python@v5");
    expect(plan.yaml).toContain("actions/setup-go@v5");
    expect(plan.yaml).toContain("ruff check .");
    expect(plan.yaml).toContain("pytest");
    expect(plan.yaml).toContain("npx --yes @multileaf/ai-workflow doctor");
    expect(plan.yaml).toContain("npx --yes @multileaf/ai-workflow policy check");
    expect(() => parseYaml(plan.yaml)).not.toThrow();
  });
});
