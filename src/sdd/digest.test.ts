import { describe, expect, it } from "vitest";
import type { FileSystem } from "../core/types.js";
import {
  buildStageDigestContext,
  digestPath,
  extractDigest,
  parseDigest,
  serializeDigest,
} from "./digest.js";
import { stageFingerprint } from "./human-approval.js";

function memoryFs(files: Record<string, string>): FileSystem {
  const store = { ...files };
  return {
    exists: (path: string): boolean => path in store,
    read: (path: string): string => store[path] ?? "",
    write: (path: string, content: string): void => {
      store[path] = content;
    },
    mkdir: (): void => {},
  };
}

const SPEC =
  "# Requirements\n\n## Requirements\n\n### REQ-001: Signed tokens\n\n- **Acceptance criteria:**\n  - Given a user\n  - When a token is issued\n  - Then it verifies\n\n### REQ-002: Revocation\n\n- **Acceptance criteria:**\n  - Given a revoked token\n  - When verified\n  - Then rejected\n";

describe("digest extraction", () => {
  it("extracts ids, criteria count and decision deterministically", () => {
    const digest = extractDigest("specification", SPEC, "sha256-abc");
    expect(digest.requirementIds).toEqual(["REQ-001", "REQ-002"]);
    expect(digest.criteriaCount).toBe(2);
    expect(digest.title).toBe("Requirements");
    expect(serializeDigest(digest)).toContain("requirementIds: [REQ-001, REQ-002]");
    expect(parseDigest(serializeDigest(digest), "specification")).toEqual(digest);
  });

  it("captures plan task ids and decision lines", () => {
    const plan =
      "# Plan\n\n- [ ] TASK-001: a\n- [ ] TASK-002: b\n\n## Decision\nShip behind a flag.\n";
    const digest = extractDigest("plan", plan, "sha256-x");
    expect(digest.taskIds).toEqual(["TASK-001", "TASK-002"]);
    expect(digest.decision).toBe("Ship behind a flag.");
  });

  it("builds auto-injectable upstream digest context with freshness detection and truncation", () => {
    const specFp = stageFingerprint(SPEC);
    const adrContent = "# ADR-101: Token format\n\n## Decision\nUse HMAC-SHA256.\n";
    const adrFp = stageFingerprint(adrContent);
    const fs = memoryFs({
      ".aiw/generated/spec.md": SPEC,
      ".aiw/generated/adr.md": `${adrContent}\nEdited after approval\n`,
      [digestPath(".aiw", "specification")]: serializeDigest(
        extractDigest("specification", SPEC, specFp),
      ),
      [digestPath(".aiw", "technical-design")]: serializeDigest(
        extractDigest("technical-design", adrContent, adrFp),
      ),
    });

    const ctx = buildStageDigestContext(
      ".aiw",
      fs,
      ["brainstorming", "specification", "technical-design"],
      (stage) =>
        stage === "specification"
          ? ".aiw/generated/spec.md"
          : stage === "technical-design"
            ? ".aiw/generated/adr.md"
            : undefined,
    );

    expect(ctx).toBeDefined();
    expect(ctx?.count).toBe(2);
    expect(ctx?.staleCount).toBe(1);
    expect(ctx?.stages).toEqual(["specification", "technical-design"]);
    expect(ctx?.markdown).toContain("## Upstream Stage Digests");
    expect(ctx?.markdown).toContain("REQ-001, REQ-002");
    expect(ctx?.markdown).toContain("digest(technical-design): STALE");
    expect(ctx?.inline).toContain("specification(REQ-001,REQ-002; criteria=2)");
    expect(ctx?.inline).toContain("technical-design(STALE)");

    const capped = buildStageDigestContext(
      ".aiw",
      fs,
      ["specification", "technical-design"],
      undefined,
      48,
    );
    expect(capped?.inline.length).toBeLessThanOrEqual(48);
    expect(capped?.inline.endsWith("...")).toBe(true);

    const empty = buildStageDigestContext(".aiw", memoryFs({}), ["specification"]);
    expect(empty).toBeUndefined();
  });
});
