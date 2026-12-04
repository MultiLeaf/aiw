import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../core/files.js";
import { extractStandards } from "./standards.js";

describe("standards extraction", () => {
  it("extracts testing, error-handling and naming standards with evidence", () => {
    const root = mkdtempSync(join(tmpdir(), "aiw-std-"));
    mkdirSync(join(root, "src", "auth"), { recursive: true });
    writeFileSync(
      join(root, "src", "auth", "token-service.ts"),
      "export class TokenError extends Error {}\nexport class AuthError extends Error {}\n",
    );
    writeFileSync(join(root, "src", "auth", "token-service.test.ts"), "test();\n");
    const documents = extractStandards(root, nodeFileSystem);
    const byTopic = new Map(documents.map((document) => [document.topic, document]));
    const testing = byTopic.get("testing")!;
    expect(testing.status).toBe("inferred");
    expect(testing.statements[0].convention).toContain("beside the sources");
    const errors = byTopic.get("error-handling")!;
    expect(errors.statements[0].occurrences).toBe(2);
    expect(errors.statements[0].evidence[0].path).toContain("token-service.ts");
    expect(errors.statements[0].evidence[0].line).toBe(1);
    const naming = byTopic.get("naming")!;
    expect(naming.statements[0].convention).toContain("kebab-case");
  });
});
