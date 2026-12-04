import { USAGE_TIERS, type UsageTier } from "../observability/usage-sidecar.js";
import type { DashboardModel } from "./dashboard-model.js";

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 100) return 100;
  return Number(value.toFixed(1));
}

function pctWidth(part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  return clampPct((part / whole) * 100);
}

const TIER_LABELS: Record<UsageTier, string> = {
  "cache-read": "Cache read",
  "fresh-input": "Fresh input",
  "cache-write": "Cache write",
  output: "Output",
};

function renderBarList(
  items: { label: string; meta?: string; valueText: string; pct: number; tone?: string }[],
  escapeHtml: (value: string) => string,
): string {
  return `<ul class="bar-list">${items
    .map(
      (item) =>
        `<li><div class="bar-head"><span><strong>${escapeHtml(item.label)}</strong>${item.meta ? ` <small>${escapeHtml(item.meta)}</small>` : ""}</span><b>${escapeHtml(item.valueText)}</b></div><div class="bar-track"><span class="bar-fill ${item.tone ?? "bar-cyan"}" style="width:${clampPct(item.pct)}%"></span></div></li>`,
    )
    .join("")}</ul>`;
}

export function renderUsageSection(
  model: DashboardModel,
  escapeHtml: (value: string) => string,
): string {
  const usage = model.usage;
  if (!usage || usage.entries === 0) {
    return '<section class="wide"><div class="section-title"><span>Usage &amp; Tokens</span><small>Unified usage sidecar</small></div><p class="empty">No usage recorded yet. Run <code>aiw usage report</code> or install harness hooks.</p></section>';
  }

  const cachePct =
    usage.cacheHitRate !== undefined ? `${Math.round(usage.cacheHitRate * 100)}%` : "n/a";
  const labelBadge =
    usage.label === "measured"
      ? '<span class="badge badge-ok">measured</span>'
      : '<span class="badge badge-warn">estimated</span>';

  const stackedSegments = USAGE_TIERS.map((tier) => {
    const tokens = usage.tiers[tier];
    const width = pctWidth(tokens, usage.totalTokens);
    return width > 0
      ? `<span class="tier-seg tier-${tier}" style="width:${width}%" title="${TIER_LABELS[tier]}: ${tokens.toLocaleString("en-US")} (${width}%)"></span>`
      : "";
  }).join("");

  const tierLegend = `<div class="tier-legend">${USAGE_TIERS.map((tier) => {
    const tokens = usage.tiers[tier];
    const share = pctWidth(tokens, usage.totalTokens);
    return `<div class="tier-item"><span class="tier-dot tier-${tier}"></span><span>${TIER_LABELS[tier]}</span><strong>${tokens.toLocaleString("en-US")}</strong><small>${share}%</small></div>`;
  }).join("")}</div>`;

  const maxModel = usage.byModel[0]?.tokens ?? 1;
  const modelsBlock = usage.byModel.length
    ? `<div><small class="subhead">By Model</small>${renderBarList(
        usage.byModel.slice(0, 6).map((entry) => ({
          label: entry.model,
          meta: entry.label,
          valueText: entry.tokens.toLocaleString("en-US"),
          pct: pctWidth(entry.tokens, maxModel),
          tone: "bar-cyan",
        })),
        escapeHtml,
      )}</div>`
    : "";

  const attributionItems = [
    ...usage.byHarness.slice(0, 4).map((entry) => ({
      label: entry.harness,
      meta: `harness · ${entry.label}`,
      tokens: entry.tokens,
    })),
    ...usage.byProvider.slice(0, 4).map((entry) => ({
      label: entry.provider,
      meta: `provider · ${entry.label}`,
      tokens: entry.tokens,
    })),
  ];
  const maxAttribution = attributionItems.reduce((m, item) => Math.max(m, item.tokens), 1);
  const attributionBlock = attributionItems.length
    ? `<div><small class="subhead">By Harness &amp; Provider</small>${renderBarList(
        attributionItems.map((item) => ({
          label: item.label,
          meta: item.meta,
          valueText: item.tokens.toLocaleString("en-US"),
          pct: pctWidth(item.tokens, maxAttribution),
          tone: "bar-green",
        })),
        escapeHtml,
      )}</div>`
    : "";

  const scopeItems = [
    ...(usage.byWorkflow ?? []).slice(0, 4).map((entry) => ({
      label: entry.workflow,
      meta: `workflow · ${entry.label}`,
      tokens: entry.tokens,
    })),
    ...(usage.byCommand ?? []).slice(0, 4).map((entry) => ({
      label: entry.command,
      meta: `command · ${entry.label}`,
      tokens: entry.tokens,
    })),
  ];
  const maxScope = scopeItems.reduce((m, item) => Math.max(m, item.tokens), 1);
  const scopeBlock = scopeItems.length
    ? `<div><small class="subhead">By Workflow &amp; Command</small>${renderBarList(
        scopeItems.map((item) => ({
          label: item.label,
          meta: item.meta,
          valueText: item.tokens.toLocaleString("en-US"),
          pct: pctWidth(item.tokens, maxScope),
          tone: "bar-amber",
        })),
        escapeHtml,
      )}</div>`
    : "";

  return `<section class="wide"><div class="section-title"><span>Usage &amp; Tokens ${labelBadge}</span><small>${usage.entries} entries · multi-tier honest accounting</small></div><div class="kpis kpis-4"><div><small>Total Tokens</small><strong>${usage.totalTokens.toLocaleString("en-US")}</strong></div><div><small>Cache Hit Rate</small><strong>${escapeHtml(cachePct)}</strong></div><div><small>Fresh Input</small><strong>${usage.tiers["fresh-input"].toLocaleString("en-US")}</strong></div><div><small>Output</small><strong>${usage.tiers.output.toLocaleString("en-US")}</strong></div></div><div class="tier-box"><small class="subhead">Billing Tier Breakdown</small><div class="stacked-bar" role="img" aria-label="Token billing tier breakdown">${stackedSegments}</div>${tierLegend}</div><div class="grid-three">${modelsBlock}${attributionBlock}${scopeBlock}</div></section>`;
}

