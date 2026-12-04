import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildCiWorkflowPlan, parseNodeVersionsOption } from "./ci-init.js";
import { memoryFileSystem } from "../fixtures/plugin-files.js";
import type { ProjectProfile } from "./profile.js";

describe("ci workflow plan builder", () => {
  it("parses valid comma-separated Node versions and rejects out-of-range inputs", () => {
    expect(parseNodeVersionsOption("20,22,24")).toEqual([20, 22, 24]);
    expect(parseNodeVersionsOption("22, 22")).toEqual([22]);
    expect(parseNodeVersionsOption("18")).toBeUndefined();
    expect(parseNodeVersionsOption("abc")).toBeUndefined();
    expect(parseNodeVersionsOption("")).toBeUndefined();
  });

  it("supports pnpm, python, and go profiles and auto-enables policy check when organization.yml exists", () => {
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
        formatter: { name: "prettier", command: 'prettier --write "src/**/*.ts"' },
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
    expect(plan.yaml).toContain("--check");
    expect(plan.yaml).not.toContain("--write");
    expect(plan.yaml).toContain("pytest");
    expect(plan.yaml).toContain("npx --yes @multileaf/ai-workflow doctor");
    expect(plan.yaml).toContain("npx --yes @multileaf/ai-workflow policy check");
    expect(() => parseYaml(plan.yaml)).not.toThrow();
  });
});
