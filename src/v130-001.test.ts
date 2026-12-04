import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDashboardModel, renderDashboard, startDashboard } from "./dashboard.js";
import { nodeFileSystem } from "./files.js";
import { memoryFileSystem } from "./fixtures/plugin-files.js";
import { runCommand } from "./workflow.js";

const run = (args: string[], dir: string): ReturnType<typeof runCommand> =>
  runCommand(args, dir, nodeFileSystem);

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-v130-001-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "interactive-ui-demo",
        version: "1.0.0",
        scripts: { test: "vitest run", lint: "eslint ." },
        devDependencies: { typescript: "^5.0.0", vitest: "^3.0.0", eslint: "^9.0.0" },
      },
      null,
      2,
    ),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("V130-001: interactive local dashboard", () => {
  it("enforces session CSRF tokens, same-origin checks, and strict CSP on interactive endpoints", async () => {
    const fs = memoryFileSystem({
      "/project/.aiw/manifest.yml": "schema: 1\nproject:\n  name: demo\ntarget:\n  active: codex\n",
    });
    const execute = vi.fn(async () => ({ exitCode: 0, output: "ok" }));
    const dashboard = await startDashboard("/project", fs, execute);
    try {
      expect(dashboard.csrfToken).toMatch(/^[a-f0-9]{64}$/);

      // GET never executes commands and keeps strict script-less CSP.
      const page = await fetch(dashboard.url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(page.headers.get("content-security-policy")).not.toContain("script-src");
      const html = await page.text();
      expect(html).toContain('action="/sync/preview"');
      expect(html).toContain(`name="csrf" value="${dashboard.csrfToken}"`);

      // Missing CSRF token -> 400 (incomplete fields)
      const missingCsrf = await fetch(`${dashboard.url}/workflow/approve`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "stage=specification",
        redirect: "manual",
      });
      expect(missingCsrf.status).toBe(400);

      // Wrong CSRF token -> 403
      const wrongCsrf = await fetch(`${dashboard.url}/workflow/approve`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: "0".repeat(64), stage: "specification" }),
        redirect: "manual",
      });
      expect(wrongCsrf.status).toBe(403);
      expect(await wrongCsrf.text()).toContain("session token is invalid");

      // Cross-origin POST -> 400
      const crossOrigin = await fetch(`${dashboard.url}/sync/preview`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken }),
        redirect: "manual",
      });
      expect(crossOrigin.status).toBe(400);

      // Invalid stage -> 400
      const invalidStage = await fetch(`${dashboard.url}/workflow/gate`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, stage: "not-a-stage" }),
        redirect: "manual",
      });
      expect(invalidStage.status).toBe(400);

      // Empty or multiline reject reason -> 400
      const emptyReason = await fetch(`${dashboard.url}/workflow/reject`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: dashboard.csrfToken,
          stage: "specification",
          reason: "   ",
        }),
        redirect: "manual",
      });
      expect(emptyReason.status).toBe(400);

      const multilineReason = await fetch(`${dashboard.url}/workflow/reject`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: dashboard.csrfToken,
          stage: "specification",
          reason: "line1\nline2",
        }),
        redirect: "manual",
      });
      expect(multilineReason.status).toBe(400);

      expect(execute).not.toHaveBeenCalled();
    } finally {
      await dashboard.close();
    }
  });

  it("supports end-to-end artifact inspection, gate execution, rejection, and approval against real workflow state", async () => {
    const dir = createTempProject();
    expect((await run(["install", "--target=codex"], dir)).exitCode).toBe(0);
    expect(
      (
        await run(
          [
            "task",
            "start",
            "--ticket=UI-101",
            "--title=Interactive dashboard flow",
            "--skip=brainstorming,product-requirements",
            "--skip-reason=Ticket already specifies requirements",
          ],
          dir,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (await run(["spec", "--ticket=UI-101", "--title=Interactive dashboard flow"], dir)).exitCode,
    ).toBe(0);

    // Populate specification with valid Given/When/Then acceptance criteria so quality gate passes.
    const modelBefore = buildDashboardModel(dir, nodeFileSystem);
    const specStage = modelBefore.workflow?.stages.find((s) => s.stage === "specification");
    expect(specStage?.artifactState).toBe("present");
    const specFile = join(dir, specStage!.artifactPath);
    writeFileSync(
      specFile,
      [
        "# Specification: Interactive dashboard flow",
        "",
        "- Ticket: UI-101",
        "",
        "## Goals",
        "- Let reviewers inspect artifacts and approve or reject gates locally.",
        "",
        "## Requirements",
        "- REQ-001: Given an active workflow with a pending stage, when the reviewer clicks Approve with a valid session token, then the approval ledger records the approval.",
        "- REQ-002: Given an invalid CSRF token, when a POST action is sent, then the server rejects it with HTTP 403.",
        "",
        "## Acceptance Criteria",
        "- Given a passing quality gate, when Approve is submitted, then the stage transitions to approved.",
        "- Given human feedback, when Reject is submitted, then the stage transitions to rejected with the feedback stored.",
        "",
        "## Out of Scope",
        "- Remote multi-user authentication.",
        "",
      ].join("\n"),
    );

    const dashboard = await startDashboard(dir, nodeFileSystem, (args) => run(args, dir));
    try {
      // 1. Inspect artifact via JSON API and inline HTML preview.
      const artifactRes = await fetch(`${dashboard.url}/api/artifact?stage=specification`);
      expect(artifactRes.status).toBe(200);
      const artifactJson = (await artifactRes.json()) as {
        exists: boolean;
        stage: string;
        path: string;
        content: string;
        truncated: boolean;
      };
      expect(artifactJson.exists).toBe(true);
      expect(artifactJson.stage).toBe("specification");
      expect(artifactJson.content).toContain("REQ-001");
      expect(artifactJson.truncated).toBe(false);

      const missingArtifactRes = await fetch(`${dashboard.url}/api/artifact?stage=plan`);
      expect(missingArtifactRes.status).toBe(404);

      const badStageRes = await fetch(`${dashboard.url}/api/artifact?stage=invalid`);
      expect(badStageRes.status).toBe(400);

      const initialHtml = await (await fetch(dashboard.url)).text();
      expect(initialHtml).toContain("Inspect artifact");
      expect(initialHtml).toContain("REQ-001");
      expect(initialHtml).toContain('action="/workflow/gate"');

      // 2. Run quality gate via interactive POST /workflow/gate.
      const gateRes = await fetch(`${dashboard.url}/workflow/gate`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, stage: "specification" }),
        redirect: "manual",
      });
      expect(gateRes.status).toBe(303);

      const pendingHtml = await (await fetch(dashboard.url)).text();
      expect(pendingHtml).toContain("pending-human");
      expect(pendingHtml).toContain('action="/workflow/approve"');
      expect(pendingHtml).toContain('action="/workflow/reject"');

      // 3. Reject with feedback via POST /workflow/reject.
      const rejectRes = await fetch(`${dashboard.url}/workflow/reject`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: dashboard.csrfToken,
          stage: "specification",
          reason: "Clarify empty-state behavior",
        }),
        redirect: "manual",
      });
      expect(rejectRes.status).toBe(303);

      const afterReject = buildDashboardModel(dir, nodeFileSystem);
      const rejectedStage = afterReject.workflow?.stages.find((s) => s.stage === "specification");
      expect(rejectedStage?.status).toBe("rejected");
      expect(rejectedStage?.rejectionCount).toBe(1);

      // 4. Re-run gate, then approve via POST /workflow/approve.
      const regateRes = await fetch(`${dashboard.url}/workflow/gate`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, stage: "specification" }),
        redirect: "manual",
      });
      expect(regateRes.status).toBe(303);

      const approveRes = await fetch(`${dashboard.url}/workflow/approve`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, stage: "specification" }),
        redirect: "manual",
      });
      expect(approveRes.status).toBe(303);

      const afterApprove = buildDashboardModel(dir, nodeFileSystem);
      const approvedStage = afterApprove.workflow?.stages.find((s) => s.stage === "specification");
      expect(approvedStage?.status).toBe("approved");
    } finally {
      await dashboard.close();
    }
  });

  it("supports live sync --preview review and fingerprint-verified sync apply", async () => {
    const dir = createTempProject();
    expect((await run(["install", "--target=codex"], dir)).exitCode).toBe(0);
    expect((await run(["scan"], dir)).exitCode).toBe(0);
    expect((await run(["recommend", "--select=tdd-development"], dir)).exitCode).toBe(0);

    const dashboard = await startDashboard(dir, nodeFileSystem, (args) => run(args, dir));
    try {
      // Initially no preview cached.
      const beforeRes = await fetch(`${dashboard.url}/api/sync-preview`);
      expect(beforeRes.status).toBe(200);
      expect(await beforeRes.json()).toEqual({ available: false });

      // Trigger POST /sync/preview -> 303 redirect and populated preview state.
      const previewRes = await fetch(`${dashboard.url}/sync/preview`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken }),
        redirect: "manual",
      });
      expect(previewRes.status).toBe(303);

      const previewJson = (await (await fetch(`${dashboard.url}/api/sync-preview`)).json()) as {
        available: boolean;
        preview?: {
          target: string;
          fingerprint: string;
          changes: { path: string; action: string }[];
          conflicts: string[];
        };
      };
      expect(previewJson.available).toBe(true);
      expect(previewJson.preview?.target).toBe("codex");
      expect(previewJson.preview?.fingerprint).toMatch(/^sha256-[a-f0-9]{64}$/);
      expect(previewJson.preview?.changes.length).toBeGreaterThan(0);
      expect(previewJson.preview?.conflicts).toEqual([]);

      const previewHtml = await (await fetch(dashboard.url)).text();
      expect(previewHtml).toContain("Apply sync plan");
      expect(previewHtml).toContain(previewJson.preview!.changes[0].path);

      // Invalid fingerprint -> 400
      const badFpRes = await fetch(`${dashboard.url}/sync/apply`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, fingerprint: "not-a-sha256" }),
        redirect: "manual",
      });
      expect(badFpRes.status).toBe(400);

      // Apply sync plan with exact fingerprint -> 303 and clears cached preview.
      const applyRes = await fetch(`${dashboard.url}/sync/apply`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: dashboard.csrfToken,
          fingerprint: previewJson.preview!.fingerprint,
        }),
        redirect: "manual",
      });
      expect(applyRes.status).toBe(303);

      const afterApply = await (await fetch(`${dashboard.url}/api/sync-preview`)).json();
      expect(afterApply).toEqual({ available: false });

      // Follow-up preview shows 0 remaining changes.
      const rePreview = await fetch(`${dashboard.url}/sync/preview`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken }),
        redirect: "manual",
      });
      expect(rePreview.status).toBe(303);
      const cleanJson = (await (await fetch(`${dashboard.url}/api/sync-preview`)).json()) as {
        available: boolean;
        preview?: { changes: unknown[]; conflicts: unknown[] };
      };
      expect(cleanJson.preview?.changes).toEqual([]);
      expect(cleanJson.preview?.conflicts).toEqual([]);
    } finally {
      await dashboard.close();
    }
  });

  it("escapes artifact previews and sync conflict paths safely in HTML", () => {
    const html = renderDashboard(
      {
        project: "safe-ui",
        target: "codex",
        facts: [],
        recommendations: [],
        traceability: [],
        workflow: {
          workflowId: "wf-1",
          status: "active",
          process: "feature",
          lane: "full",
          escalatedFromLight: false,
          resolvedStages: 0,
          totalStages: 1,
          historicalCheckpoints: 0,
          nextAction: "Approve specification",
          stages: [
            {
              stage: "specification",
              status: "pending-human",
              qualityGate: "passed",
              artifactPath: ".aiw/generated/specs/wf-1/specification.md",
              artifactState: "present",
            },
          ],
          artifacts: {
            specification: {
              path: ".aiw/generated/specs/wf-1/specification.md",
              preview: "<img src=x onerror=alert(1)>",
              truncated: false,
              bytes: 27,
            },
          },
        },
      },
      "",
      {
        csrfToken: "a".repeat(64),
        syncPreview: {
          target: "codex",
          fingerprint: `sha256-${"b".repeat(64)}`,
          selected: ["tdd-development"],
          changes: [],
          preservedCount: 1,
          conflicts: ["<script>alert(2)</script>"],
          externalPending: [],
          generatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    );
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<script>alert(2)</script>");
    expect(html).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
    expect(html).not.toContain("Apply sync plan");
  });
});
