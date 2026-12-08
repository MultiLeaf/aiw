import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import { effectiveLane, processStages, type EffectiveWorkflowLane } from "../sdd/human-approval.js";
import { assessRisk, collectWorkingTreeChanges, hasCoveringTest } from "../sdd/risk-assess.js";
import { parseTraceabilityGraph } from "../sdd/traceability.js";
import type { FileSystem } from "../core/types.js";
import { detectWorkflowScope, resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { parseLightEvidence, readWorkflowState } from "../sdd/workflow-state.js";

export type GitHubIssue = {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: string;
};

export type GitHubPrInput = {
  title: string;
  body: string;
  base?: string;
  draft?: boolean;
};

export type GitHubPrResult = {
  url: string;
  action: "created" | "updated";
};

export interface GitHubBridgeClient {
  fetchIssue(issueNumber: number, root: string): GitHubIssue;
  openOrUpdatePr(input: GitHubPrInput, root: string): GitHubPrResult;
}

export function parseIssueNumber(raw: string): number {
  const cleaned = raw.trim().replace(/^#/, "");
  if (!/^[1-9]\d*$/.test(cleaned)) {
    throw new Error(
      `Invalid GitHub issue number: '${raw}'. Expected a positive integer (e.g. 42).`,
    );
  }
  return Number(cleaned);
}

export function issueTicketId(issueNumber: number): string {
  return `GH-${issueNumber}`;
}

export function formatImportedIssueMarkdown(issue: GitHubIssue): string {
  return [
    `# Issue #${issue.number}: ${issue.title}`,
    "",
    `- **URL:** ${issue.url}`,
    `- **State:** ${issue.state}`,
    `- **Labels:** ${issue.labels.length ? issue.labels.join(", ") : "none"}`,
    "",
    "## Description",
    "",
    issue.body.trim() || "_No description provided._",
    "",
  ].join("\n");
}

function runGh(args: string[], cwd: string): string {
  try {
    return execFileSync("gh", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const detail = (err.stderr ?? err.message ?? "gh CLI failed").trim();
    throw new Error(`GitHub CLI (gh) failed: ${detail}`, { cause: error });
  }
}

export const nodeGitHubBridge: GitHubBridgeClient = {
  fetchIssue(issueNumber, root): GitHubIssue {
    const raw = runGh(
      ["issue", "view", String(issueNumber), "--json", "number,title,body,url,labels,state"],
      root,
    );
    const parsed = JSON.parse(raw) as {
      number?: number;
      title?: string;
      body?: string;
      url?: string;
      labels?: Array<{ name?: string } | string>;
      state?: string;
    };
    if (typeof parsed.number !== "number" || typeof parsed.title !== "string") {
      throw new Error(`Unexpected response from gh issue view #${issueNumber}.`);
    }
    const labels = (parsed.labels ?? [])
      .map((entry) => (typeof entry === "string" ? entry : (entry?.name ?? "")))
      .filter(Boolean);
    return {
      number: parsed.number,
      title: parsed.title,
      body: parsed.body ?? "",
      url: parsed.url ?? `#${parsed.number}`,
      labels,
      state: parsed.state ?? "OPEN",
    };
  },

  openOrUpdatePr(input, root): GitHubPrResult {
    try {
      const existingRaw = runGh(["pr", "view", "--json", "url,state"], root);
      const existing = JSON.parse(existingRaw) as { url?: string; state?: string };
      if (existing.url && existing.state === "OPEN") {
        runGh(["pr", "edit", "--title", input.title, "--body", input.body], root);
        return { url: existing.url, action: "updated" };
      }
    } catch {
      // No open PR on current branch yet; proceed to create one.
    }
    const createArgs = ["pr", "create", "--title", input.title, "--body", input.body];
    if (input.base) createArgs.push("--base", input.base);
    if (input.draft) createArgs.push("--draft");
    const output = runGh(createArgs, root);
    const urlMatch = output.match(/https:\/\/\S+/);
    return { url: urlMatch?.[0] ?? output, action: "created" };
  },
};

export type PrBodySummary = {
  title: string;
  body: string;
  branch?: string;
  ticket?: string;
};

export function composeWorkflowPrSummary(
  fs: FileSystem,
  root: string,
  aiw: string,
  explicitTitle?: string,
): PrBodySummary {
  const scope = detectWorkflowScope(root);
  const { sessionPath } = resolveWorkflowFiles(aiw, fs, { root });
  const hasWorkflow = fs.exists(sessionPath);

  let ticket: string | undefined;
  let workflowId: string | undefined;
  let sessionTitle: string | undefined;
  let lane: EffectiveWorkflowLane | undefined;
  const stageLines: string[] = [];
  const traceLines: string[] = [];
  const verificationLines: string[] = [];

  if (hasWorkflow) {
    const { session, ledger } = readWorkflowState(aiw, fs, false);
    ticket = session.ticket;
    workflowId = session.workflowId;
    sessionTitle = session.title;
    lane = effectiveLane(session);

    if (lane === "light") {
      const evidencePath = join(aiw, `checkpoints/task-light-${session.workflowId}.yml`);
      if (fs.exists(evidencePath)) {
        const evidence = parseLightEvidence(fs.read(evidencePath));
        for (const entry of evidence.entries) {
          verificationLines.push(`- ${entry.note}`);
        }
      }
    } else {
      for (const stage of processStages(ledger)) {
        const record = ledger.stages[stage];
        stageLines.push(
          `| \`${stage}\` | ${record?.status ?? "pending"} | ${record?.qualityGate ?? "pending"} |`,
        );
      }
      const tracePath = resolveStageArtifact(fs, aiw, "traceability", session.workflowId).path;
      if (fs.exists(tracePath)) {
        try {
          const graph = parseTraceabilityGraph(fs.read(tracePath));
          const uniqueTasks = new Set(graph.links.flatMap((link) => link.tasks));
          const uniqueDecisions = new Set(graph.links.flatMap((link) => link.decisions));
          traceLines.push(
            `- Requirements tracked: **${graph.links.length}**`,
            `- Implementation tasks linked: **${uniqueTasks.size}**`,
            `- Decisions (ADRs): **${uniqueDecisions.size}**`,
          );
        } catch {
          // Ignore malformed traceability file when composing advisory PR summary.
        }
      }
      const verificationPath = resolveStageArtifact(
        fs,
        aiw,
        "verification",
        session.workflowId,
      ).path;
      if (fs.exists(verificationPath)) {
        verificationLines.push(`- Verification report recorded at \`${verificationPath}\``);
      }
    }
  }

  // Risk assessment over current working tree changes (non-blocking)
  const changed = collectWorkingTreeChanges(root) ?? [];
  const riskSection: string[] = [];
  if (changed.length > 0) {
    const assessment = assessRisk(
      changed.map((path) => ({ path })),
      { hasCoveringTest: hasCoveringTest(root, fs) },
    );
    const reasons = assessment.reasons
      .slice(0, 4)
      .map((r) => `\`${r.code}\`${r.path ? ` (${r.path})` : ""}`)
      .join(", ");
    riskSection.push(
      `- **Tier:** \`${assessment.tier}\` (${changed.length} changed file(s))`,
      ...(reasons ? [`- **Signals:** ${reasons}`] : []),
    );
  } else {
    riskSection.push("- **Tier:** `passive` (working tree clean; verify committed diff in CI)");
  }

  const title =
    explicitTitle ?? sessionTitle ?? (ticket ? `${ticket}: Pull Request` : "Pull Request");
  const ghIssueMatch = ticket ? /^GH-(\d+)$/.exec(ticket) : null;

  const sections: string[] = [
    `## Summary`,
    "",
    ...(ticket ? [`- **Ticket:** ${ticket}`] : []),
    ...(workflowId ? [`- **Workflow:** \`${workflowId}\`${lane ? ` (${lane} lane)` : ""}`] : []),
    ...(scope?.branch ? [`- **Branch:** \`${scope.branch}\``] : []),
    ...(ghIssueMatch ? ["", `Closes #${ghIssueMatch[1]}`] : []),
    "",
    "## Risk Assessment",
    "",
    ...riskSection,
  ];

  if (traceLines.length > 0) {
    sections.push("", "## Traceability", "", ...traceLines);
  }

  if (stageLines.length > 0) {
    sections.push(
      "",
      "## SDD Workflow Stages",
      "",
      "| Stage | Status | Gate |",
      "| --- | --- | --- |",
      ...stageLines,
    );
  }

  if (verificationLines.length > 0) {
    sections.push("", "## Verification Evidence", "", ...verificationLines);
  }

  return {
    title,
    body: `${sections.join("\n")}\n`,
    ...(scope?.branch ? { branch: scope.branch } : {}),
    ...(ticket ? { ticket } : {}),
  };
}
