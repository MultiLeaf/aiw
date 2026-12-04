import { join } from "node:path";
import { approvalArtifactPath, readWorkflowState } from "../sdd/workflow-state.js";
import { digestFreshness, formatDigestLine, type ArtifactDigest } from "../sdd/digest.js";
import { APPROVAL_STAGES, processStages, type HumanApprovalStage } from "../sdd/human-approval.js";
import { parseStandardsIndex, type StandardStatus } from "../intelligence/standards.js";
import type { CommandResult, FileSystem } from "../core/types.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const MCP_RESOURCES: readonly McpResourceDefinition[] = [
  {
    uri: "aiw://profile",
    name: "Project Profile",
    description: "Confirmed and inferred repository profile (.aiw/profile.yml).",
    mimeType: "text/yaml",
  },
  {
    uri: "aiw://workflow",
    name: "Active Workflow",
    description:
      "Structured active workflow summary, stage states, artifacts, and next required action.",
    mimeType: "application/json",
  },
  {
    uri: "aiw://standards",
    name: "Project Standards",
    description: "Confirmed codebase standards and conventions (.aiw/standards/).",
    mimeType: "text/markdown",
  },
];

export interface StageDigestEntry {
  stage: HumanApprovalStage;
  state: "fresh" | "stale" | "missing";
  artifactPath?: string;
  summary: string;
  digest?: ArtifactDigest;
}

export function readStageDigests(
  aiw: string,
  fs: FileSystem,
  requestedStage?: HumanApprovalStage,
): { workflowId?: string; digests: StageDigestEntry[]; count: number; text: string } {
  let workflowId: string | undefined;
  let stages: HumanApprovalStage[];
  if (requestedStage) {
    stages = [requestedStage];
  } else if (fs.exists(resolveWorkflowFiles(aiw, fs).sessionPath)) {
    const state = readWorkflowState(aiw, fs, false);
    workflowId = state.session.workflowId;
    stages = processStages(state.ledger);
  } else {
    stages = [...APPROVAL_STAGES];
  }

  const digests: StageDigestEntry[] = [];
  for (const stage of stages) {
    const artifactPath = approvalArtifactPath(fs, aiw, stage) ?? undefined;
    const freshness = digestFreshness(aiw, fs, stage, artifactPath);
    if (!requestedStage && freshness.state === "missing") continue;
    digests.push({
      stage,
      state: freshness.state,
      ...(artifactPath ? { artifactPath } : {}),
      summary: formatDigestLine(freshness),
      ...(freshness.state !== "missing" ? { digest: freshness.digest } : {}),
    });
  }

  const lines = digests.map((entry) => entry.summary);
  const text =
    lines.length > 0
      ? lines.join("\n")
      : "No digests yet: digests appear when stages pass their gate and receive human approval.";
  return {
    ...(workflowId ? { workflowId } : {}),
    digests,
    count: digests.filter((entry) => entry.state !== "missing").length,
    text,
  };
}

export interface ProjectStandardEntry {
  topic: string;
  status: StandardStatus;
  updatedAt: string;
  path: string;
  content?: string;
}

export function readProjectStandards(
  aiw: string,
  fs: FileSystem,
  statusFilter: StandardStatus | "all" = "confirmed",
  includeContent = true,
): {
  total: number;
  filter: StandardStatus | "all";
  standards: ProjectStandardEntry[];
  text: string;
} {
  const indexPath = join(aiw, "standards/index.yml");
  const index = fs.exists(indexPath)
    ? parseStandardsIndex(fs.read(indexPath))
    : { schema: 1 as const, standards: {} };

  const allEntries = Object.entries(index.standards);
  const filtered = allEntries.filter(
    ([, entry]) => statusFilter === "all" || entry.status === statusFilter,
  );

  const standards: ProjectStandardEntry[] = filtered.map(([topic, entry]) => {
    const relPath = `.aiw/standards/${topic}.md`;
    const fullPath = join(aiw, `standards/${topic}.md`);
    const content = includeContent && fs.exists(fullPath) ? fs.read(fullPath) : undefined;
    return {
      topic,
      status: entry.status,
      updatedAt: entry.updatedAt,
      path: relPath,
      ...(content !== undefined ? { content } : {}),
    };
  });

  let text: string;
  if (allEntries.length === 0) {
    text = "No standards recorded. Run `aiw standards extract` first.";
  } else if (standards.length === 0) {
    text = `No standards with status "${statusFilter}" (${allEntries.length} total recorded).`;
  } else if (includeContent) {
    text = standards
      .map(
        (entry) =>
          entry.content?.trimEnd() ?? `# Standard: ${entry.topic}\nStatus: ${entry.status}`,
      )
      .join("\n\n---\n\n");
  } else {
    text = standards.map((entry) => `- ${entry.topic}: ${entry.status} (${entry.path})`).join("\n");
  }

  return {
    total: allEntries.length,
    filter: statusFilter,
    standards,
    text,
  };
}

export async function readMcpResource(
  uri: string,
  ctx: {
    aiw: string;
    fs: FileSystem;
    runSubcommand: (args: string[]) => Promise<CommandResult>;
  },
): Promise<{ contents: { uri: string; mimeType: string; text: string }[] } | undefined> {
  if (uri === "aiw://profile") {
    const profilePath = join(ctx.aiw, "profile.yml");
    const text = ctx.fs.exists(profilePath)
      ? ctx.fs.read(profilePath)
      : "# No .aiw/profile.yml found. Run `aiw scan` first.\n";
    return {
      contents: [{ uri, mimeType: "text/yaml", text }],
    };
  }

  if (uri === "aiw://workflow") {
    const result = await ctx.runSubcommand(["workflow", "summary", "--json"]);
    const text =
      result.exitCode === 0 && result.output
        ? result.output
        : JSON.stringify(
            {
              status: "none",
              message: result.error ?? "No active workflow.",
            },
            null,
            2,
          );
    return {
      contents: [{ uri, mimeType: "application/json", text }],
    };
  }

  if (uri === "aiw://standards") {
    const confirmed = readProjectStandards(ctx.aiw, ctx.fs, "confirmed", true);
    const text =
      confirmed.standards.length > 0
        ? confirmed.text
        : confirmed.total === 0
          ? "# Project Standards\n\nNo standards recorded yet. Run `aiw standards extract`.\n"
          : `# Project Standards\n\nNo confirmed standards yet (${confirmed.total} inferred/rejected). Run \`aiw standards confirm <topic>\` to confirm.\n`;
    return {
      contents: [{ uri, mimeType: "text/markdown", text }],
    };
  }

  return undefined;
}
