import type { DashboardModel, DashboardSyncPreview, DashboardUpdatePreview } from "./dashboard.js";
import { renderTelemetrySection, renderUsageSection } from "./dashboard-analytics.js";
import {
  renderContextHygieneSection,
  renderReviewLoopsAndLogsSection,
  renderSkillRouterSection,
  renderUpdatesHeaderBadge,
  renderUpdatesSection,
} from "./dashboard-hygiene.js";
import { TARGETS } from "../core/types.js";

export type DashboardRenderOptions = {
  csrfToken?: string;
  syncPreview?: DashboardSyncPreview | null;
  updatePreview?: DashboardUpdatePreview | null;
};

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderScopeEscalationBanner(
  active: NonNullable<DashboardModel["workflow"]>,
  csrfToken?: string,
): string {
  const esc = active.pendingEscalation;
  if (!esc) return "";
  const reasons = esc.reasons.map((item) => `<li>${escapeHtml(item)}</li>`).join("");
  const stages = esc.suggestedStages.length ? esc.suggestedStages.join(", ") : "plan review";
  let actions = "";
  if (csrfToken && active.status === "active") {
    const csrfInput = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
    const acceptForm = `<form method="post" action="/workflow/scope-accept" class="inline-form">${csrfInput}<button type="submit">Accept escalation &amp; update plan</button></form>`;
    const keepForm = `<form method="post" action="/workflow/scope-keep" class="inline-form reject-form">${csrfInput}<input name="reason" placeholder="Reason to keep current plan" maxlength="500" required><button type="submit" class="btn-secondary">Keep current plan</button></form>`;
    actions = `<div class="stage-actions">${acceptForm}${keepForm}</div>`;
  }
  return `<div class="stage-card"><div class="stage-card-head"><div><strong>Scope Escalation Proposed</strong> <span class="badge badge-warn">${escapeHtml(esc.zone)} · ${escapeHtml(esc.riskTier)}</span> <span class="badge">${escapeHtml(esc.evaluator)}</span>${esc.reviewDepth ? ` <span class="badge">review: ${escapeHtml(esc.reviewDepth)}</span>` : ""}</div>${actions}</div><p class="wf-next">Footprint: ${esc.files.length} file(s), ${esc.modules.length} module(s). Proposed stages: <code>${escapeHtml(stages)}</code></p><ul class="compact">${reasons}</ul></div>`;
}

function renderWorkflowSection(model: DashboardModel, csrfToken?: string): string {
  const active = model.workflow ?? null;
  const workflows = model.workflows ?? [];
  const activeBlock = active
    ? `<div class="wf-head"><div><strong>${escapeHtml(active.workflowId)}</strong> <span class="badge">${escapeHtml(active.status)}</span> <span class="badge">${escapeHtml(active.process)} · ${escapeHtml(active.lane)}</span>${active.branch ? ` <span class="badge">${escapeHtml(active.branch)}</span>` : ""}${active.ticket ? ` <span class="badge">${escapeHtml(active.ticket)}</span>` : ""}</div><small>${active.resolvedStages}/${active.totalStages} stages</small></div><p class="wf-next">${escapeHtml(active.nextAction)}</p>${renderScopeEscalationBanner(active, csrfToken)}<div class="stages">${active.stages
        .map(
          (stage) =>
            `<span class="stage stage-${escapeHtml(stage.status)}">${escapeHtml(stage.stage)}: ${escapeHtml(stage.status)}</span>`,
        )
        .join("")}</div>${renderStageControls(active, csrfToken)}`
    : '<p class="empty">No active workflow. Start one with <code>aiw workflow start</code> or <code>aiw task start</code>.</p>';

  const concurrent =
    workflows.length > 0
      ? `<ul class="compact">${workflows
          .map(
            (wf) =>
              `<li><span><strong>${escapeHtml(wf.branch ?? wf.scopeKey)}</strong>${wf.current ? ' <span class="badge">current</span>' : ""}<small>${escapeHtml(wf.workflowId)}${wf.ticket ? ` · ${escapeHtml(wf.ticket)}` : ""}</small></span><b class="${wf.status === "active" ? "selected" : "pending"}">${escapeHtml(wf.status)} (${escapeHtml(wf.lane)})</b></li>`,
          )
          .join("")}</ul>`
      : "";

  return `<section class="wide"><div class="section-title"><span>Workflows</span><small>Active stage progress, gate approvals &amp; artifact inspection</small></div>${activeBlock}${concurrent}</section>`;
}

