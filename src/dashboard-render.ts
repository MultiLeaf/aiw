import type { DashboardModel } from "./dashboard.js";
import { TARGETS } from "./types.js";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderWorkflowSection(model: DashboardModel): string {
  const active = model.workflow ?? null;
  const workflows = model.workflows ?? [];
  const activeBlock = active
    ? `<div class="wf-head"><div><strong>${escapeHtml(active.workflowId)}</strong> <span class="badge">${escapeHtml(active.status)}</span> <span class="badge">${escapeHtml(active.process)} · ${escapeHtml(active.lane)}</span>${active.branch ? ` <span class="badge">${escapeHtml(active.branch)}</span>` : ""}${active.ticket ? ` <span class="badge">${escapeHtml(active.ticket)}</span>` : ""}</div><small>${active.resolvedStages}/${active.totalStages} stages</small></div><p class="wf-next">${escapeHtml(active.nextAction)}</p><div class="stages">${active.stages
        .map(
          (stage) =>
            `<span class="stage stage-${escapeHtml(stage.status)}">${escapeHtml(stage.stage)}: ${escapeHtml(stage.status)}</span>`,
        )
        .join("")}</div>`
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

  return `<section class="wide"><div class="section-title"><span>Workflows</span><small>Active stage progress &amp; concurrent branch sessions</small></div>${activeBlock}${concurrent}</section>`;
}

function renderUsageSection(model: DashboardModel): string {
  const usage = model.usage;
  if (!usage || usage.entries === 0) {
    return '<section><div class="section-title"><span>Usage &amp; Tokens</span><small>Unified usage sidecar</small></div><p class="empty">No usage recorded yet. Run <code>aiw usage report</code> or install harness hooks.</p></section>';
  }
  const cachePct =
    usage.cacheHitRate !== undefined ? `${Math.round(usage.cacheHitRate * 100)}%` : "n/a";
  const models = usage.byModel
    .slice(0, 5)
    .map(
      (entry) =>
        `<li><span><strong>${escapeHtml(entry.model)}</strong><small>${escapeHtml(entry.label)}</small></span><b class="selected">${entry.tokens.toLocaleString("en-US")}</b></li>`,
    )
    .join("");
  return `<section><div class="section-title"><span>Usage &amp; Tokens</span><small>${usage.entries} entries · ${escapeHtml(usage.label)}</small></div><div class="kpis"><div><small>Total Tokens</small><strong>${usage.totalTokens.toLocaleString("en-US")}</strong></div><div><small>Fresh Input</small><strong>${usage.tiers["fresh-input"].toLocaleString("en-US")}</strong></div><div><small>Cache Hit</small><strong>${escapeHtml(cachePct)}</strong></div></div><ul>${models}</ul></section>`;
}

