import type { DashboardModel, DashboardUpdatePreview } from "./dashboard-model.js";

type EscapeFn = (value: string) => string;

function pctWidth(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  return Math.max(2, Math.min(100, Math.round((part / total) * 100)));
}

export function renderUpdatesHeaderBadge(model: DashboardModel): string {
  const updates = model.updates;
  if (!updates?.hasAnyUpdates) return "";
  const count =
    (updates.cliUpdateAvailable ? 1 : 0) +
    (updates.outdatedResourcesCount > 0 ? 1 : 0) +
    (updates.orphanedSkillsCount > 0 ? 1 : 0) +
    (updates.partialHooksCount > 0 ? 1 : 0) +
    updates.packUpdates.length;
  return ` <span class="badge badge-warn">Updates available (${count})</span>`;
}

export function renderUpdatesSection(
  model: DashboardModel,
  updatePreview: DashboardUpdatePreview | null | undefined,
  escapeHtml: EscapeFn,
  csrfToken?: string,
): string {
  const updates = model.updates;
  if (!updates) return "";
  const csrfInput = csrfToken
    ? `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`
    : "";
  const badgeClass = updates.hasAnyUpdates ? "badge-warn" : "badge-ok";
  const statusLabel = updates.hasAnyUpdates ? "Updates available" : "Up to date";
  const cliLabel =
    updates.cliUpdateAvailable && updates.cliLatest
      ? `v${updates.cliCurrent} -> v${updates.cliLatest}`
      : `v${updates.cliCurrent}`;

  const driftTotal =
    updates.outdatedResourcesCount + updates.orphanedSkillsCount + updates.partialHooksCount;
  const actions = csrfToken
    ? `<div class="sync-toolbar"><div class="stage-actions">` +
      `<form method="post" action="/updates/check" class="inline-form">${csrfInput}<button type="submit" class="btn-secondary">Check remote updates</button></form>` +
      `<form method="post" action="/updates/preview" class="inline-form">${csrfInput}<input type="hidden" name="prune" value="true"><button type="submit" class="btn-secondary">Preview upgrade (--prune)</button></form>` +
      `<form method="post" action="/updates/apply" class="inline-form">${csrfInput}<input type="hidden" name="prune" value="true"><button type="submit">Apply safe upgrade (--prune)</button></form>` +
      `</div><span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span></div>`
    : `<p class="wf-next"><span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span></p>`;

  const items: string[] = [];
  if (updates.cliUpdateAvailable && updates.cliLatest) {
    items.push(
      `<li><span><strong>CLI package</strong><small>@multileaf/ai-workflow</small></span><b class="pending">${escapeHtml(`v${updates.cliCurrent} -> v${updates.cliLatest}`)}</b></li>`,
    );
  }
  if (updates.outdatedResourcesCount > 0) {
    items.push(
      `<li><span><strong>Outdated bundled resources</strong><small>Drift-safe local upgrade ready</small></span><b class="pending">${updates.outdatedResourcesCount} file(s)</b></li>`,
    );
  }
  if (updates.orphanedSkillsCount > 0) {
    items.push(
      `<li><span><strong>Legacy on-demand skills</strong><small>Still materialized in harness dir (run --prune)</small></span><b class="pending">${updates.orphanedSkillsCount} skill(s)</b></li>`,
    );
  }
  if (updates.partialHooksCount > 0) {
    items.push(
      `<li><span><strong>Partial harness hooks</strong><small>Missing lifecycle events</small></span><b class="pending">${updates.partialHooksCount} target(s)</b></li>`,
    );
  }
  for (const pack of updates.packUpdates) {
    items.push(
      `<li><span><strong>Stack pack: ${escapeHtml(pack.slug)}</strong><small>Curated pack update</small></span><b class="pending">${escapeHtml(`${pack.installed} -> ${pack.latest}`)}</b></li>`,
    );
  }

  const listHtml = items.length
    ? `<ul class="compact">${items.join("")}</ul>`
    : '<p class="empty">CLI, workspace resources, skills, and packs are up to date.</p>';

  const previewHtml = updatePreview
    ? `<details class="artifact" open><summary>Upgrade dry-run preview (${updatePreview.prune ? "with --prune" : "no prune"} · ${escapeHtml(updatePreview.generatedAt)})</summary><pre>${escapeHtml(updatePreview.output)}</pre></details>`
    : "";

  return `<section class="wide"><div class="section-title"><span>Updates &amp; Lifecycle</span><small>Mode: ${escapeHtml(updates.mode)} · Channel: ${escapeHtml(updates.channel)} · TTL: ${updates.checkIntervalHours}h</small></div>${actions}<div class="kpis kpis-4"><div><small>CLI Version</small><strong>${escapeHtml(cliLabel)}</strong></div><div><small>Workspace Drift</small><strong>${driftTotal}</strong></div><div><small>Pack Updates</small><strong>${updates.packUpdates.length}</strong></div><div><small>Last Remote Check</small><strong>${escapeHtml(updates.checkedAt ? updates.checkedAt.slice(0, 10) : "local-only")}</strong></div></div>${listHtml}${previewHtml}</section>`;
}

