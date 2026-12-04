import { describe, expect, it } from "vitest";
import { extractDigest, parseDigest, serializeDigest } from "./digest.js";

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
});