function renderTelemetrySection(model: DashboardModel): string {
  const telemetry = model.telemetry;
  if (!telemetry || telemetry.total === 0) {
    return '<section><div class="section-title"><span>Local Telemetry</span><small>Latency &amp; blockers</small></div><p class="empty">No local telemetry events yet. Enable with <code>aiw telemetry enable</code>.</p></section>';
  }
  const successRate = Math.round((telemetry.success / telemetry.total) * 100);
  const latency =
    telemetry.latency !== undefined
      ? `p50 ${telemetry.latency.p50Ms}ms · p95 ${telemetry.latency.p95Ms}ms`
      : "n/a";
  const blockers =
    telemetry.topBlockers.length > 0
      ? `<ul class="compact">${telemetry.topBlockers
          .slice(0, 4)
          .map(
            (b) =>
              `<li><span><strong>${escapeHtml(b.reasonCode)}</strong></span><b class="pending">${b.count}</b></li>`,
          )
          .join("")}</ul>`
      : '<p class="empty">No blocking reason codes recorded.</p>';
  return `<section><div class="section-title"><span>Local Telemetry</span><small>Latency &amp; top blockers</small></div><div class="kpis"><div><small>Events</small><strong>${telemetry.total}</strong></div><div><small>Success</small><strong>${successRate}%</strong></div><div><small>Latency</small><strong>${escapeHtml(latency)}</strong></div></div>${blockers}</section>`;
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

export function renderDashboard(model: DashboardModel, notice = ""): string {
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
  const options = TARGETS.map(
    (target) =>
      `<option value="${target}"${target === model.target ? " selected" : ""}>${target}</option>`,
  ).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(model.project)} · AI Workflow</title><style>${styles}</style></head><body><header><p class="eyebrow">AI WORKFLOW / PROJECT CONTROL</p><h1>${escapeHtml(model.project)}</h1><div class="target">Active target <strong>${escapeHtml(model.target)}</strong></div></header><main>${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ""}${renderWorkflowSection(model)}${renderUsageSection(model)}${renderTelemetrySection(model)}${renderIntegrationsSection(model)}<section><div class="section-title"><span>Profile</span><small>Confirmed project signals</small></div><div class="table-wrap"><table><thead><tr><th>Fact</th><th>Value</th><th>State</th><th>Confidence</th></tr></thead><tbody>${facts}</tbody></table></div></section><section><div class="section-title"><span>Recommendations</span><small>Capabilities matched to this repository</small></div><ul>${recommendations}</ul></section><section class="wide"><div class="section-title"><span>Traceability</span><small>Requirement → decision → task → evidence</small></div><div class="traces">${traces}</div></section><section class="wide migration"><div><div class="section-title"><span>Migration</span><small>Render neutral resources for another assistant</small></div><p>Changing target updates generated adapter files. Type <code>MIGRATE</code> to confirm.</p></div><form method="post" action="/migrate"><label>Target<select name="target">${options}</select></label><label>Confirmation<input name="confirmation" autocomplete="off" placeholder="MIGRATE" required></label><button type="submit">Migrate target</button></form></section></main><footer>Local-only dashboard · No external assets or telemetry</footer></body></html>`;
}

const styles = `:root{color-scheme:dark;--ink:#09111f;--panel:#101d30;--line:#29405d;--text:#e8f1fa;--muted:#8fa6bd;--cyan:#55d6d0;--amber:#f0b35a;--green:#65d68a}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 80% 0,#173251 0,transparent 35%),var(--ink);color:var(--text);font:15px/1.55 ui-sans-serif,system-ui,sans-serif;overflow-wrap:anywhere}header,main,footer{max-width:1180px;margin:auto;min-width:0}header{padding:52px 24px 30px;border-bottom:1px solid var(--line);position:relative}h1{font:700 clamp(2.4rem,7vw,5.5rem)/.9 ui-monospace,SFMono-Regular,monospace;letter-spacing:-.08em;margin:.2em 0;overflow-wrap:anywhere}.eyebrow,.section-title,small,footer{color:var(--muted);letter-spacing:.08em;text-transform:uppercase;font:600 11px/1.4 ui-monospace,monospace}.target{position:absolute;right:24px;bottom:32px}.target strong,.state{color:var(--cyan)}main{padding:28px 24px;display:grid;grid-template-columns:1fr 1fr;gap:18px}section{background:color-mix(in srgb,var(--panel) 88%,transparent);border:1px solid var(--line);padding:22px;min-width:0}.wide{grid-column:1/-1}.section-title{display:flex;justify-content:space-between;gap:12px;color:var(--text);margin-bottom:18px}.section-title small{color:var(--muted);text-align:right}.wf-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.wf-next{margin:8px 0 12px;color:var(--muted)}.badge{display:inline-block;padding:2px 8px;border:1px solid var(--line);font:600 11px ui-monospace,monospace;color:var(--cyan)}.stages{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}.stage{padding:4px 8px;border:1px solid var(--line);font:12px ui-monospace,monospace}.stage-approved,.stage-skipped{border-color:var(--green);color:var(--green)}.stage-pending-human{border-color:var(--amber);color:var(--amber)}.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:14px}.kpis strong{display:block;font:700 18px ui-monospace,monospace;color:var(--cyan)}.grid-two{display:grid;grid-template-columns:1fr 1fr;gap:18px}table{width:100%;border-collapse:collapse;text-align:left}th,td{padding:10px;border-bottom:1px solid var(--line)}thead th{color:var(--muted);font-size:11px;text-transform:uppercase}tbody th{font-family:ui-monospace,monospace}ul{list-style:none;padding:0;margin:0}li{display:flex;justify-content:space-between;padding:11px 0;border-bottom:1px solid var(--line)}ul.compact li{padding:7px 0}li small{display:block}.selected{color:var(--cyan)}.pending{color:var(--amber)}.trace{display:grid;grid-template-columns:auto minmax(20px,1fr) auto minmax(20px,1fr) auto minmax(20px,1fr) auto;align-items:center;gap:10px;margin:12px 0;font-family:ui-monospace,monospace}.trace>*{min-width:0;overflow-wrap:anywhere}.trace i{height:1px;background:linear-gradient(90deg,var(--cyan),var(--line));position:relative}.trace i:after{content:'›';position:absolute;right:-2px;top:-12px;color:var(--cyan)}.migration{display:flex;justify-content:space-between;gap:24px;align-items:end}.migration form{display:flex;gap:10px;align-items:end}label{color:var(--muted);font-size:12px}select,input,button{display:block;margin-top:5px;background:var(--ink);color:var(--text);border:1px solid var(--line);padding:10px 12px;font:inherit;max-width:100%}button{background:var(--cyan);color:var(--ink);font-weight:800;cursor:pointer}button:focus-visible,select:focus-visible,input:focus-visible{outline:3px solid var(--amber);outline-offset:2px}.notice{grid-column:1/-1;border-left:3px solid var(--cyan);padding:12px 16px;background:var(--panel)}.empty{color:var(--muted)}code{font-family:ui-monospace,monospace;color:var(--cyan)}footer{padding:18px 24px 40px}@media(max-width:760px){header{padding-top:32px}.target{position:static}main,.grid-two,.kpis{grid-template-columns:1fr}.wide{grid-column:auto}.migration,.migration form{display:grid}.trace{grid-template-columns:1fr}.trace i{width:28px}.table-wrap{overflow:auto}}`;