export function renderContextHygieneSection(model: DashboardModel, escapeHtml: EscapeFn): string {
  const audit = model.contextHygiene;
  if (!audit) return "";
  const statusBadge =
    audit.status === "pass" ? "badge-ok" : audit.status === "warn" ? "badge-warn" : "badge-err";
  const total = Math.max(1, audit.totals.fixedStartupTokens);
  const rootPct = pctWidth(audit.totals.rootTokens, total);
  const rulesPct = pctWidth(audit.totals.globalRuleTokens, total);
  const skillsPct = pctWidth(audit.totals.skillIndexTokens, total);
  const mcpPct = pctWidth(audit.totals.mcpSchemaTokens, total);

  const layerBar =
    `<div class="tier-box"><div class="stacked-bar">` +
    (audit.totals.rootTokens > 0
      ? `<span class="tier-seg tier-fresh-input" style="width:${rootPct}%" title="Root files"></span>`
      : "") +
    (audit.totals.globalRuleTokens > 0
      ? `<span class="tier-seg tier-cache-write" style="width:${rulesPct}%" title="Global rules"></span>`
      : "") +
    (audit.totals.skillIndexTokens > 0
      ? `<span class="tier-seg tier-cache-read" style="width:${skillsPct}%" title="Skill index"></span>`
      : "") +
    (audit.totals.mcpSchemaTokens > 0
      ? `<span class="tier-seg tier-output" style="width:${mcpPct}%" title="MCP schemas"></span>`
      : "") +
    `</div><div class="tier-legend">` +
    `<div class="tier-item"><i class="tier-dot tier-fresh-input"></i><span>Root</span><strong>~${audit.totals.rootTokens} tok</strong></div>` +
    `<div class="tier-item"><i class="tier-dot tier-cache-write"></i><span>Global rules</span><strong>~${audit.totals.globalRuleTokens} tok</strong></div>` +
    `<div class="tier-item"><i class="tier-dot tier-cache-read"></i><span>Skill index</span><strong>~${audit.totals.skillIndexTokens} tok</strong></div>` +
    `<div class="tier-item"><i class="tier-dot tier-output"></i><span>MCP schemas</span><strong>~${audit.totals.mcpSchemaTokens} tok</strong></div>` +
    `</div></div>`;

  const findingsHtml = audit.findings.length
    ? `<ul class="compact">${audit.findings
        .map(
          (finding) =>
            `<li><span><strong>[${escapeHtml(finding.code)}]</strong> ${escapeHtml(finding.message)}<small>${escapeHtml(finding.remediation)}</small></span><b class="${finding.severity === "error" ? "badge-err" : "pending"}">${finding.estimatedSavingsTokens ? `save ~${finding.estimatedSavingsTokens} tok` : escapeHtml(finding.severity)}</b></li>`,
        )
        .join("")}</ul>`
    : '<p class="empty">Static context is lean and prompt-cache safe (0 findings).</p>';

  return `<section class="wide"><div class="section-title"><span>Static Context Budget &amp; Prompt-Cache</span><small>Budget ${audit.budgetPct}% (${audit.budgetTokens} tok) · ${audit.cacheStability.checkedFiles} static file(s)</small></div><div class="kpis kpis-4"><div><small>Fixed Startup Tax</small><strong>~${audit.totals.fixedStartupTokens} tok</strong></div><div><small>Window Share</small><strong>${audit.totals.fixedStartupPct.toFixed(2)}%</strong></div><div><small>Prompt Cache</small><strong>${audit.cacheStability.stable ? "STABLE" : "VOLATILE"}</strong></div><div><small>Status / Findings</small><strong class="${statusBadge}">${escapeHtml(audit.status.toUpperCase())} (${audit.findings.length})</strong></div></div>${layerBar}${findingsHtml}</section>`;
}

