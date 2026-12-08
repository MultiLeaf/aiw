import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import { parseOrchestrationPlan } from "../../../src/orchestration/engine.js";

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd });
  execFileSync("git", ["add", "."], { cwd });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd });
}

describe("compact agent output mode and automatic stage digest injection", () => {
  it("supports --compact across status, next, gate, risk assess, and scope check with significant token reduction", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-compact-cli-"));
    try {
      await mkdir(join(cwd, "src/core"), { recursive: true });
      await mkdir(join(cwd, "src/auth"), { recursive: true });
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({ name: "compact-demo", version: "1.0.0" }, null, 2),
      );
      await writeFile(
        join(cwd, "src/core/util.ts"),
        "export function sum(a: number, b: number) { return a + b; }\n",
      );
      await writeFile(join(cwd, "src/core/util.test.ts"), "export const ok = true;\n");
      initGitRepo(cwd);

      const uninstalledCompact = await run(["status", "--compact"], cwd);
      expect(uninstalledCompact.exitCode).toBe(0);
      expect(uninstalledCompact.output).toBe("installed=false | cmd: aiw setup");

      expect((await run(["install", "--target=codex"], cwd)).exitCode).toBe(0);

      const idleCompact = await run(["status", "--compact"], cwd);
      expect(idleCompact.exitCode).toBe(0);
      expect(idleCompact.output).toContain("installed=true | target=codex | wf=none");

      expect(
        (
          await run(
            [
              "task",
              "start",
              "--ticket=FEAT-10",
              "--title=Add token refresh",
              "--skip=brainstorming,product-requirements",
              "--skip-reason=clear ticket",
            ],
            cwd,
          )
        ).exitCode,
      ).toBe(0);

      const verboseStatus = await run(["status"], cwd);
      const compactStatus = await run(["status", "--compact"], cwd);
      expect(compactStatus.exitCode).toBe(0);
      expect(compactStatus.output).toContain("lane=full");
      expect(compactStatus.output).toContain("ticket=FEAT-10");
      expect((compactStatus.output ?? "").length).toBeLessThan((verboseStatus.output ?? "").length);

      const compactTaskStatus = await run(["task", "status", "--compact"], cwd);
      expect(compactTaskStatus.exitCode).toBe(0);
      expect(compactTaskStatus.output).toContain("stages=");

      const compactWfStatus = await run(["workflow", "status", "--compact"], cwd);
      expect(compactWfStatus.exitCode).toBe(0);
      expect(compactWfStatus.output).toContain("stages=");

      const verboseNext = await run(["next"], cwd);
      const compactNext = await run(["next", "--compact"], cwd);
      expect(compactNext.exitCode).toBe(0);
      expect(compactNext.output).toContain("state=artifact-missing");
      expect(compactNext.output).toContain("stage=specification");
      expect(compactNext.output).toContain("cmd:");
      expect((compactNext.output ?? "").length).toBeLessThan((verboseNext.output ?? "").length);

      const specRes = await run(["spec", "--ticket=FEAT-10", "--title=Token Refresh"], cwd);
      expect(specRes.exitCode).toBe(0);
      const specPath = specRes.output?.replace("Specification artifact created: ", "").trim() ?? "";
      await writeFile(
        specPath,
        "# Token Refresh\n\n## Context\nRefresh expiring tokens.\n\n## Requirements\n\n### REQ-001: Refresh flow\n\n- **Description:** Refresh valid sessions.\n- **Acceptance criteria:**\n  - Given a valid refresh token\n  - When refresh is called\n  - Then a new access token is issued\n\n## Non-functional Requirements\n\n- Latency under 100ms.\n\n## Constraints\n\n- Zero breaking API changes.\n\n## Open Questions\n\n- None.\n",
      );

      const observeCompact = await run(["gate", "specification", "--observe", "--compact"], cwd);
      expect(observeCompact.exitCode).toBe(0);
      expect(observeCompact.output).toContain("gate=specification | mode=observe | result=pass");

      const gateCompact = await run(["gate", "specification", "--compact"], cwd);
      expect(gateCompact.exitCode).toBe(0);
      expect(gateCompact.output).toContain("gate=specification | result=pass | approval=required");
      expect(gateCompact.output).toContain("cmd: aiw approve specification");

      await writeFile(
        join(cwd, "src/auth/token.ts"),
        "export function signToken(id: string) { return `tok_${id}`; }\n",
      );
      await writeFile(
        join(cwd, "src/core/util.ts"),
        "export function sum(a: number, b: number) { return a + b + 1; }\n",
      );
      const verboseRisk = await run(["risk", "assess"], cwd);
      const compactRisk = await run(["risk", "assess", "--compact"], cwd);
      expect(compactRisk.exitCode).toBe(0);
      expect(compactRisk.output).toContain("risk=high");
      expect(compactRisk.output).toContain("paths=");
      expect((compactRisk.output ?? "").length).toBeLessThan((verboseRisk.output ?? "").length);

      const verboseScope = await run(
        ["scope", "check", "--phase=pre-edit", "--files=src/core/util.ts"],
        cwd,
      );
      const compactScope = await run(
        ["scope", "check", "--phase=pre-edit", "--files=src/core/util.ts", "--compact"],
        cwd,
      );
      expect(compactScope.exitCode).toBe(0);
      expect(compactScope.output).toContain("scope=pre-edit | zone=green | action=stay");
      expect((compactScope.output ?? "").length).toBeLessThan((verboseScope.output ?? "").length);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("auto-injects upstream stage digests into downstream scaffolds, orchestration subagent briefs, and scope-assessor briefs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-auto-digests-"));
    try {
      await mkdir(join(cwd, "src/auth"), { recursive: true });
      await mkdir(join(cwd, "src/api"), { recursive: true });
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({ name: "digest-demo", version: "1.0.0" }, null, 2),
      );
      await writeFile(join(cwd, "src/auth/token.ts"), "export function sign() { return 'ok'; }\n");
      await writeFile(join(cwd, "src/api/routes.ts"), "export const routes = [];\n");

      expect((await run(["install", "--target=codex"], cwd)).exitCode).toBe(0);
      expect(
        (
          await run(
            [
              "task",
              "start",
              "--ticket=FEAT-20",
              "--title=Signed token flow",
              "--skip=brainstorming,product-requirements",
              "--skip-reason=ticket specifies requirements",
            ],
            cwd,
          )
        ).exitCode,
      ).toBe(0);

      const specRes = await run(["spec", "--ticket=FEAT-20", "--title=Signed Token Spec"], cwd);
      const specPath = specRes.output?.replace("Specification artifact created: ", "").trim() ?? "";
      await writeFile(
        specPath,
        "# Signed Token Spec\n\n## Context\nSigned session tokens.\n\n## Requirements\n\n### REQ-001: Issue signed token\n\n- **Description:** Issue HMAC tokens.\n- **Acceptance criteria:**\n  - Given valid credentials\n  - When login succeeds\n  - Then a signed token is returned\n\n### REQ-002: Reject expired token\n\n- **Description:** Reject expired tokens.\n- **Acceptance criteria:**\n  - Given an expired token\n  - When verified\n  - Then access is denied\n\n## Non-functional Requirements\n\n- Deterministic verification.\n\n## Constraints\n\n- Zero external runtime deps.\n\n## Open Questions\n\n- None.\n",
      );
      expect((await run(["gate", "specification"], cwd)).exitCode).toBe(0);
      expect((await run(["approve", "specification"], cwd)).exitCode).toBe(0);
      expect(
        (await run(["skip", "technical-design", "--reason=straightforward token helper"], cwd))
          .exitCode,
      ).toBe(0);

      // 1. Plan scaffold auto-injects upstream specification digest
      const planWithDigests = await run(["plan", "--title=Signed Token Plan", "--no-map"], cwd);
      expect(planWithDigests.exitCode).toBe(0);
      const planPath =
        planWithDigests.output?.replace("Implementation plan created: ", "").trim() ?? "";
      const planText = await readFile(planPath, "utf8");
      expect(planText).toContain(
        "## Upstream Stage Digests (Auto-Injected — Read Full Artifacts Only on Demand)",
      );
      expect(planText).toContain("digest(specification):");
      expect(planText).toContain("REQ-001, REQ-002");

      // Opt-out via --no-digests
      const planNoDigests = await run(
        ["plan", "--title=No Digest Plan", "--no-map", "--no-digests"],
        cwd,
      );
      expect(planNoDigests.exitCode).toBe(0);
      const planNoDigestText = await readFile(planPath, "utf8");
      expect(planNoDigestText).not.toContain("## Upstream Stage Digests");

      // Restore a task plan so we can test `orchestrate --from-plan`
      await writeFile(
        planPath,
        "# Signed Token Plan\n\n## Tasks\n\n- [ ] TASK-001: Implement token signer\n  - Requirement: REQ-001\n  - Code: src/auth/token.ts\n  - Tests: src/auth/token.test.ts\n  - Validation: npm test\n",
      );

      // 2. Orchestration subagent briefs auto-inject compact upstream digests
      const orchWithDigests = await run(["orchestrate", "--from-plan"], cwd);
      expect(orchWithDigests.exitCode).toBe(0);
      const parsedOrch = parseOrchestrationPlan(orchWithDigests.output ?? "");
      expect(parsedOrch.tasks[0]?.prompt).toContain(
        "Upstream digests: specification(REQ-001,REQ-002; criteria=2)",
      );

      const orchNoDigests = await run(["orchestrate", "--from-plan", "--no-digests"], cwd);
      expect(orchNoDigests.exitCode).toBe(0);
      const parsedOrchNoDigests = parseOrchestrationPlan(orchNoDigests.output ?? "");
      expect(parsedOrchNoDigests.tasks[0]?.prompt).not.toContain("Upstream digests:");

      // 3. Gray-zone scope-assessor subagent brief auto-injects upstream digests
      const grayScope = await run(
        [
          "scope",
          "check",
          "--phase=pre-edit",
          "--files=src/orders/cart.ts,src/catalog/item.ts,src/catalog/filter.ts",
          "--no-decision",
          "--json",
        ],
        cwd,
      );
      expect(grayScope.exitCode).toBe(0);
      const parsedScope = JSON.parse(grayScope.output ?? "{}") as {
        action: string;
        upstreamDigests?: string[];
        fastAssessor?: { prompt: string };
      };
      expect(parsedScope.action).toBe("delegate_fast_assessor");
      expect(parsedScope.upstreamDigests).toEqual(["specification"]);
      expect(parsedScope.fastAssessor?.prompt).toContain(
        "Upstream digests: specification(REQ-001,REQ-002; criteria=2)",
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
