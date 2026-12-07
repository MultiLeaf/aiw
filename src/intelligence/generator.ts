import type { ProjectProfile } from "./profile.js";
import type { ProposalRecord } from "../eval/types.js";
import { resolveGeneratedPath } from "./drift.js";

export type ResourceWriter = (path: string, content: string) => void;

/** Portable CLI invocation that works without a globally installed `aiw` binary. */
export const AIW_CLI_INVOCATION = "npx --yes --package=@multileaf/ai-workflow -- aiw";

export function generateProjectResources(
  profile: ProjectProfile,
  selected: string[],
  write: ResourceWriter,
  semanticRetrieval = false,
): void {
  const linterCommand = safeInlineValue(profile.quality.linter?.command);
  const formatterCommand = safeInlineValue(profile.quality.formatter?.command);
  const testCommands = [
    ...(profile.testing?.command ? [{ scope: "project", command: profile.testing.command }] : []),
    ...(profile.modules ?? []).flatMap((module) =>
      module.testing?.command
        ? [{ scope: `workspace ${module.path}`, command: module.testing.command }]
        : [],
    ),
  ].map(({ scope, command }) => ({ scope, command: safeInlineValue(command) }));
  const uniqueTestCommands = [
    ...new Map(
      testCommands
        .filter(({ command }) => command)
        .map(({ scope, command }) => [`${scope}:${command}`, { scope, command }]),
    ).values(),
  ];
  if (selected.includes("typescript-quality") || selected.includes("rules/project-quality"))
    write(
      resolveGeneratedPath("rules/project-quality.md"),
      `# Project Quality Rules\n\n- Use ${profile.runtime.languages.map((language) => (language === "typescript" ? "TypeScript" : language)).join(", ")} with strict typing.\n${linterCommand ? `- Run \`${linterCommand}\` before completion.\n` : ""}${formatterCommand ? `- Run \`${formatterCommand}\` before review.\n` : ""}- Keep all generated AI Workflow artifacts in English.\n`,
    );
  if (selected.includes("tdd-development") || selected.includes("rules/tdd-project-policy"))
    write(
      resolveGeneratedPath("rules/tdd-project-policy.md"),
      `# TDD Project Policy\n\n${uniqueTestCommands.map(({ scope, command }) => `- Run the ${scope} test command \`${command}\` for verification.`).join("\n")}${uniqueTestCommands.length ? "\n" : ""}- Write a failing behavioral test before implementation.\n- Refactor only after the test is green.\n`,
    );
  if (
    selected.includes("nextjs-development") ||
    selected.includes("react-best-practices") ||
    selected.includes("rules/architecture-policy")
  )
    write(
      resolveGeneratedPath("agents/project-context.md"),
      `# Project Context\n\nThis project uses ${profile.frameworks.map((framework) => (framework === "nextjs" ? "Next.js" : framework)).join(", ")}. Follow the detected project structure and existing framework conventions.\n`,
    );
  if (selected.length > 0) {
    if (semanticRetrieval)
      write(
        resolveGeneratedPath("rules/semantic-retrieval.md"),
        `# Semantic Retrieval First\n\n- Prefer the \`aiw_semantic_query\` MCP tool (when the \`ai-workflow\` MCP server is connected) or \`${AIW_CLI_INVOCATION} semantic query "<terms>"\` (hybrid BM25 + vector search) over raw grep/rg when exploring unfamiliar context or locating relevant code.\n- Pass \`--refresh\` (or \`refresh: true\`) after code edits to update changed files incrementally before querying, or \`--rerank\` when a decision model is enabled.\n- Still use grep/rg (or git grep) for exact-string matches such as identifiers, error messages, and literal paths.\n- Semantic results are retrieval aids, never confirmed facts; verify against file contents before relying on them.\n`,
      );
    const semanticContextSection = semanticRetrieval
      ? `\n## Semantic search (managed by AI Workflow)\n\nPrefer the \`aiw_semantic_query\` MCP tool (when connected; configure with \`${AIW_CLI_INVOCATION} mcp install\`) or \`${AIW_CLI_INVOCATION} semantic query "<terms>"\` (hybrid BM25 + vector search; pass \`--refresh\` after edits to update changed files incrementally) over raw \`grep\`/\`rg\` when exploring unfamiliar or conceptual code. Still use \`grep\`/\`rg\` (or \`git grep\`) for exact identifiers, error messages, and literal paths. Semantic results are retrieval aids, never confirmed facts; verify against file contents.\n`
      : "";
    write(
      resolveGeneratedPath("context/project-profile.md"),
      `# Confirmed Project Profile\n\n- Languages: ${profile.runtime.languages.join(", ") || "none detected"}\n- Frameworks: ${profile.frameworks.join(", ") || "none detected"}\n- Package manager: ${profile.packageManager}\n- All generated content is in English.\n`,
    );
    write(
      resolveGeneratedPath("context/root-context.md"),
      `# AI Workflow Project Context\n\nThis repository is managed by AI Workflow (\`.aiw/\` holds the neutral project state).\n\n- Languages: ${profile.runtime.languages.join(", ") || "none detected"}\n- Frameworks: ${profile.frameworks.join(", ") || "none detected"}\n- Package manager: ${profile.packageManager}${linterCommand ? `\n- Lint: \`${linterCommand}\`` : ""}${formatterCommand ? `\n- Format: \`${formatterCommand}\`` : ""}${uniqueTestCommands.map(({ scope, command }) => `\n- Tests (${scope}): \`${command}\``).join("")}\n\nBefore completing changes, run the project quality commands listed above. Follow installed AI Workflow skills, rules, and agents; the confirmed profile lives in \`.aiw/profile.yml\` and workflow evidence in \`.aiw/checkpoints/\`.\n\n## Context recovery (managed by AI Workflow)\n\nAfter any context compaction, reset, resume, or handoff: run \`${AIW_CLI_INVOCATION} task status\`, read the stage artifacts this workflow declares under \`.aiw/generated/\`, and do not rely on compacted chat as the source of project state.\n${semanticContextSection}`,
    );
    write(
      resolveGeneratedPath("hooks/quality-check.md"),
      `# Quality Check Hook\n\nRun the available project quality commands before completion.${linterCommand ? `\n\n- Linter: \`${linterCommand}\`` : ""}${formatterCommand ? `\n- Formatter: \`${formatterCommand}\`` : ""}${uniqueTestCommands.map(({ scope, command }) => `\n- ${scope} tests: \`${command}\``).join("")}\n`,
    );
  }
}

function safeInlineValue(value: string | undefined): string | undefined {
  return value
    ?.split("")
    .map((character) =>
      character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "`"
        ? " "
        : character,
    )
    .join("")
    .replace(/\s+/g, " ")
    .slice(0, 180);
}

/**
 * Materialize an approved evaluator proposal as a project-local resource with
 * provenance frontmatter. Only the approve path may call this (REQ-004);
 * output is always under generated/ via resolveGeneratedPath (REQ-006).
 */
export function generateProposalResource(proposal: ProposalRecord, write: ResourceWriter): void {
  if (proposal.status !== "approved")
    throw new Error(
      `Refusing to materialize proposal ${proposal.id}: only approved proposals can be materialized (status: ${proposal.status})`,
    );
  const directory = `${proposal.kind}s`;
  write(
    resolveGeneratedPath(`${directory}/${proposal.signature}.md`),
    [
      "---",
      "provenance: aiw-evaluator",
      `proposal: ${proposal.id}`,
      "---",
      "",
      `# ${proposal.title}`,
      "",
      proposal.outline,
      "",
    ].join("\n"),
  );
}
