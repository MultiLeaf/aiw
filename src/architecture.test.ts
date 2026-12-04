import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT_ALLOWED_SOURCE_FILES = new Set([
  "cli.ts",
  "contracts.ts",
  "mcp.ts",
  "orchestration.ts",
  "plugin-sdk.ts",
  "services.ts",
  "workflow.ts",
]);

const ROOT_ALLOWED_TEST_FILES = new Set([
  "architecture.test.ts",
  "contracts.test.ts",
  "services.test.ts",
]);

const DOMAIN_DIRS = [
  "adapters",
  "context",
  "eval",
  "intelligence",
  "models",
  "observability",
  "orchestration",
  "packages",
  "sdd",
] as const;

const DELIVERY_PREFIXES = ["commands/", "mcp/", "ui/"];
const DELIVERY_ROOT_FILES = new Set(["cli.js", "workflow.js", "services.js", "mcp.js"]);

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function relativeImports(filePath: string): string[] {
  const content = readFileSync(filePath, "utf8");
  const matches: string[] = [];
  for (const match of content.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    if (match[1]) matches.push(match[1]);
  }
  return matches;
}

describe("source architecture boundaries", () => {
  it("keeps src/ root restricted to public entrypoints, shims, and root-level tests", () => {
    const entries = readdirSync("src", { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => entry.name)
      .sort();

    const unexpected = entries.filter(
      (name) => !ROOT_ALLOWED_SOURCE_FILES.has(name) && !ROOT_ALLOWED_TEST_FILES.has(name),
    );
    expect(unexpected).toEqual([]);
  });

  it("keeps src/core/ free of imports to domain modules or delivery layers", () => {
    const coreFiles = walkTsFiles("src/core").filter((file) => !file.endsWith(".test.ts"));
    const violations: string[] = [];

    for (const file of coreFiles) {
      const relFile = relative("src", file).split(sep).join("/");
      const dir = posix.dirname(relFile);
      for (const spec of relativeImports(file)) {
        const target = posix.normalize(posix.join(dir, spec));
        if (!target.startsWith("core/")) {
          violations.push(`${relFile} -> ${spec} (resolves to src/${target})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("prevents domain modules from importing delivery layers (commands, mcp, ui, cli, workflow, services)", () => {
    const violations: string[] = [];

    for (const domain of DOMAIN_DIRS) {
      const files = walkTsFiles(join("src", domain)).filter((file) => !file.endsWith(".test.ts"));
      for (const file of files) {
        const relFile = relative("src", file).split(sep).join("/");
        const dir = posix.dirname(relFile);
        for (const spec of relativeImports(file)) {
          const target = posix.normalize(posix.join(dir, spec));
          if (
            DELIVERY_PREFIXES.some((prefix) => target.startsWith(prefix)) ||
            DELIVERY_ROOT_FILES.has(target)
          ) {
            violations.push(`${relFile} -> ${spec} (resolves to src/${target})`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("enforces domain-named unit tests in src/ and dedicated integration tests under tests/integration/", () => {
    const srcTests = walkTsFiles("src").filter((file) => file.endsWith(".test.ts"));
    const integrationTests = walkTsFiles("tests").filter((file) => file.endsWith(".test.ts"));

    const misplacedIntegration = srcTests.filter((file) => file.endsWith(".integration.test.ts"));
    expect(misplacedIntegration).toEqual([]);

    const versionOrTicketNamed = [...srcTests, ...integrationTests].filter((file) =>
      /(?:^|\/)(?:v\d+-\d+|opp\d+-|flow-\d+)/i.test(file.split(sep).join("/")),
    );
    expect(versionOrTicketNamed).toEqual([]);
  });
});
