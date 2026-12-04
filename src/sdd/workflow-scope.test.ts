import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { branchToScopeKey, detectWorkflowScope } from "./workflow-scope.js";

describe("workflow scope resolution", () => {
  it("sanitizes branch names into safe scope keys and returns undefined outside Git repos", async () => {
    expect(branchToScopeKey("feat/auth/oauth")).toBe("feat--auth--oauth");
    expect(branchToScopeKey("aiw/plan-1/TASK-001")).toBe("aiw--plan-1--TASK-001");
    expect(branchToScopeKey("../escape/branch")).not.toContain("..");
    expect(branchToScopeKey("...")).toMatch(/^scope-[0-9a-f]{12}$/);

    const nonGit = await mkdtemp(join(tmpdir(), "aiw-scope-nogit-"));
    try {
      expect(detectWorkflowScope(nonGit)).toBeUndefined();
    } finally {
      await rm(nonGit, { recursive: true, force: true });
    }
  });
});