function renderStageControls(
  active: NonNullable<DashboardModel["workflow"]>,
  csrfToken?: string,
): string {
  const interactive =
    Boolean(csrfToken) &&
    active.status === "active" &&
    (active.lane === "full" || active.lane === "adaptive");
  const rows = active.stages
    .filter(
      (stage) =>
        stage.artifactState !== "missing" ||
        stage.status === "pending-human" ||
        stage.status === "rejected" ||
        stage.status === "stale",
    )
    .map((stage) => {
      const artifact = active.artifacts?.[stage.stage];
      const artifactBlock = artifact
        ? `<details class="artifact"><summary>Inspect artifact <code>${escapeHtml(artifact.path)}</code> (${artifact.bytes.toLocaleString("en-US")} bytes${artifact.truncated ? ", truncated" : ""})</summary><pre>${escapeHtml(artifact.preview)}</pre><p class="artifact-meta"><a href="/api/artifact?stage=${encodeURIComponent(stage.stage)}">Open JSON artifact view</a></p></details>`
        : `<small class="artifact-missing">Artifact: ${escapeHtml(stage.artifactState)} (${escapeHtml(stage.artifactPath)})</small>`;

      const badges = [
        `<span class="badge">gate: ${escapeHtml(stage.qualityGate)}</span>`,
        ...(stage.recommendedAgents?.length
          ? [`<span class="badge">role: ${escapeHtml(stage.recommendedAgents.join(", "))}</span>`]
          : []),
        stage.rejectionCount
          ? `<span class="badge badge-warn">rejections: ${stage.rejectionCount}</span>`
          : "",
        stage.escalated ? '<span class="badge badge-warn">ESCALATED</span>' : "",
      ]
        .filter(Boolean)
        .join(" ");

      let actions = "";
      if (interactive && csrfToken && stage.status !== "approved" && stage.status !== "skipped") {
        const csrfInput = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
        const stageInput = `<input type="hidden" name="stage" value="${escapeHtml(stage.stage)}">`;
        const gateForm =
          stage.artifactState !== "missing" &&
          (stage.qualityGate !== "passed" || stage.status !== "pending-human")
            ? `<form method="post" action="/workflow/gate" class="inline-form">${csrfInput}${stageInput}<button type="submit" class="btn-secondary">Run gate</button></form>`
            : "";
        const approveForm =
          stage.status === "pending-human"
            ? `<form method="post" action="/workflow/approve" class="inline-form">${csrfInput}${stageInput}<button type="submit">Approve</button></form>`
            : "";
        const rejectForm =
          stage.status === "pending-human"
            ? `<form method="post" action="/workflow/reject" class="inline-form reject-form">${csrfInput}${stageInput}<input name="reason" placeholder="Rejection feedback" maxlength="500" required><button type="submit" class="btn-danger">Reject</button></form>`
            : "";
        const combined = `${gateForm}${approveForm}${rejectForm}`;
        if (combined) actions = `<div class="stage-actions">${combined}</div>`;
      }

      return `<article class="stage-card"><div class="stage-card-head"><div><strong>${escapeHtml(stage.stage)}</strong> <span class="stage stage-${escapeHtml(stage.status)}">${escapeHtml(stage.status)}</span> ${badges}</div>${actions}</div>${artifactBlock}</article>`;
    })
    .join("");

  return rows ? `<div class="stage-list">${rows}</div>` : "";
}

function renderSyncPreviewSection(
  syncPreview: DashboardSyncPreview | null | undefined,
  csrfToken?: string,
): string {
  if (!csrfToken) return "";
  const csrfInput = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
  const previewButton = `<form method="post" action="/sync/preview" class="inline-form">${csrfInput}<button type="submit" class="btn-secondary">Preview sync</button></form>`;

  let body =
    '<p class="empty">Run a read-only sync preview to inspect file additions, updates, and conflicts before applying.</p>';
  if (syncPreview) {
    const changeRows = syncPreview.changes.length
      ? `<ul class="compact">${syncPreview.changes
          .map(
            (change) =>
              `<li><span><strong>${escapeHtml(change.path)}</strong></span><b class="selected">${escapeHtml(change.action)}</b></li>`,
          )
          .join("")}</ul>`
      : '<p class="empty">Workspace is already in sync — no file changes required.</p>';

    const conflictBlock = syncPreview.conflicts.length
      ? `<p class="warn-text">Conflicts detected (sync apply is blocked until resolved): ${syncPreview.conflicts
          .map((item) => `<code>${escapeHtml(item)}</code>`)
          .join(", ")}</p>`
      : "";

    const externalBlock = syncPreview.externalPending.length
      ? `<p class="wf-next">External skills pending separate approval: ${syncPreview.externalPending
          .map((item) => `<code>${escapeHtml(item)}</code>`)
          .join(", ")}</p>`
      : "";

    const applyForm =
      syncPreview.conflicts.length === 0 && syncPreview.changes.length > 0
        ? `<form method="post" action="/sync/apply" class="inline-form">${csrfInput}<input type="hidden" name="fingerprint" value="${escapeHtml(syncPreview.fingerprint)}"><button type="submit">Apply sync plan</button></form>`
        : "";

    body = `<div class="kpis"><div><small>Target</small><strong>${escapeHtml(syncPreview.target)}</strong></div><div><small>Planned Changes</small><strong>${syncPreview.changes.length}</strong></div><div><small>Conflicts / Preserved</small><strong>${syncPreview.conflicts.length} / ${syncPreview.preservedCount}</strong></div></div><p class="wf-next">Plan fingerprint: <code>${escapeHtml(syncPreview.fingerprint.slice(0, 16))}…</code> ${applyForm}</p>${conflictBlock}${externalBlock}${changeRows}`;
  }

  return `<section class="wide"><div class="section-title"><span>Sync Preview &amp; Diff</span><small>Inspect managed file changes before applying</small></div><div class="sync-toolbar">${previewButton}</div>${body}</section>`;
}

