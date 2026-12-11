import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";

const tempDirs: string[] = [];

function createMonorepoFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-monorepo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "acme-monorepo",
        private: true,
        workspaces: ["packages/*", "apps/*"],
        scripts: { test: "node -e \"console.log('ROOT_ALL_TESTS_OK')\"" },
        devDependencies: { vitest: "^4.0.0" },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n  - "apps/*"\n');
  writeFileSync(join(dir, "turbo.json"), JSON.stringify({ tasks: { test: {} } }, null, 2));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@shared/*": ["packages/shared/src/*"] },
      },
    }),
  );

  // packages/shared
  mkdirSync(join(dir, "packages/shared/src"), { recursive: true });
  writeFileSync(
    join(dir, "packages/shared/package.json"),
    JSON.stringify({
      name: "@acme/shared",
      scripts: { test: "node -e \"console.log('SHARED_PKG_TESTS_OK')\"" },
      devDependencies: { vitest: "^4.0.0" },
    }),
  );
  writeFileSync(
    join(dir, "packages/shared/src/math.ts"),
    "export function add(a: number, b: number): number { return a + b; }\n",
  );
  writeFileSync(join(dir, "packages/shared/src/index.ts"), 'export * from "./math.js";\n');

  // apps/api
  mkdirSync(join(dir, "apps/api/src"), { recursive: true });
  writeFileSync(
    join(dir, "apps/api/package.json"),
    JSON.stringify({
      name: "@acme/api",
      scripts: { test: "node -e \"console.log('API_PKG_TESTS_OK')\"" },
      devDependencies: { vitest: "^4.0.0" },
    }),
  );
  writeFileSync(
    join(dir, "apps/api/src/server.ts"),
    'import { add } from "@acme/shared";\nexport const apiSum = (): number => add(1, 2);\n',
  );
  writeFileSync(join(dir, "apps/api/src/server.test.ts"), "export const ok = true;\n");

  // apps/web
  mkdirSync(join(dir, "apps/web/src"), { recursive: true });
  writeFileSync(
    join(dir, "apps/web/package.json"),
    JSON.stringify({
      name: "@acme/web",
      scripts: { test: "node -e \"console.log('WEB_PKG_TESTS_OK')\"" },
      devDependencies: { vitest: "^4.0.0" },
    }),
  );
  writeFileSync(
    join(dir, "apps/web/src/page.ts"),
    'import { add } from "@shared/index";\nexport const webSum = (): number => add(2, 3);\n',
  );
  writeFileSync(join(dir, "apps/web/src/page.test.ts"), "export const ok = true;\n");

  // Polyglot Python sub-app
  mkdirSync(join(dir, "services/worker"), { recursive: true });
  writeFileSync(join(dir, "services/worker/pyproject.toml"), '[project]\nname = "worker-py"\n');
  writeFileSync(join(dir, "services/worker/main.py"), "def run_job():\n    return True\n");

  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init monorepo"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("monorepo workspace awareness and repo-map v2 CLI", () => {
  it("detects workspaces, computes cross-package blast radius in scope check, and scopes aiw verify --run to affected packages", async () => {
    const root = createMonorepoFixture();

    const install = await run(["install", "codex", "--non-interactive"], root);
    expect(install.exitCode).toBe(0);

    const scan = await run(["scan"], root);
    expect(scan.exitCode).toBe(0);

    // Scope check on leaf file in apps/web -> stays green & intra-package
    const leafScope = await run(
      [
        "scope",
        "check",
        "--files=apps/web/src/page.ts",
        "--no-decision",
        "--no-subagent",
        "--json",
      ],
      root,
    );
    expect(leafScope.exitCode).toBe(0);
    const leafJson = JSON.parse(leafScope.output ?? "{}");
    expect(leafJson.zone).toBe("green");
    expect(leafJson.blastRadius.crossPackage).toBe(false);
    expect(leafJson.blastRadius.directPackages).toEqual(["apps/web"]);

    // Scope check on shared barrel target -> escalates red due to cross-package blast radius (packages/shared -> apps/api, apps/web)
    const sharedScope = await run(
      [
        "scope",
        "check",
        "--files=packages/shared/src/math.ts",
        "--no-decision",
        "--no-subagent",
        "--json",
      ],
      root,
    );
    expect(sharedScope.exitCode).toBe(0);
    const sharedJson = JSON.parse(sharedScope.output ?? "{}");
    expect(sharedJson.zone).toBe("red");
    expect(sharedJson.action).toBe("propose_escalation");
    expect(sharedJson.blastRadius.crossPackage).toBe(true);
    expect(sharedJson.blastRadius.dependentPackages).toEqual(["apps/api", "apps/web"]);

    const compactShared = await run(
      [
        "scope",
        "check",
        "--files=packages/shared/src/math.ts",
        "--no-decision",
        "--no-subagent",
        "--compact",
      ],
      root,
    );
    expect(compactShared.exitCode).toBe(0);
    expect(compactShared.output).toContain("pkgs=1+2");

    // Modify only a file inside apps/api -> aiw verify --run scopes strictly to apps/api
    writeFileSync(
      join(root, "apps/api/src/server.ts"),
      'import { add } from "@acme/shared";\nexport const apiSum = (): number => add(10, 20);\n',
    );
    const scopedVerify = await run(["verify", "--run", "--json"], root);
    expect(scopedVerify.exitCode).toBe(0);
    const scopedJson = JSON.parse(scopedVerify.output ?? "{}");
    expect(scopedJson.scopedPackages).toEqual(["apps/api"]);

    // --all-packages opt-out runs root-level verification
    const allVerify = await run(["verify", "--run", "--all-packages", "--raw"], root);
    expect(allVerify.exitCode).toBe(0);
    expect(allVerify.output).toContain("ROOT_ALL_TESTS_OK");
  });
});