export function renderTelemetrySection(
  model: DashboardModel,
  escapeHtml: (value: string) => string,
  csrfToken?: string,
): string {
  const telemetry = model.telemetry;
  const state = model.telemetryState;
  const enabled = state?.enabled ?? false;
  const total = telemetry?.total ?? 0;
  const cap = telemetry?.cap ?? 200;

  const statusBadge = enabled
    ? '<span class="badge badge-ok">enabled</span>'
    : '<span class="badge badge-warn">disabled</span>';
  const privacyMeta = state
    ? `commands: ${state.includeCommand ? "on" : "off"} · outcomes: ${state.includeOutcome ? "on" : "off"}`
    : "local buffer only";

  let toolbar = "";
  if (csrfToken) {
    const csrfInput = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
    const toggleAction = enabled ? "disable" : "enable";
    const toggleLabel = enabled ? "Disable telemetry" : "Enable telemetry";
    const toggleBtnClass = enabled ? "btn-secondary" : "";
    const toggleForm = `<form method="post" action="/telemetry/toggle" class="inline-form">${csrfInput}<input type="hidden" name="action" value="${toggleAction}"><button type="submit"${toggleBtnClass ? ` class="${toggleBtnClass}"` : ""}>${toggleLabel}</button></form>`;
    const purgeForm =
      total > 0
        ? `<form method="post" action="/telemetry/purge" class="inline-form">${csrfInput}<button type="submit" class="btn-secondary">Purge buffer (${total})</button></form>`
        : "";
    toolbar = `<div class="telemetry-toolbar"><div>${statusBadge} <span class="badge">buffer ${total}/${cap}</span> <small>${escapeHtml(privacyMeta)}</small></div><div class="stage-actions">${toggleForm}${purgeForm}</div></div>`;
  }

  if (!telemetry || telemetry.total === 0) {
    return `<section class="wide"><div class="section-title"><span>Local Telemetry</span><small>Command volume, latency, friction &amp; blockers (local-only)</small></div>${toolbar}<p class="empty">No local telemetry events buffered yet.${enabled ? " Run any <code>aiw</code> command to populate local metrics." : " Enable with <code>aiw telemetry enable</code> or the button above."}</p></section>`;
  }

  const decided = telemetry.success + telemetry.failure;
  const successLabel = decided > 0 ? `${Math.round(telemetry.successRate * 100)}%` : "excluded";
  const outcomeDetail =
    decided > 0
      ? `${telemetry.success} ok · ${telemetry.failure} fail${telemetry.unrecordedOutcome ? ` · ${telemetry.unrecordedOutcome} n/a` : ""}`
      : `${telemetry.unrecordedOutcome} unrecorded`;
  const latencyLabel =
    telemetry.latency !== undefined
      ? `p50 ${telemetry.latency.p50Ms}ms · p95 ${telemetry.latency.p95Ms}ms`
      : "n/a";
  const latencyDetail =
    telemetry.latency !== undefined
      ? `max ${telemetry.latency.maxMs}ms (${telemetry.latency.count} timed)`
      : "no timed events";
  const blockerTotal = telemetry.topBlockers.reduce((sum, item) => sum + item.count, 0);

  const maxCmdTotal = telemetry.topCommands[0]?.total ?? 1;
  const commandsChart = telemetry.topCommands.length
    ? `<div><small class="subhead">Command Volume &amp; Outcomes</small><ul class="bar-list">${telemetry.topCommands
        .slice(0, 8)
        .map((cmd) => {
          const okPct = pctWidth(cmd.success, maxCmdTotal);
          const failPct = pctWidth(cmd.failure, maxCmdTotal);
          const otherPct = pctWidth(cmd.total - cmd.success - cmd.failure, maxCmdTotal);
          const timing =
            cmd.avgMs !== undefined
              ? `avg ${cmd.avgMs}ms${cmd.maxMs !== undefined ? ` · max ${cmd.maxMs}ms` : ""}`
              : "no timing";
          const failBadge =
            cmd.failure > 0
              ? ` <span class="badge badge-err">${Math.round(cmd.failureRate * 100)}% fail</span>`
              : "";
          return `<li><div class="bar-head"><span><strong>${escapeHtml(cmd.command)}</strong>${failBadge}<small>${escapeHtml(timing)}</small></span><b>${cmd.total} (${cmd.success} ok / ${cmd.failure} fail)</b></div><div class="bar-track bar-split">${okPct > 0 ? `<span class="bar-fill bar-green" style="width:${okPct}%"></span>` : ""}${failPct > 0 ? `<span class="bar-fill bar-red" style="width:${failPct}%"></span>` : ""}${otherPct > 0 ? `<span class="bar-fill bar-cyan" style="width:${otherPct}%"></span>` : ""}</div></li>`;
        })
        .join("")}</ul></div>`
    : "";

  const maxBlocker = telemetry.topBlockers[0]?.count ?? 1;
  const blockersBlock =
    telemetry.topBlockers.length > 0
      ? renderBarList(
          telemetry.topBlockers.slice(0, 6).map((b) => ({
            label: b.reasonCode,
            valueText: String(b.count),
            pct: pctWidth(b.count, maxBlocker),
            tone: "bar-amber",
          })),
          escapeHtml,
        )
      : '<p class="empty">No blocking reason codes recorded.</p>';

  const frictionBlock =
    telemetry.friction.length > 0
      ? renderBarList(
          telemetry.friction.slice(0, 5).map((item) => ({
            label: item.command,
            meta: `${item.failure}/${item.total} failed`,
            valueText: `${Math.round(item.failureRate * 100)}%`,
            pct: clampPct(item.failureRate * 100),
            tone: "bar-red",
          })),
          escapeHtml,
        )
      : '<p class="empty">No failed commands in local buffer.</p>';

  const targets = telemetry.byTarget ?? [];
  const maxTarget = targets[0]?.total ?? 1;
  const targetBlock =
    targets.length > 0
      ? `<div><small class="subhead">By Target</small>${renderBarList(
          targets.map((item) => ({
            label: item.target,
            meta: `${item.success} ok · ${item.failure} fail`,
            valueText: String(item.total),
            pct: pctWidth(item.total, maxTarget),
            tone: "bar-cyan",
          })),
          escapeHtml,
        )}</div>`
      : "";

  const recentEvents = state?.recentEvents ?? [];
  const recentBlock =
    recentEvents.length > 0
      ? `<details class="artifact"><summary>Recent buffered events (${recentEvents.length} shown of ${telemetry.total})</summary><div class="table-wrap"><table class="events-table"><thead><tr><th>Command</th><th>Outcome</th><th>Duration</th><th>Target</th><th>Blocker</th></tr></thead><tbody>${recentEvents
          .map((ev) => {
            const outcomeClass =
              ev.outcome === "failure" ? "badge-err" : ev.outcome === "success" ? "badge-ok" : "";
            const outcomeText = ev.outcome ?? "excluded";
            return `<tr><th>${escapeHtml(ev.command ?? "excluded")}</th><td><span class="badge ${outcomeClass}">${escapeHtml(outcomeText)}</span></td><td>${ev.durationMs !== undefined ? `${ev.durationMs}ms` : "—"}</td><td>${escapeHtml(ev.target ?? "—")}</td><td>${ev.reasonCode ? `<code>${escapeHtml(ev.reasonCode)}</code>` : "—"}</td></tr>`;
          })
          .join(
            "",
          )}</tbody></table></div><p class="artifact-meta"><a href="/api/telemetry">Open JSON telemetry view</a></p></details>`
      : "";

  return `<section class="wide"><div class="section-title"><span>Local Telemetry</span><small>Command volume, latency, friction &amp; blockers (local-only)</small></div>${toolbar}<div class="kpis kpis-4"><div><small>Buffered Events</small><strong>${telemetry.total} / ${telemetry.cap}</strong><small>${Math.round((telemetry.total / telemetry.cap) * 100)}% buffer fill</small></div><div><small>Success Rate</small><strong>${escapeHtml(successLabel)}</strong><small>${escapeHtml(outcomeDetail)}</small></div><div><small>Latency</small><strong>${escapeHtml(latencyLabel)}</strong><small>${escapeHtml(latencyDetail)}</small></div><div><small>Blockers</small><strong>${blockerTotal}</strong><small>${telemetry.topBlockers.length} distinct code${telemetry.topBlockers.length === 1 ? "" : "s"}</small></div></div><div class="grid-two">${commandsChart}<div class="stack-col"><div><small class="subhead">Friction Hotspots</small>${frictionBlock}</div><div><small class="subhead">Top Blocking Reasons</small>${blockersBlock}</div>${targetBlock}</div></div>${recentBlock}</section>`;
}