function renderIntegrationsSection(model: DashboardModel): string {
  const integrations = model.integrations;
  if (!integrations) return "";
  const hooks = integrations.hooks
    .map(
      (h) =>
        `<li><span><strong>${escapeHtml(h.target)}</strong><small>${escapeHtml(h.configPath)}</small></span><b class="${h.state === "installed" ? "selected" : "pending"}">${escapeHtml(h.state)}</b></li>`,
    )
    .join("");
  const mcps = integrations.mcp
    .map(
      (m) =>
        `<li><span><strong>${escapeHtml(m.target)}</strong><small>${escapeHtml(m.configPath)}</small></span><b class="${m.state === "installed" ? "selected" : "pending"}">${escapeHtml(m.state)}</b></li>`,
    )
    .join("");
  const sem = integrations.semantic;
  const semLabel = sem.enabled
    ? `${sem.model ?? "configured"} · ${sem.indexed ? `schema v${sem.schema ?? 1} (${sem.chunks} chunks)` : "not indexed"}`
    : "disabled";
  return `<section class="wide"><div class="section-title"><span>Integrations &amp; Search</span><small>Harness hooks, MCP servers &amp; semantic index</small></div><p class="wf-next">Semantic index: <code>${escapeHtml(semLabel)}</code></p><div class="grid-two"><div><small>Harness Hooks</small><ul class="compact">${hooks}</ul></div><div><small>MCP Configurations</small><ul class="compact">${mcps}</ul></div></div></section>`;
}