export function renderSkillRouterSection(model: DashboardModel, escapeHtml: EscapeFn): string {
  const router = model.skillRouter;
  if (!router) return "";
  const guardHtml = router.activeGuard
    ? `<div class="stage-card"><div class="stage-card-head"><strong>Active Skill Guard: <code>${escapeHtml(router.activeGuard.skill)}</code></strong><span class="badge ${router.activeGuard.mode === "read-only" ? "badge-warn" : "badge-ok"}">${escapeHtml(router.activeGuard.mode)}</span></div><p class="wf-next">Allowed tools: <code>${escapeHtml((router.activeGuard.allowedTools ?? []).join(", ") || "default")}</code> · Hook PreToolUse: <code>${router.skillGuardHookInstalled ? "installed" : "not installed"}</code></p></div>`
    : `<p class="wf-next">Active skill guard: <code>none</code> · PreToolUse skill guard hook: <code>${router.skillGuardHookInstalled ? "installed" : "not installed"}</code></p>`;

  const evalBadge = router.evalHealth
    ? `${router.evalHealth.passed ? "PASS" : "FAIL"} (${router.evalHealth.passedSkills}/${router.evalHealth.totalSkills}, P=${router.evalHealth.precision.toFixed(2)} R=${router.evalHealth.recall.toFixed(2)})`
    : "n/a";

  const skillRows = router.skills
    .map(
      (skill) =>
        `<li><span><strong>${escapeHtml(skill.id)}</strong><small>mode=${escapeHtml(skill.mode)} · ~${skill.indexTokens} index tok</small></span><b class="${skill.exposure === "core" ? "selected" : "pending"}">${escapeHtml(skill.exposure)}</b></li>`,
    )
    .join("");

  return `<section class="wide"><div class="section-title"><span>Scoped Skill Router &amp; Eval Health</span><small>Progressive core exposure + on-demand catalog</small></div><div class="kpis kpis-4"><div><small>Exposure Mode</small><strong>${escapeHtml(router.exposureMode)}</strong></div><div><small>Core / On-Demand</small><strong>${router.coreCount} / ${router.onDemandCount}</strong></div><div><small>Index Savings</small><strong>-${router.savingsPct}%</strong></div><div><small>Skill Eval Suite</small><strong>${escapeHtml(evalBadge)}</strong></div></div>${guardHtml}<details class="artifact"><summary>Inspect skill catalog (${router.totalSkills} skills)</summary><ul class="compact">${skillRows}</ul></details></section>`;
}

export function renderReviewLoopsAndLogsSection(
  model: DashboardModel,
  escapeHtml: EscapeFn,
): string {
  const runs = model.reviewLoops ?? [];
  const logs = model.rawLogs ?? [];

  const runsHtml = runs.length
    ? runs
        .map((run) => {
          const taskRows = run.tasks
            .map((task) => {
              const badges = [
                task.reviewVerdict ? `verdict=${task.reviewVerdict}` : "",
                task.iterations !== undefined ? `iter=${task.iterations}` : "",
                task.reviewerAgent ? `reviewer=${task.reviewerAgent}` : "",
                task.circuitBreaker ? `breaker=${task.circuitBreaker}` : "",
                task.escalatedToHuman ? "human-escalation" : "",
              ]
                .filter(Boolean)
                .join(" · ");
              return `<li><span><strong>${escapeHtml(task.id)}</strong><small>${escapeHtml(badges || task.detail)}</small></span><b class="${task.status === "completed" ? "selected" : "pending"}">${escapeHtml(task.status)}</b></li>`;
            })
            .join("");
          return `<div class="stage-card"><div class="stage-card-head"><strong>Plan <code>${escapeHtml(run.planId)}</code></strong><small>${run.wallClockMs !== undefined ? `${run.wallClockMs}ms` : escapeHtml(run.file)}</small></div><ul class="compact">${taskRows}</ul></div>`;
        })
        .join("")
    : '<p class="empty">No orchestration or bounded review loop runs recorded under <code>.aiw/checkpoints/</code>.</p>';

  const logsHtml = logs.length
    ? logs
        .map(
          (entry) =>
            `<details class="artifact"><summary><code>${escapeHtml(entry.name)}</code> (${entry.bytes} bytes)</summary><pre>${escapeHtml(entry.preview)}</pre><p class="artifact-meta"><a href="/api/log?name=${encodeURIComponent(entry.name)}">Open full log JSON</a></p></details>`,
        )
        .join("")
    : '<p class="empty">No trimmed verification raw logs under <code>.aiw/logs/</code> yet. Run <code>aiw verify --run --trim</code>.</p>';

  return `<section class="wide"><div class="section-title"><span>Bounded Review Loops &amp; Verification Logs</span><small>Adversarial review history and path-confined raw logs</small></div><div class="grid-two"><div class="stack-col"><small class="subhead">Bounded Review Loops (${runs.length})</small>${runsHtml}</div><div class="stack-col"><small class="subhead">Raw Verification Logs (${logs.length})</small>${logsHtml}</div></div></section>`;
}
