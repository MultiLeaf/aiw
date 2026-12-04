import { describe, expect, it, vi } from "vitest";
import { buildDashboardModel, renderDashboard, startDashboard } from "./dashboard.js";
import { memoryFileSystem } from "../fixtures/plugin-files.js";

const fixture = (): ReturnType<typeof memoryFileSystem> =>
  memoryFileSystem({
    "/project/.aiw/manifest.yml": "schema: 1\nproject:\n  name: atlas\ntarget:\n  active: codex\n",
    "/project/.aiw/profile.yml":
      "schema: 1\nfacts:\n  - key: runtime.language\n    value: typescript\n    state: detected\n    confidence: 1\n",
    "/project/.aiw/recommendations.yml":
      "schema: 1\nrecommendations:\n  - id: tdd-development\n    provider: multileaf\n    selected: true\n",
    "/project/.aiw/generated/artifacts/traceability.yml":
      'schema: 1\nlinks:\n  - requirement: REQ-001\n    decisions: [ADR-001]\n    tasks: [TASK-001]\n    evidence: ["report, npm test"]\n',
  });

describe("dashboard", () => {
  it("builds a deterministic project view model and escapes rendered project data", () => {
    const fs = fixture();
    const model = buildDashboardModel("/project", fs);
    expect(model).toMatchObject({
      project: "atlas",
      target: "codex",
      facts: [{ key: "runtime.language", value: "typescript", state: "detected", confidence: "1" }],
      recommendations: [{ id: "tdd-development", provider: "multileaf", selected: true }],
      traceability: [
        {
          requirement: "REQ-001",
          decisions: ["ADR-001"],
          tasks: ["TASK-001"],
          evidence: ["report, npm test"],
        },
      ],
    });
    const html = renderDashboard({ ...model, project: "<script>alert(1)</script>" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("Requirement → decision → task → evidence");
    expect(html).toContain("Local-only dashboard");
  });

  it("serves local HTML and JSON without invoking commands", async () => {
    const execute = vi.fn();
    const dashboard = await startDashboard("/project", fixture(), execute);
    try {
      const page = await fetch(dashboard.url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(await page.text()).toContain("atlas");
      const data = await fetch(`${dashboard.url}/api/dashboard`);
      expect(await data.json()).toMatchObject({ project: "atlas", target: "codex" });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await dashboard.close();
    }
  });

  it("requires explicit confirmation and delegates migration to the workflow", async () => {
    const execute = vi.fn(async () => ({ exitCode: 0, output: "Migrated to claude." }));
    const dashboard = await startDashboard("/project", fixture(), execute);
    try {
      const crossOrigin = await fetch(`${dashboard.url}/migrate`, {
        method: "POST",
        headers: { Origin: "https://example.com" },
        body: new URLSearchParams({ target: "claude", confirmation: "MIGRATE" }),
        redirect: "manual",
      });
      expect(crossOrigin.status).toBe(400);
      expect(await crossOrigin.text()).toContain("must originate from this dashboard");
      const rejected = await fetch(`${dashboard.url}/migrate`, {
        method: "POST",
        headers: { Origin: dashboard.url },
        body: new URLSearchParams({ target: "claude", confirmation: "yes" }),
        redirect: "manual",
      });
      expect(rejected.status).toBe(400);
      expect(execute).not.toHaveBeenCalled();
      const accepted = await fetch(`${dashboard.url}/migrate`, {
        method: "POST",
        headers: { Origin: dashboard.url },
        body: new URLSearchParams({ target: "claude", confirmation: "MIGRATE" }),
        redirect: "manual",
      });
      expect(accepted.status).toBe(303);
      expect(execute).toHaveBeenCalledWith(["target", "claude"]);
    } finally {
      await dashboard.close();
    }
  });

  it("rejects ambiguous and malformed migration forms without delegation", async () => {
    const execute = vi.fn();
    const dashboard = await startDashboard("/project", fixture(), execute);
    const send = (
      body: BodyInit,
      contentType = "application/x-www-form-urlencoded",
    ): Promise<Response> =>
      fetch(`${dashboard.url}/migrate`, {
        method: "POST",
        headers: { Origin: dashboard.url, "Content-Type": contentType },
        body,
        redirect: "manual",
      });
    try {
      for (const body of [
        "target=claude&target=codex&confirmation=MIGRATE",
        "target=claude&target=claude&confirmation=MIGRATE",
        "target=claude&confirmation=MIGRATE&confirmation=NO",
        "target=claude&confirmation=MIGRATE&junk=%ZZ",
      ]) {
        expect((await send(body)).status).toBe(400);
      }
      expect(
        (await send("target=claude&confirmation=MIGRATE", "application/x-www-form-urlencodedEVIL"))
          .status,
      ).toBe(400);
      expect(
        (
          await send(
            Uint8Array.from([...Buffer.from("target=claude&confirmation=MIGRATE&junk="), 0xff]),
          )
        ).status,
      ).toBe(400);
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await dashboard.close();
    }
  });

  it("rejects dashboard inputs that resolve outside the project", () => {
    const base = fixture();
    const escaped = {
      ...base,
      pathType: (path: string): ReturnType<NonNullable<typeof base.pathType>> =>
        path === "/project/.aiw/profile.yml"
          ? ("symlink" as const)
          : (base.pathType?.(path) ?? "missing"),
      realpath: (path: string): string =>
        path === "/project/.aiw/profile.yml" ? "/outside/profile.yml" : path,
    };
    expect(() => buildDashboardModel("/project", escaped)).toThrow("symbolic link");
  });

  it("keeps serving safe errors when project state becomes unsafe", async () => {
    const base = fixture();
    let unsafe = false;
    const fs = {
      ...base,
      pathType: (path: string): ReturnType<NonNullable<typeof base.pathType>> =>
        unsafe && path === "/project/.aiw/profile.yml"
          ? "symlink"
          : (base.pathType?.(path) ?? "missing"),
      realpath: (path: string): string =>
        unsafe && path === "/project/.aiw/profile.yml" ? "/outside/profile.yml" : path,
    };
    const execute = vi.fn();
    const dashboard = await startDashboard("/project", fs, execute);
    try {
      unsafe = true;
      const response = await fetch(`${dashboard.url}/migrate`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "target=claude&confirmation=MIGRATE&unknown=1",
        redirect: "manual",
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("fields are invalid");
      expect(execute).not.toHaveBeenCalled();
      expect((await fetch(dashboard.url)).status).toBe(500);
    } finally {
      await dashboard.close();
    }
  });

  it("wraps long unbroken project-controlled values", () => {
    const html = renderDashboard({
      project: `Project${"X".repeat(180)}`,
      target: "codex",
      facts: [],
      recommendations: [],
      traceability: [],
    });
    expect(html).toContain("overflow-wrap:anywhere");
  });

  it("requires an installed workflow", async () => {
    await expect(startDashboard("/project", memoryFileSystem(), vi.fn())).rejects.toThrow(
      "aiw install",
    );
  });

  it("enforces session CSRF tokens, same-origin checks, and strict CSP on interactive endpoints", async () => {
    const fs = memoryFileSystem({
      "/project/.aiw/manifest.yml": "schema: 1\nproject:\n  name: demo\ntarget:\n  active: codex\n",
    });
    const execute = vi.fn(async () => ({ exitCode: 0, output: "ok" }));
    const dashboard = await startDashboard("/project", fs, execute);
    try {
      expect(dashboard.csrfToken).toMatch(/^[a-f0-9]{64}$/);

      const page = await fetch(dashboard.url);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(page.headers.get("content-security-policy")).not.toContain("script-src");
      const html = await page.text();
      expect(html).toContain('action="/sync/preview"');
      expect(html).toContain(`name="csrf" value="${dashboard.csrfToken}"`);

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

  it("renders rich telemetry and multi-tier usage charts and enforces CSRF on telemetry controls", async () => {
    const fs = memoryFileSystem({
      "/project/.aiw/manifest.yml":
        "schema: 1\nproject:\n  name: metrics-ui\ntarget:\n  active: claude\n",
      "/project/.aiw/settings.yml":
        "schema: 1\ntelemetry:\n  enabled: true\n  include_command: true\n  include_outcome: true\n",
      "/project/.aiw/telemetry-buffer.jsonl":
        [
          JSON.stringify({
            schema: 1,
            command: "status",
            outcome: "success",
            durationMs: 14,
            target: "claude",
          }),
          JSON.stringify({
            schema: 1,
            command: "gate",
            outcome: "failure",
            durationMs: 88,
            target: "claude",
            reasonCode: "gate_evidence_missing",
          }),
        ].join("\n") + "\n",
    });
    const execute = vi.fn(async () => ({ exitCode: 0, output: "done" }));
    const dashboard = await startDashboard("/project", fs, execute);
    try {
      const apiRes = await fetch(`${dashboard.url}/api/telemetry`);
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as {
        enabled: boolean;
        recentEvents: { command?: string }[];
        summary: { total: number; byTarget: { target: string; total: number }[] };
      };
      expect(apiJson.enabled).toBe(true);
      expect(apiJson.summary.total).toBe(2);
      expect(apiJson.summary.byTarget).toEqual([
        { target: "claude", total: 2, success: 1, failure: 1 },
      ]);
      expect(apiJson.recentEvents[0]?.command).toBe("gate");

      const html = await (await fetch(dashboard.url)).text();
      expect(html).toContain("Command Volume &amp; Outcomes");
      expect(html).toContain("Friction Hotspots");
      expect(html).toContain("Top Blocking Reasons");
      expect(html).toContain("By Target");
      expect(html).toContain("Recent buffered events (2 shown of 2)");
      expect(html).toContain('action="/telemetry/toggle"');
      expect(html).toContain('action="/telemetry/purge"');

      const badAction = await fetch(`${dashboard.url}/telemetry/toggle`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: dashboard.csrfToken, action: "drop-table" }),
        redirect: "manual",
      });
      expect(badAction.status).toBe(400);

      const badCsrf = await fetch(`${dashboard.url}/telemetry/purge`, {
        method: "POST",
        headers: {
          Origin: dashboard.url,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf: "f".repeat(64) }),
        redirect: "manual",
      });
      expect(badCsrf.status).toBe(403);
      expect(execute).not.toHaveBeenCalled();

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
      expect(execute).toHaveBeenCalledWith(["telemetry", "disable"]);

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
      expect(execute).toHaveBeenCalledWith(["telemetry", "purge"]);
    } finally {
      await dashboard.close();
    }
  });
});
