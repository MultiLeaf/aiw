import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  buildRepoMap,
  computeBlastRadius,
  extractFileSymbols,
  formatRepoMap,
  isMappableCodeFile,
  parseRepoMap,
  queryRepoMap,
  serializeRepoMap,
} from "./repo-map.js";
import { scanProject } from "./scanner.js";

describe("structural repo map", () => {
  it("filters mappable code files and excludes tests and .aiw paths by default", () => {
    expect(isMappableCodeFile("src/auth/login.ts")).toBe(true);
    expect(isMappableCodeFile("pkg/service.py")).toBe(true);
    expect(isMappableCodeFile("cmd/server.go")).toBe(true);
    expect(isMappableCodeFile("crates/core/lib.rs")).toBe(true);
    expect(isMappableCodeFile("README.md")).toBe(false);
    expect(isMappableCodeFile(".aiw/repo-map.yml")).toBe(false);
    expect(isMappableCodeFile("src/auth/login.test.ts")).toBe(false);
    expect(isMappableCodeFile("tests/e2e/app.ts")).toBe(false);
    expect(isMappableCodeFile("src/auth/login.test.ts", true)).toBe(true);
  });

  it("extracts exported symbols across TS/JS, Python, Go, and Rust and caps at 16", () => {
    const tsCode = [
      "export async function createSession() {}",
      "export class SessionStore {}",
      "export interface SessionConfig {}",
      "export type SessionId = string;",
      "export enum SessionState { Open }",
      "export const DEFAULT_TTL = 60;",
      "function internalHelper() {}",
    ].join("\n");
    expect(extractFileSymbols("src/session.ts", tsCode)).toEqual([
      "fn createSession",
      "class SessionStore",
      "iface SessionConfig",
      "type SessionId",
      "enum SessionState",
      "const DEFAULT_TTL",
    ]);

    const manyExports = Array.from({ length: 24 }, (_, i) => `export function fn${i}() {}`).join(
      "\n",
    );
    expect(extractFileSymbols("src/many.ts", manyExports)).toHaveLength(16);

    const pyCode = [
      "def public_handler(x):",
      "    return x",
      "async def fetch_token():",
      "    pass",
      "def _private_helper():",
      "    pass",
      "class AuthClient:",
      "    pass",
      "class _Internal:",
      "    pass",
    ].join("\n");
    expect(extractFileSymbols("app/auth.py", pyCode)).toEqual([
      "fn public_handler",
      "fn fetch_token",
      "class AuthClient",
    ]);

    const goCode = [
      "package auth",
      "type TokenService struct {}",
      "type internalCfg struct {}",
      "func NewTokenService() *TokenService { return nil }",
      "func (s *TokenService) Verify(tok string) bool { return true }",
      "func helper() {}",
    ].join("\n");
    expect(extractFileSymbols("pkg/auth.go", goCode)).toEqual([
      "fn NewTokenService",
      "fn Verify",
      "type TokenService",
    ]);

    const rsCode = [
      "pub async fn connect() {}",
      "pub(crate) struct Pool {}",
      "pub enum PoolError { Closed }",
      "pub trait Executor {}",
      "pub type Result<T> = std::result::Result<T, PoolError>;",
      "fn private_fn() {}",
    ].join("\n");
    expect(extractFileSymbols("src/pool.rs", rsCode)).toEqual([
      "fn connect",
      "struct Pool",
      "enum PoolError",
      "trait Executor",
      "type Result",
    ]);
  });

  it("builds a cross-module dependency graph, computes blast radius, and round-trips YAML", async () => {
    const files: Record<string, string> = {
      "src/core/token.ts": "export function signToken() { return 'ok'; }\n",
      "src/auth/index.ts":
        "import { signToken } from '../core/token.js';\nexport function login() { return signToken(); }\n",
      "src/api/routes.ts": "import { login } from '../auth';\nexport const ROUTES = [login];\n",
      "src/billing/charge.ts":
        "import { signToken } from '../core/token.js';\nexport function charge() { return signToken(); }\n",
      "src/core/token.test.ts": "import { signToken } from './token.js';\nsignToken();\n",
      "packages/shared/utils.py": "def normalize():\n    return ''\n",
      "packages/worker/job.py":
        "from ..shared.utils import normalize\ndef run():\n    return normalize()\n",
    };

    const map = await buildRepoMap(Object.keys(files), (file) => files[file]);
    expect(map.schema).toBe(1);
    expect(map.fileCount).toBe(6);

    const coreMod = map.modules.find((m) => m.module === "src/core");
    expect(coreMod).toMatchObject({
      module: "src/core",
      files: 1,
      exportsCount: 1,
      dependsOn: [],
      dependedOnBy: ["src/auth", "src/billing"],
    });

    const authMod = map.modules.find((m) => m.module === "src/auth");
    expect(authMod?.dependsOn).toEqual(["src/core"]);
    expect(authMod?.dependedOnBy).toEqual(["src/api"]);

    const pyWorker = map.modules.find((m) => m.module === "packages/worker");
    expect(pyWorker?.dependsOn).toEqual(["packages/shared"]);

    const blast = computeBlastRadius(map, ["src/core/token.ts"]);
    expect(blast.directModules).toEqual(["src/core"]);
    expect(blast.dependentModules).toEqual(["src/auth", "src/billing"]);
    expect(blast.dependentFiles).toEqual(["src/auth/index.ts", "src/billing/charge.ts"]);
    expect(blast.summary).toContain("depended on by 2 module(s)");

    const isolatedBlast = computeBlastRadius(map, ["src/api/routes.ts"]);
    expect(isolatedBlast.dependentModules).toEqual([]);
    expect(isolatedBlast.dependentFiles).toEqual([]);
    expect(isolatedBlast.summary).toContain("0 external dependent modules");

    const reparsed = parseRepoMap(serializeRepoMap(map));
    expect(reparsed).toEqual(map);
    expect(() => parseRepoMap("schema: 2\n")).toThrow("Invalid repo map schema");
  });

  it("queries with --focus, --path, --query, and enforces --budget truncation", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) {
      files[`src/mod${i}/service.ts`] =
        `export function runService${i}() {}\nexport class Handler${i} {}\n`;
    }
    files["src/auth/login.ts"] =
      "import { runService0 } from '../mod0/service.js';\nexport function authenticateUser() { return runService0(); }\n";

    const map = await buildRepoMap(Object.keys(files), (file) => files[file]);

    const focused = queryRepoMap(map, { focus: "src/auth/login.ts" });
    expect(focused.focusModules).toEqual(["src/auth"]);
    expect(focused.matchedFiles.map((f) => f.path)).toEqual([
      "src/auth/login.ts",
      "src/mod0/service.ts",
    ]);

    const pathFiltered = queryRepoMap(map, { pathFilter: "src/mod1" });
    expect(pathFiltered.matchedFiles.map((f) => f.path)).toEqual(["src/mod1/service.ts"]);

    const queried = queryRepoMap(map, { query: "authenticateUser" });
    expect(queried.matchedFiles[0]?.path).toBe("src/auth/login.ts");

    const tight = queryRepoMap(map, { budgetChars: 450 });
    expect(tight.truncated).toBe(true);
    expect(tight.matchedFiles.length).toBeLessThan(map.fileCount);

    const formatted = formatRepoMap(focused);
    expect(formatted).toContain("Structural Repo Map");
    expect(formatted).toContain("Focus: src/auth");
    expect(formatted).toContain("src/auth/login.ts: fn authenticateUser");
  });

  it("extracts and graphs the entire ai-workflow repository in well under 200ms", async () => {
    const root = process.cwd();
    const scanned = await scanProject(root);
    const codeFiles = scanned.files.filter((file) => isMappableCodeFile(file));
    const contents = new Map<string, string>();
    await Promise.all(
      codeFiles.map(async (file) => {
        try {
          contents.set(file, await readFile(join(root, file), "utf8"));
        } catch {
          // Skip unreadable files.
        }
      }),
    );

    const start = performance.now();
    const map = await buildRepoMap(codeFiles, (file) => contents.get(file));
    const elapsedMs = performance.now() - start;

    expect(map.fileCount).toBeGreaterThan(50);
    expect(map.moduleCount).toBeGreaterThan(5);
    expect(elapsedMs).toBeLessThan(200);
  });
});
