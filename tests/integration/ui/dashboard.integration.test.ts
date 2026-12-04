import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run as runCli } from "../../../src/cli.js";
import { buildDashboardModel, renderDashboard, startDashboard } from "../../../src/ui/dashboard.js";
import { nodeFileSystem } from "../../../src/core/files.js";
import {
  buildSemanticIndex,
  DEFAULT_SEMANTIC_CONFIG,
  SEMANTIC_INDEX_PATH,
  serializeSemanticIndex,
} from "../../../src/models/semantic.js";
import { TELEMETRY_BUFFER_FILE } from "../../../src/observability/telemetry.js";
import { runCommand } from "../../../src/workflow.js";

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-dash-int-"));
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

const run = (args: string[], dir: string): ReturnType<typeof runCommand> =>
  runCommand(args, dir, nodeFileSystem);

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("local dashboard hydration and interactive workflow/sync integration", () => {
  it("hydrates workflows, usage sidecar, telemetry, hooks, MCP, semantic index, and profile via domain parsers", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-dash-hydrate-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
      execFileSync("git", ["config", "user.email", "t@e.c"], { cwd });
      execFileSync("git", ["config", "user.name", "Test"], { cwd });
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({
          name: "renewed-app",
          scripts: { test: "vitest run", lint: "eslint ." },
          devDependencies: { typescript: "^5.0.0", vitest: "^4.0.0", eslint: "^9.0.0" },
        }),
      );
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "src/index.ts"), "export const app = 1;\n");
      execFileSync("git", ["add", "."], { cwd });
      execFileSync("git", ["commit", "-qm", "init"], { cwd });

      await runCli(["install", "--target=claude"], cwd);
      await runCli(["scan"], cwd);
      await runCli(["recommend"], cwd);

      execFileSync("git", ["checkout", "-qb", "feat/ui"], { cwd });
      await runCli(
        [
          "task",
          "start",
          "--ticket=UI-10",
          "--title=Dashboard renewal",
          "--skip=brainstorming",
          "--skip-reason=clear",
        ],
        cwd,
      );
      execFileSync("git", ["checkout", "-qb", "feat/other"], { cwd });
      await runCli(
        ["task", "start", "--lane=light", "--lane-reason=tiny tweak", "--ticket=UI-11"],
        cwd,
      );
      execFileSync("git", ["checkout", "-q", "feat/ui"], { cwd });

      await runCli(
        [
          "usage",
          "record",
          "--command=implementation",
          "--model=claude-sonnet-4",
          "--workflow=UI-10",
          "--cache-read=2000",
          "--fresh-input=500",
          "--output=300",
        ],
        cwd,
      );

      await writeFile(
        join(cwd, ".aiw", TELEMETRY_BUFFER_FILE),
        [
          JSON.stringify({ schema: 1, command: "status", outcome: "success", durationMs: 12 }),
          JSON.stringify({
            schema: 1,
            command: "gate",
            outcome: "failure",
            durationMs: 45,
            reasonCode: "gate_evidence_missing",
          }),
        ].join("\n") + "\n",
      );

      await runCli(["mcp", "install", "--target=claude"], cwd);
      await runCli(["hooks", "install", "--target=claude-code"], cwd);

      await writeFile(
        join(cwd, ".aiw/settings.yml"),
        "semantic:\n  enabled: true\n  model: nomic-embed-text\n  baseUrl: http://localhost:11434\n",
      );
      const index = await buildSemanticIndex(
        ["src/index.ts"],
        async (file) => nodeFileSystem.read(join(cwd, file)),
        { available: async () => true, embed: async (texts) => texts.map(() => [1, 0]) },
        { ...DEFAULT_SEMANTIC_CONFIG, enabled: true, model: "nomic-embed-text" },
      );
      await mkdir(join(cwd, ".aiw/semantic"), { recursive: true });
      await writeFile(join(cwd, ".aiw", SEMANTIC_INDEX_PATH), serializeSemanticIndex(index));

      const model = buildDashboardModel(cwd, nodeFileSystem);

      expect(model.target).toBe("claude");
      expect(model.profileSummary?.languages).toContain("typescript");
      expect(model.profileSummary?.testing).toBe("vitest");

      expect(model.workflow?.branch).toBe("feat/ui");
      expect(model.workflow?.ticket).toBe("UI-10");
      expect(model.workflow?.resolvedStages).toBeGreaterThanOrEqual(1);
      expect(model.workflows).toHaveLength(2);
      expect(model.workflows?.find((w) => w.scopeKey === "feat--ui")?.current).toBe(true);
      expect(model.workflows?.find((w) => w.scopeKey === "feat--other")?.current).toBe(false);

      expect(model.usage?.entries).toBe(1);
      expect(model.usage?.totalTokens).toBe(2800);
      expect(model.usage?.cacheHitRate).toBeCloseTo(0.8, 3);
      expect(model.usage?.byModel[0]?.model).toBe("claude-sonnet-4");

      expect(model.telemetry?.total).toBe(2);
      expect(model.telemetry?.latency).toEqual({ count: 2, p50Ms: 12, p95Ms: 45, maxMs: 45 });
      expect(model.telemetry?.topBlockers).toEqual([
        { reasonCode: "gate_evidence_missing", count: 1 },
      ]);

      expect(model.integrations?.hooks.find((h) => h.target === "claude-code")?.state).toBe(
        "installed",
      );
      expect(model.integrations?.mcp.find((m) => m.target === "claude")?.state).toBe("installed");
      expect(model.integrations?.semantic).toEqual({
        enabled: true,
        model: "nomic-embed-text",
        indexed: true,
        schema: 2,
        chunks: 1,
      });

      const html = renderDashboard(model);
      expect(html).toContain("Workflows");
      expect(html).toContain("feat/ui");
      expect(html).toContain("Usage &amp; Tokens");
      expect(html).toContain("claude-sonnet-4");
      expect(html).toContain("Local Telemetry");
      expect(html).toContain("gate_evidence_missing");
      expect(html).toContain("Integrations &amp; Search");
      expect(html).toContain("schema v2 (1 chunks)");

      const handle = await startDashboard(cwd, nodeFileSystem, vi.fn());
      try {
        const res = await fetch(`${handle.url}/api/dashboard`);
        expect(res.status).toBe(200);
        const json = (await res.json()) as typeof model;
        expect(json.workflow?.ticket).toBe("UI-10");
        expect(json.usage?.totalTokens).toBe(2800);
        expect(json.integrations?.semantic.schema).toBe(2);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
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

      expect((await fetch(`${dashboard.url}/api/artifact?stage=plan`)).status).toBe(404);
      expect((await fetch(`${dashboard.url}/api/artifact?stage=invalid`)).status).toBe(400);

      const initialHtml = await (await fetch(dashboard.url)).text();
      expect(initialHtml).toContain("Inspect artifact");
      expect(initialHtml).toContain("REQ-001");
      expect(initialHtml).toContain('action="/workflow/gate"');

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
      const beforeRes = await fetch(`${dashboard.url}/api/sync-preview`);
      expect(beforeRes.status).toBe(200);
      expect(await beforeRes.json()).toEqual({ available: false });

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

  it("supports end-to-end telemetry capture (--json blockers), UI visualization, toggle, and buffer purge", async () => {
    const dir = createTempProject();
    expect((await runCli(["install", "--target=claude"], dir)).exitCode).toBe(0);
    expect((await runCli(["telemetry", "enable"], dir)).exitCode).toBe(0);
    expect(
      (
        await runCli(
          [
            "task",
            "start",
            "--ticket=TEL-1",
            "--title=Telemetry dashboard verification",
            "--skip=brainstorming,product-requirements",
            "--skip-reason=test",
          ],
          dir,
        )
      ).exitCode,
    ).toBe(0);
    expect((await runCli(["status"], dir)).exitCode).toBe(0);
    // Trigger a blocking failure with --json to verify JSON reason_code telemetry capture
    const blocked = await runCli(["approve", "specification", "--json"], dir);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.output).toContain("approval_evidence_missing");

    await runCli(
      [
        "usage",
        "record",
        "--command=specification",
        "--model=claude-sonnet-4",
        "--harness=claude",
        "--workflow=TEL-1",
        "--cache-read=1500",
        "--fresh-input=500",
        "--cache-write=200",
        "--output=300",
      ],
      dir,
    );

    const dashboard = await startDashboard(dir, nodeFileSystem, (args) => runCli(args, dir));
    try {
      const apiRes = await fetch(`${dashboard.url}/api/telemetry`);
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as {
        enabled: boolean;
        summary: {
          total: number;
          topBlockers: { reasonCode: string; count: number }[];
          byTarget: { target: string; total: number }[];
        };
      };
      expect(apiJson.enabled).toBe(true);
      expect(apiJson.summary.total).toBeGreaterThanOrEqual(2);
      expect(
        apiJson.summary.byTarget.find((t) => t.target === "claude")?.total,
      ).toBeGreaterThanOrEqual(2);
      expect(apiJson.summary.topBlockers).toContainEqual({
        reasonCode: "approval_evidence_missing",
        count: 1,
      });

      const html = await (await fetch(dashboard.url)).text();
      expect(html).toContain("Billing Tier Breakdown");
      expect(html).toContain("By Workflow &amp; Command");
      expect(html).toContain("TEL-1");
      expect(html).toContain("Command Volume &amp; Outcomes");
      expect(html).toContain("Disable telemetry");
      expect(html).toContain("Purge buffer");

      const purgeRes = await fetch(`${dashboard.url}/telemetry/purge`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken }),
        redirect: "manual",
      });
      expect(purgeRes.status).toBe(303);

      const afterPurge = (await (await fetch(`${dashboard.url}/api/telemetry`)).json()) as {
        enabled: boolean;
        summary: { total: number };
      };
      expect(afterPurge.enabled).toBe(true);
      expect(afterPurge.summary.total).toBe(0);

      const disableRes = await fetch(`${dashboard.url}/telemetry/toggle`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, action: "disable" }),
        redirect: "manual",
      });
      expect(disableRes.status).toBe(303);

      const afterDisable = (await (await fetch(`${dashboard.url}/api/telemetry`)).json()) as {
        enabled: boolean;
        summary: { total: number };
      };
      expect(afterDisable.enabled).toBe(false);
      expect(afterDisable.summary.total).toBe(0);
    } finally {
      await dashboard.close();
    }
  });
});
