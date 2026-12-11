import { randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { FileSystem, HumanApprovalStage, Target } from "../core/types.js";
import { TARGETS } from "../core/types.js";
import { APPROVAL_STAGES } from "../sdd/human-approval.js";
import {
  assertApprovalStage,
  assertSameOriginPost,
  closeServer,
  HttpRouteError,
  parseStrictForm,
  parseSyncPreviewOutput,
  renderResponse,
  requestBody,
  verifyCsrfToken,
} from "./dashboard-http.js";
import {
  API_ARTIFACT_MAX_BYTES,
  API_LOG_MAX_BYTES,
  buildDashboardModel,
  isValidLogFilename,
  readRawLogFile,
  readStageArtifact,
  type DashboardCommand,
  type DashboardHandle,
  type DashboardSyncPreview,
  type DashboardUpdatePreview,
} from "./dashboard-model.js";
import { escapeHtml, renderDashboard, type DashboardRenderOptions } from "./dashboard-render.js";

export * from "./dashboard-model.js";
export { renderDashboard, type DashboardRenderOptions };

function safeDashboardHtml(
  root: string,
  fs: FileSystem,
  notice: string,
  options?: DashboardRenderOptions,
): string {
  try {
    return renderDashboard(buildDashboardModel(root, fs), notice, options);
  } catch {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI Workflow</title></head><body><main><h1>AI Workflow</h1><p role="alert">${escapeHtml(notice)}</p><p>Dashboard project state is unsafe or unreadable.</p></main></body></html>`;
  }
}

export async function startDashboard(
  root: string,
  fs: FileSystem,
  execute: DashboardCommand,
  port = 0,
): Promise<DashboardHandle> {
  if (!fs.exists(join(root, ".aiw/manifest.yml"))) throw new Error("Run `aiw install` first.");
  const csrfToken = randomBytes(32).toString("hex");
  let notice = "";
  let latestSyncPreview: DashboardSyncPreview | null = null;
  let latestUpdatePreview: DashboardUpdatePreview | null = null;

  const renderOptions = (): DashboardRenderOptions => ({
    csrfToken,
    syncPreview: latestSyncPreview,
    updatePreview: latestUpdatePreview,
  });

  const handleActionError = (response: ServerResponse, error: unknown): void => {
    const status = error instanceof HttpRouteError ? error.statusCode : 400;
    const message = error instanceof Error ? error.message : String(error);
    renderResponse(response, status, safeDashboardHtml(root, fs, message, renderOptions()));
  };

  const runPostAction = async (
    response: ServerResponse,
    action: () => Promise<{ ok: boolean; notice: string }>,
  ): Promise<void> => {
    try {
      const outcome = await action();
      notice = outcome.notice;
      if (!outcome.ok) {
        renderResponse(response, 409, safeDashboardHtml(root, fs, notice, renderOptions()));
        notice = "";
        return;
      }
      response.statusCode = 303;
      response.setHeader("Location", "/");
      response.end();
    } catch (error) {
      handleActionError(response, error);
      notice = "";
    }
  };

  const server = createServer(async (request, response) => {
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "no-store");
    const address = server.address();
    const expectedOrigin =
      address && typeof address !== "string" ? `http://127.0.0.1:${address.port}` : "";
    if (request.headers.host !== expectedOrigin.slice("http://".length)) {
      response.statusCode = 400;
      response.end("Invalid host");
      return;
    }

    const parsedUrl = new URL(request.url ?? "/", expectedOrigin || "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (request.method === "GET" && pathname === "/api/dashboard") {
      try {
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(JSON.stringify(buildDashboardModel(root, fs)));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Dashboard project state is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/artifact") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      const stageParam = parsedUrl.searchParams.get("stage") ?? undefined;
      if (!stageParam || !APPROVAL_STAGES.includes(stageParam as HumanApprovalStage)) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({ error: "Query parameter `stage` must be a valid workflow stage." }),
        );
        return;
      }
      try {
        const artifact = readStageArtifact(
          root,
          fs,
          stageParam as HumanApprovalStage,
          API_ARTIFACT_MAX_BYTES,
        );
        if (!artifact) {
          response.statusCode = 404;
          response.end(
            JSON.stringify({
              error: `No artifact found for stage "${stageParam}" in active workflow.`,
            }),
          );
          return;
        }
        response.end(JSON.stringify({ exists: true, ...artifact }));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Stage artifact is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/sync-preview") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(
        JSON.stringify(
          latestSyncPreview
            ? { available: true, preview: latestSyncPreview }
            : { available: false },
        ),
      );
      return;
    }

    if (request.method === "GET" && pathname === "/api/telemetry") {
      try {
        const model = buildDashboardModel(root, fs);
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(
          JSON.stringify({
            ...(model.telemetryState ?? {
              enabled: false,
              configured: false,
              includeCommand: true,
              includeOutcome: true,
              recentEvents: [],
            }),
            summary: model.telemetry ?? null,
          }),
        );
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Dashboard project state is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/updates") {
      try {
        const model = buildDashboardModel(root, fs);
        response.setHeader("Content-Type", "application/json; charset=utf-8");
        response.end(
          JSON.stringify({
            updates: model.updates ?? null,
            preview: latestUpdatePreview,
          }),
        );
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Dashboard update state is unreadable." }));
      }
      return;
    }

    if (request.method === "GET" && pathname === "/api/log") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      const nameParam = parsedUrl.searchParams.get("name") ?? "";
      if (!isValidLogFilename(nameParam)) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({ error: "Query parameter `name` must be a valid log filename." }),
        );
        return;
      }
      try {
        const entry = readRawLogFile(root, fs, nameParam, API_LOG_MAX_BYTES);
        if (!entry) {
          response.statusCode = 404;
          response.end(JSON.stringify({ error: `Raw log not found: ${nameParam}` }));
          return;
        }
        response.end(JSON.stringify({ exists: true, ...entry }));
      } catch {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: "Raw log file is unsafe or unreadable." }));
      }
      return;
    }

    if (request.method === "POST" && pathname === "/migrate") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Migration");
        const params = parseStrictForm(
          await requestBody(request),
          ["target", "confirmation"],
          ["target", "confirmation"],
          "Migration",
        );
        if (!TARGETS.includes(params.target as Target) || params.confirmation !== "MIGRATE") {
          throw new HttpRouteError(400, "Select a supported target and type MIGRATE to confirm.");
        }
        const result = await execute(["target", params.target]);
        if (result.exitCode === 0) latestSyncPreview = null;
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Migration finished.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/scope-accept") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Scope accept");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf"],
          ["csrf"],
          "Scope accept",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const result = await execute(["scope", "accept"]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Scope escalation accepted.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/scope-keep") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Scope keep");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "reason"],
          ["csrf", "reason"],
          "Scope keep",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const reason = params.reason.trim();
        if (!reason || reason.length > 500 || /[\r\n]/.test(reason)) {
          throw new HttpRouteError(400, "Keep reason must be a single line up to 500 characters.");
        }
        const result = await execute(["scope", "keep", `--reason=${reason}`]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Current scope plan kept.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/gate") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Workflow gate");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage"],
          ["csrf", "stage"],
          "Workflow gate",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const result = await execute(["gate", stage]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? `Quality gate completed for ${stage}.`,
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/approve") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Workflow approval");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage"],
          ["csrf", "stage"],
          "Workflow approval",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const result = await execute(["approve", stage]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? `Approved stage ${stage}.`,
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/workflow/reject") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Workflow rejection");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "stage", "reason"],
          ["csrf", "stage", "reason"],
          "Workflow rejection",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const stage = assertApprovalStage(params.stage);
        const reason = params.reason.trim();
        if (!reason || reason.length > 500 || /[\r\n]/.test(reason)) {
          throw new HttpRouteError(
            400,
            "Rejection reason must be a non-empty single line of at most 500 characters.",
          );
        }
        const result = await execute(["reject", stage, `--reason=${reason}`]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? `Rejected stage ${stage}.`,
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/sync/preview") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Sync preview");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf"],
          ["csrf"],
          "Sync preview",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const result = await execute(["sync", "--preview"]);
        if (result.exitCode !== 0 || !result.output) {
          latestSyncPreview = null;
          return {
            ok: false,
            notice: result.error ?? result.output ?? "Sync preview failed.",
          };
        }
        latestSyncPreview = parseSyncPreviewOutput(result.output);
        return {
          ok: true,
          notice: `Sync preview ready for ${latestSyncPreview.target}: ${latestSyncPreview.changes.length} change(s), ${latestSyncPreview.conflicts.length} conflict(s).`,
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/sync/apply") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Sync apply");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "fingerprint"],
          ["csrf", "fingerprint"],
          "Sync apply",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        if (!/^sha256-[a-f0-9]{64}$/i.test(params.fingerprint)) {
          throw new HttpRouteError(
            400,
            "Sync plan fingerprint must match sha256-<64-hex-characters>.",
          );
        }
        const result = await execute(["sync", `--approve-plan=${params.fingerprint}`]);
        if (result.exitCode === 0) latestSyncPreview = null;
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Sync completed.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/telemetry/toggle") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Telemetry toggle");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "action"],
          ["csrf", "action"],
          "Telemetry toggle",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        if (params.action !== "enable" && params.action !== "disable") {
          throw new HttpRouteError(400, "Telemetry action must be 'enable' or 'disable'.");
        }
        const result = await execute(["telemetry", params.action]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? `Telemetry ${params.action}d.`,
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/telemetry/purge") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Telemetry purge");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf"],
          ["csrf"],
          "Telemetry purge",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const result = await execute(["telemetry", "purge"]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Telemetry buffer purged.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/updates/check") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Update check");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf"],
          ["csrf"],
          "Update check",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const result = await execute(["update", "check", "--remote", "--compact"]);
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Update check completed.",
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/updates/preview") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Update preview");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "prune"],
          ["csrf"],
          "Update preview",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const prune = params.prune !== "false";
        const cmd = ["update", "apply", "--dry-run", ...(prune ? ["--prune"] : [])];
        const result = await execute(cmd);
        if (result.exitCode === 0) {
          latestUpdatePreview = {
            prune,
            output: result.output ?? "",
            generatedAt: new Date().toISOString(),
          };
        }
        return {
          ok: result.exitCode === 0,
          notice:
            result.exitCode === 0
              ? `Upgrade dry-run preview ready (${prune ? "with --prune" : "no prune"}).`
              : (result.error ?? result.output ?? "Update preview failed."),
        };
      });
      return;
    }

    if (request.method === "POST" && pathname === "/updates/apply") {
      await runPostAction(response, async () => {
        assertSameOriginPost(request, expectedOrigin, "Update apply");
        const params = parseStrictForm(
          await requestBody(request),
          ["csrf", "prune"],
          ["csrf"],
          "Update apply",
        );
        verifyCsrfToken(csrfToken, params.csrf);
        const prune = params.prune !== "false";
        const cmd = ["update", "apply", ...(prune ? ["--prune"] : [])];
        const result = await execute(cmd);
        if (result.exitCode === 0) latestUpdatePreview = null;
        return {
          ok: result.exitCode === 0,
          notice: result.output ?? result.error ?? "Safe upgrade applied.",
        };
      });
      return;
    }

    if (request.method !== "GET" || pathname !== "/") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    try {
      response.end(renderDashboard(buildDashboardModel(root, fs), notice, renderOptions()));
    } catch {
      response.statusCode = 500;
      response.end("Dashboard project state is unsafe or unreadable.");
    }
    notice = "";
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Dashboard address is unavailable.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    csrfToken,
    close: () => closeServer(server),
  };
}