export function renderDashboard(
  model: DashboardModel,
  notice = "",
  options?: DashboardRenderOptions,
): string {
  const facts = model.facts.length
    ? model.facts
        .map(
          (fact) =>
            `<tr><th>${escapeHtml(fact.key)}</th><td>${escapeHtml(fact.value)}</td><td><span class="state">${escapeHtml(fact.state)}</span></td><td>${escapeHtml(fact.confidence)}</td></tr>`,
        )
        .join("")
    : '<tr><td colspan="4" class="empty">Run <code>aiw scan</code> to build the project profile.</td></tr>';
  const recommendations = model.recommendations.length
    ? model.recommendations
        .map(
          (item) =>
            `<li><span><strong>${escapeHtml(item.id)}</strong><small>${escapeHtml(item.provider)}</small></span><b class="${item.selected ? "selected" : "pending"}">${item.selected ? "Selected" : "Available"}</b></li>`,
        )
        .join("")
    : '<li class="empty">Run <code>aiw recommend</code> to see project-specific capabilities.</li>';
  const traces = model.traceability.length
    ? model.traceability
        .map(
          (link) =>
            `<article class="trace"><strong>${escapeHtml(link.requirement)}</strong><i></i><span>${escapeHtml(link.decisions.join(", ") || "No decision")}</span><i></i><span>${escapeHtml(link.tasks.join(", ") || "No task")}</span><i></i><span>${escapeHtml(link.evidence.join(", ") || "No evidence")}</span></article>`,
        )
        .join("")
    : '<p class="empty">Run <code>aiw trace</code> to connect requirements to evidence.</p>';
  const optionsHtml = TARGETS.map(
    (target) =>
      `<option value="${target}"${target === model.target ? " selected" : ""}>${target}</option>`,
  ).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(model.project)} · AI Workflow</title><style>${styles}</style></head><body><header><p class="eyebrow">AI WORKFLOW / PROJECT CONTROL</p><h1>${escapeHtml(model.project)}</h1><div class="target">Active target <strong>${escapeHtml(model.target)}</strong>${renderUpdatesHeaderBadge(model)}</div></header><main>${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ""}${renderWorkflowSection(model, options?.csrfToken)}${renderUpdatesSection(model, options?.updatePreview, escapeHtml, options?.csrfToken)}${renderContextHygieneSection(model, escapeHtml)}${renderSkillRouterSection(model, escapeHtml)}${renderReviewLoopsAndLogsSection(model, escapeHtml)}${renderSyncPreviewSection(options?.syncPreview, options?.csrfToken)}${renderTelemetrySection(model, escapeHtml, options?.csrfToken)}${renderUsageSection(model, escapeHtml)}${renderIntegrationsSection(model)}<section><div class="section-title"><span>Profile</span><small>Confirmed project signals</small></div><div class="table-wrap"><table><thead><tr><th>Fact</th><th>Value</th><th>State</th><th>Confidence</th></tr></thead><tbody>${facts}</tbody></table></div></section><section><div class="section-title"><span>Recommendations</span><small>Capabilities matched to this repository</small></div><ul>${recommendations}</ul></section><section class="wide"><div class="section-title"><span>Traceability</span><small>Requirement → decision → task → evidence</small></div><div class="traces">${traces}</div></section><section class="wide migration"><div><div class="section-title"><span>Migration</span><small>Render neutral resources for another assistant</small></div><p>Changing target updates generated adapter files. Type <code>MIGRATE</code> to confirm.</p></div><form method="post" action="/migrate"><label>Target<select name="target">${optionsHtml}</select></label><label>Confirmation<input name="confirmation" autocomplete="off" placeholder="MIGRATE" required></label><button type="submit">Migrate target</button></form></section></main><footer>Local-only dashboard · No external assets or telemetry</footer></body></html>`;
}

const styles = `:root{color-scheme:dark;--ink:#09111f;--panel:#101d30;--line:#29405d;--text:#e8f1fa;--muted:#8fa6bd;--cyan:#55d6d0;--amber:#f0b35a;--green:#65d68a;--red:#ef6b73;--violet:#a78bfa}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 80% 0,#173251 0,transparent 35%),var(--ink);color:var(--text);font:15px/1.55 ui-sans-serif,system-ui,sans-serif;overflow-wrap:anywhere}header,main,footer{max-width:1180px;margin:auto;min-width:0}header{padding:52px 24px 30px;border-bottom:1px solid var(--line);position:relative}h1{font:700 clamp(2.4rem,7vw,5.5rem)/.9 ui-monospace,SFMono-Regular,monospace;letter-spacing:-.08em;margin:.2em 0;overflow-wrap:anywhere}.eyebrow,.section-title,small,footer{color:var(--muted);letter-spacing:.08em;text-transform:uppercase;font:600 11px/1.4 ui-monospace,monospace}.target{position:absolute;right:24px;bottom:32px}.target strong,.state{color:var(--cyan)}main{padding:28px 24px;display:grid;grid-template-columns:1fr 1fr;gap:18px}section{background:color-mix(in srgb,var(--panel) 88%,transparent);border:1px solid var(--line);padding:22px;min-width:0}.wide{grid-column:1/-1}.section-title{display:flex;justify-content:space-between;gap:12px;color:var(--text);margin-bottom:18px}.section-title small{color:var(--muted);text-align:right}.wf-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.wf-next{margin:8px 0 12px;color:var(--muted)}.badge{display:inline-block;padding:2px 8px;border:1px solid var(--line);font:600 11px ui-monospace,monospace;color:var(--cyan)}.badge-ok{border-color:var(--green);color:var(--green)}.badge-warn{border-color:var(--amber);color:var(--amber)}.badge-err{border-color:var(--red);color:var(--red)}.stages{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}.stage{padding:4px 8px;border:1px solid var(--line);font:12px ui-monospace,monospace}.stage-approved,.stage-skipped{border-color:var(--green);color:var(--green)}.stage-pending-human{border-color:var(--amber);color:var(--amber)}.stage-rejected,.stage-stale{border-color:var(--red);color:var(--red)}.stage-list{display:grid;gap:12px;margin:14px 0}.stage-card{border:1px solid var(--line);padding:12px 14px;background:color-mix(in srgb,var(--ink) 65%,transparent)}.stage-card-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.stage-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.inline-form{display:inline-flex;gap:6px;align-items:center}.inline-form input,.inline-form button{margin-top:0;padding:6px 10px;font-size:13px}.btn-secondary{background:transparent;color:var(--cyan);border-color:var(--cyan)}.btn-danger{background:var(--red);color:var(--ink)}.artifact{margin-top:12px}.artifact summary{cursor:pointer;color:var(--muted);font-size:13px}.artifact pre{margin:10px 0 6px;padding:12px;background:var(--ink);border:1px solid var(--line);overflow:auto;max-height:320px;font:12px/1.5 ui-monospace,SFMono-Regular,monospace;white-space:pre-wrap}.artifact-meta{margin:6px 0 0;font-size:12px}.artifact-meta a{color:var(--cyan)}.artifact-missing{display:block;margin-top:8px}.sync-toolbar,.telemetry-toolbar{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}.warn-text{color:var(--amber);margin:10px 0}.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}.kpis-4{grid-template-columns:repeat(4,1fr)}.kpis>div{border:1px solid var(--line);padding:10px 12px;background:color-mix(in srgb,var(--ink) 55%,transparent)}.kpis strong{display:block;font:700 18px ui-monospace,monospace;color:var(--cyan);margin:2px 0}.grid-two{display:grid;grid-template-columns:1fr 1fr;gap:18px}.grid-three{display:grid;grid-template-columns:repeat(3,1fr);gap:18px}.stack-col{display:grid;gap:16px;align-content:start}.subhead{display:block;margin-bottom:8px;color:var(--muted)}.bar-list li{display:block;padding:8px 0}.bar-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:5px}.bar-head b{font:600 12px ui-monospace,monospace;color:var(--cyan);white-space:nowrap}.bar-track{height:8px;background:color-mix(in srgb,var(--ink) 80%,transparent);border:1px solid var(--line);overflow:hidden}.bar-split{display:flex}.bar-fill{display:block;height:100%}.bar-cyan{background:var(--cyan)}.bar-green{background:var(--green)}.bar-amber{background:var(--amber)}.bar-red{background:var(--red)}.tier-box{margin-bottom:16px}.stacked-bar{display:flex;height:14px;border:1px solid var(--line);background:var(--ink);overflow:hidden;margin-bottom:10px}.tier-seg{display:block;height:100%}.tier-cache-read{background:var(--green)}.tier-fresh-input{background:var(--cyan)}.tier-cache-write{background:var(--violet)}.tier-output{background:var(--amber)}.tier-legend{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.tier-item{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}.tier-item strong{font-family:ui-monospace,monospace;color:var(--text)}.tier-dot{width:10px;height:10px;display:inline-block;flex-shrink:0}.events-table th,.events-table td{padding:7px 10px;font-size:13px}table{width:100%;border-collapse:collapse;text-align:left}th,td{padding:10px;border-bottom:1px solid var(--line)}thead th{color:var(--muted);font-size:11px;text-transform:uppercase}tbody th{font-family:ui-monospace,monospace}ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;padding:11px 0;border-bottom:1px solid var(--line)}ul.compact li{padding:7px 0}li small{display:block}.selected{color:var(--cyan)}.pending{color:var(--amber)}.trace{display:grid;grid-template-columns:auto minmax(20px,1fr) auto minmax(20px,1fr) auto minmax(20px,1fr) auto;align-items:center;gap:10px;margin:12px 0;font-family:ui-monospace,monospace}.trace>*{min-width:0;overflow-wrap:anywhere}.trace i{height:1px;background:linear-gradient(90deg,var(--cyan),var(--line));position:relative}.trace i:after{content:'›';position:absolute;right:-2px;top:-12px;color:var(--cyan)}.migration{display:flex;justify-content:space-between;gap:24px;align-items:end}.migration form{display:flex;gap:10px;align-items:end}label{color:var(--muted);font-size:12px}select,input,button{display:block;margin-top:5px;background:var(--ink);color:var(--text);border:1px solid var(--line);padding:10px 12px;font:inherit;max-width:100%}button{background:var(--cyan);color:var(--ink);font-weight:800;cursor:pointer}button:focus-visible,select:focus-visible,input:focus-visible{outline:3px solid var(--amber);outline-offset:2px}.notice{grid-column:1/-1;border-left:3px solid var(--cyan);padding:12px 16px;background:var(--panel)}.empty{color:var(--muted)}code{font-family:ui-monospace,monospace;color:var(--cyan)}footer{padding:18px 24px 40px}@media(max-width:760px){header{padding-top:32px}.target{position:static}main,.grid-two,.grid-three,.kpis,.kpis-4,.tier-legend{grid-template-columns:1fr}.wide{grid-column:auto}.migration,.migration form{display:grid}.trace{grid-template-columns:1fr}.trace i{width:28px}.table-wrap{overflow:auto}}`;
