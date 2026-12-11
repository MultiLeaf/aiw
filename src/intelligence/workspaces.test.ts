import { describe, expect, it } from "vitest";
import { buildRepoMap, computeBlastRadius, parseRepoMap, serializeRepoMap } from "./repo-map.js";
import type { ProjectProfile } from "./profile.js";
import {
  discoverWorkspacePackages,
  parsePnpmWorkspacePatterns,
  parseTsConfigAliases,
  resolveScopedVerificationCommands,
  resolveTsConfigAliasCandidates,
  resolveWorkspaceImportCandidates,
} from "./workspaces.js";

describe("monorepo workspaces and repo-map v2", () => {
  it("parses pnpm-workspace.yaml patterns safely", () => {
    const patterns = parsePnpmWorkspacePatterns('packages:\n  - "packages/*"\n  - "apps/*"\n');
    expect(patterns).toEqual(["packages/*", "apps/*"]);
  });

  it("parses JSONC tsconfig.json paths and prefers package-local rules over root rules", () => {
    const rootRules = parseTsConfigAliases(
      "tsconfig.json",
      `{
        // root path mappings
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
            "@shared/*": ["packages/shared/src/*"],
          },
        },
      }`,
    );
    const appRules = parseTsConfigAliases(
      "apps/web/tsconfig.json",
      `{
        /* local override */
        "compilerOptions": {
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"]
          }
        }
      }`,
    );
    const combined = [...rootRules, ...appRules];
    expect(resolveTsConfigAliasCandidates("apps/web/src/page.ts", "@/ui/button", combined)).toEqual(
      ["apps/web/src/ui/button", "src/ui/button"],
    );
    expect(
      resolveTsConfigAliasCandidates("apps/web/src/page.ts", "@shared/math", combined),
    ).toEqual(["packages/shared/src/math"]);
  });

  it("discovers Node and polyglot workspace packages and resolves workspace imports", async () => {
    const files: Record<string, string> = {
      "packages/shared/package.json": JSON.stringify({
        name: "@acme/shared",
        main: "./dist/index.js",
      }),
      "packages/shared/src/index.ts": 'export * from "./math.js";\n',
      "packages/shared/src/math.ts":
        "export function add(a: number, b: number) { return a + b; }\n",
      "services/ml/pyproject.toml": '[project]\nname = "ml-worker"\n',
      "services/gateway/go.mod": "module github.com/acme/gateway\n",
      "services/engine/Cargo.toml": '[package]\nname = "core-engine"\n',
    };
    const packages = await discoverWorkspacePackages(Object.keys(files), (f) => files[f]);
    expect(packages.map((p) => `${p.path}:${p.name}:${p.ecosystem}`)).toEqual([
      "packages/shared:@acme/shared:node",
      "services/engine:core-engine:rust",
      "services/gateway:github.com/acme/gateway:go",
      "services/ml:ml-worker:python",
    ]);
    expect(packages[0]?.entryFile).toBe("packages/shared/src/index.ts");
    expect(resolveWorkspaceImportCandidates("@acme/shared", packages)).toContain(
      "packages/shared/src/index.ts",
    );
    expect(resolveWorkspaceImportCandidates("@acme/shared/math", packages)).toContain(
      "packages/shared/src/math",
    );
  });

  it("resolves tsconfig aliases, workspace imports, and transitive barrel re-exports in repo-map v2", async () => {
    const files: Record<string, string> = {
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@shared/*": ["packages/shared/src/*"] },
        },
      }),
      "packages/shared/package.json": JSON.stringify({ name: "@acme/shared" }),
      "packages/shared/src/math.ts":
        "export function sum(a: number, b: number) { return a + b; }\n",
      "packages/shared/src/index.ts": 'export * from "./math.js";\n',
      "apps/api/package.json": JSON.stringify({ name: "@acme/api" }),
      "apps/api/src/handler.ts":
        'import { sum } from "@acme/shared";\nexport function run() { return sum(1, 2); }\n',
      "apps/web/package.json": JSON.stringify({ name: "@acme/web" }),
      "apps/web/src/page.ts":
        'import { sum } from "@shared/index";\nexport function render() { return sum(2, 3); }\n',
    };

    const map = await buildRepoMap(Object.keys(files), (file) => files[file]);
    expect(map.packages).toEqual(["apps/api", "apps/web", "packages/shared"]);

    // Round-trip serialization preserves packages and reexports
    const reloaded = parseRepoMap(serializeRepoMap(map));
    const barrel = reloaded.files.find((f) => f.path === "packages/shared/src/index.ts");
    expect(barrel?.reexports).toEqual(["packages/shared/src/math.ts"]);

    // Transitive barrel expansion: changing math.ts affects apps/api and apps/web
    const sharedBlast = computeBlastRadius(reloaded, ["packages/shared/src/math.ts"]);
    expect(sharedBlast.crossPackage).toBe(true);
    expect(sharedBlast.directPackages).toEqual(["packages/shared"]);
    expect(sharedBlast.dependentPackages).toEqual(["apps/api", "apps/web"]);
    expect(sharedBlast.dependentFiles).toContain("apps/api/src/handler.ts");
    expect(sharedBlast.dependentFiles).toContain("apps/web/src/page.ts");

    // Localized leaf edit stays intra-package
    const webBlast = computeBlastRadius(reloaded, ["apps/web/src/page.ts"]);
    expect(webBlast.crossPackage).toBe(false);
    expect(webBlast.directPackages).toEqual(["apps/web"]);
    expect(webBlast.dependentPackages).toBeUndefined();
  });

  it("scopes monorepo verification commands to affected packages and falls back on root edits or --all-packages", () => {
    const profile: ProjectProfile = {
      runtime: { languages: ["typescript"] },
      frameworks: [],
      packageManager: "pnpm",
      quality: {},
      testing: { name: "vitest", command: "pnpm -r test" },
      ci: [],
      workspaces: ["apps/*", "packages/*"],
      modules: [
        {
          path: "apps/api",
          name: "@acme/api",
          runtime: { languages: ["typescript"] },
          frameworks: [],
          packageManager: "pnpm",
          quality: { linter: { name: "eslint", command: "eslint ." } },
          testing: { name: "vitest", command: "vitest run" },
        },
        {
          path: "apps/web",
          name: "@acme/web",
          runtime: { languages: ["typescript"] },
          frameworks: [],
          packageManager: "pnpm",
          quality: {},
          testing: { name: "vitest", command: "vitest run" },
        },
      ],
      facts: [],
    };

    const apiOnly = resolveScopedVerificationCommands("/repo", profile, ["apps/api/src/index.ts"]);
    expect(apiOnly).toHaveLength(2);
    expect(apiOnly?.map((c) => c.packagePath)).toEqual(["apps/api", "apps/api"]);
    expect(apiOnly?.[0]?.cwd).toBe("/repo/apps/api");

    // Root file change falls back to undefined (full repo verification)
    expect(
      resolveScopedVerificationCommands("/repo", profile, [
        "apps/api/src/index.ts",
        "package.json",
      ]),
    ).toBeUndefined();

    // --all-packages opt-out falls back to undefined
    expect(
      resolveScopedVerificationCommands("/repo", profile, ["apps/api/src/index.ts"], {
        allPackages: true,
      }),
    ).toBeUndefined();
  });
});
