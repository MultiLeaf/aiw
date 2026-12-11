import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockingError, blockingResultToJson } from "./core/blocking-reasons.js";
import { ciCommands } from "./commands/ci.js";
import { contextUsageCommands } from "./commands/context-usage.js";
import { evalProposalsCommands } from "./commands/eval-proposals.js";
import { generationCommands } from "./commands/generation.js";
import { intelligenceCommands } from "./commands/intelligence.js";
import { mcpCommands } from "./commands/mcp.js";
import { migrationCommands } from "./commands/migration.js";
import { packCommands } from "./commands/pack.js";
import { packagesPolicyCommands } from "./commands/packages-policy.js";
import { runtimeToolsCommands } from "./commands/runtime-tools.js";
import { sddArtifactsCommands } from "./commands/sdd-artifacts.js";
import { sddLifecycleCommands } from "./commands/sdd-lifecycle.js";
import { setupCommands } from "./commands/setup.js";
import { setupWizardCommands } from "./commands/setup-wizard.js";
import type { CommandHandler, WorkflowServices } from "./commands/types.js";
import { WORKFLOW_DIRECTORY } from "./core/constants.js";
import { withSafeProjectWrites } from "./core/files.js";
import type { CommandResult, FileSystem } from "./core/types.js";

export type { WorkflowServices } from "./commands/types.js";
export { compareVerificationPairs } from "./sdd/workflow-state.js";

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  ...sddLifecycleCommands,
  ...sddArtifactsCommands,
  ...setupCommands,
  ...setupWizardCommands,
  ...ciCommands,
  ...migrationCommands,
  ...intelligenceCommands,
  ...generationCommands,
  ...packCommands,
  ...packagesPolicyCommands,
  ...evalProposalsCommands,
  ...contextUsageCommands,
  ...runtimeToolsCommands,
  ...mcpCommands,
};

export const REGISTERED_COMMANDS: readonly string[] = Object.keys(COMMAND_HANDLERS).sort();

/**
 * Legacy v0.x top-level commands removed in v1.0.0 (V100-002).
 * Invoking any of these fails clearly with exitCode 1 and prints the canonical replacement.
 */
export const REMOVED_V0_ALIASES: Readonly<Record<string, string>> = {
  "token-usage": "aiw usage tokens",
  "task-usage": "aiw usage tasks",
  "cost-report": "aiw usage cost",
  "usage-sidecar": "aiw usage <record|report|import>",
  "context-bench": "aiw context bench",
  "context-summary": "aiw context summary",
  "context-quality": "aiw context quality",
  "audit-package": "aiw package audit",
  "verify-package": "aiw package verify",
  "organization-policy": "aiw policy init",
  "policy-check": "aiw policy check",
  parity: "removed in v1.0.0 (unused island module)",
  routing: "removed in v1.0.0 (unused island module)",
};

export function formatRemovedAliasError(command: string): string | undefined {
  if (!Object.hasOwn(REMOVED_V0_ALIASES, command)) return undefined;
  const replacement = REMOVED_V0_ALIASES[command];
  if (replacement.startsWith("aiw ")) {
    return `Command \`aiw ${command}\` was removed in v1.0.0. Use \`${replacement}\` instead.`;
  }
  return `Command \`aiw ${command}\` was ${replacement}.`;
}

function readPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version?: string;
  };
  return pkg.version ?? "0.0.0";
}

export const HELP_OUTPUT = [
  "AI Workflow CLI (aiw) — use `aiw --version` (-v) to print the installed version.",
  "",
  "Setup & migration:",
  "  aiw setup [target | --target=target] [--yes] [--dry-run] [--select=id,id] [--with-mcp|--no-mcp] [--with-hooks|--no-hooks] [--with-semantic] [--json]",
  "  aiw install [target | --target target] [--configure-models]",
  "  aiw status [--compact] [--no-update-check] | doctor [--fix] [--no-update-check] | repair | uninstall [--dry-run]",
  "  aiw target <target> [--dry-run] | rollback | migrate [--dry-run|--rollback]",
  "  aiw capabilities [--target=target]",
  "  aiw ci init [--out=.github/workflows/ai-workflow-ci.yml] [--node=20,22,24] [--with-policy|--no-policy] [--with-verify] [--dry-run] [--force] [--json]",
  "",
  "SDD workflow & gates:",
  "  aiw next [--run [--dry-run]] [--compact] [--json]",
  "  aiw scope <check|accept|keep> [--phase=intake|pre-edit|post-edit] [--files=a,b] [--reason=text] [--compact] [--json]",
  "  aiw workflow <start|status|summary|list|prune|complete|abandon> [--id=id] [--skip=s1,s2 --skip-reason=text] [--reason=text] [--compact]",
  "  aiw task <start|status|escalate|evidence> [--ticket=TEAM-123|--issue=42|--no-ticket] [--auto|--lane=adaptive|--lane=light --lane-reason=text] [--compact]",
  "  aiw brainstorm | prd | spec | adr | plan | pr [--open [--base=branch] [--draft] [--dry-run]] | diagnosis | assess",
  "  aiw gate <stage> [--observe] [--triage] [--cmd=cmd] [--trim] [--compact] | approve <stage> | reject <stage> --reason=text | skip <stage> --reason=text",
  "  aiw verify [--run|--cmd=cmd] [--all-packages] [--trim|--raw] [--compact] [--json] | trace | digest | risk assess [--compact] | self-validate --ticket=TYPE-000",
  "",
  "Project intelligence & sync:",
  "  aiw scan | map [--path=prefix] [--focus=file] [--budget=N] [--json] | confirm | recommend [--select=id,id] | generate | sync [--preview|--approve-plan=fp] [--all-skills] [--prune]",
  "  aiw semantic <status|index|query|bench|judge-context> | decision <status|triage|findings-triage|bench>",
  "  aiw standards <extract|list|confirm|reject>",
  "",
  "Packages, skills & policy:",
  "  aiw registry [--search=query] [--stacks] [--remote[=url]] [--private=name] | registry configure --file=path [--replace]",
  "  aiw pack <list|install|update|remove> [stack|pack-id] [--remote[=url]] [--allow=network:external] [--json]",
  "  aiw skills <init|list|load|clear|test|search|inspect|install|check|update> [options]",
  "  aiw package <validate|resolve|audit|verify> [--package=path] [--checksum=sha256]",
  "  aiw validate [--package=path] | resolve --package=path | update <check|apply|config> [--remote] [--prune] [--dry-run] [--compact] [--json]",
  "  aiw policy <init|check|approve> [--file=path] [--package=path] [--paths=...] | policy check-tool --tool=<name> [--from-hook] | preset --file=path [--replace]",
  "",
  "Evals & proposals:",
  "  aiw eval run --scenarios [--registry=dir] [--harness=id] [--filter=id] [--advisory]",
  "  aiw evaluate | proposals <list|show|approve|reject|suppress> | rules-candidates",
  "",
  "Context, usage & runtime:",
  "  aiw context [get|set|audit|bench|summary|quality|digest] [--layer=name --content=text] [--stage=name] [--budget-pct=N] [--compact] [--json]",
  "  aiw usage <record|import|report|tasks|cost|tokens> [options]",
  "  aiw orchestrate --plan=path [--execute] [--runner=cli] [--timeout-ms=ms] [--isolate] [--cleanup] [--max-parallel=number] [--review-loop] [--max-iterations=2] [--gate-cmd=cmd] [--max-tokens=N] | orchestrate --from-plan [--out=path]",
  "  aiw ui [--port=number] | mcp [serve|config|install|status] [--target=target] [--dry-run]",
  "  aiw telemetry <status|show|summary|purge|enable|disable> | plugin <create|validate>",
  "  aiw heartbeat [--session=id] [--transcript=path] [--json] | hooks <install|status> [--target=harness]",
].join("\n");

export async function runCommand(
  args: string[],
  root: string,
  fs: FileSystem,
  services: WorkflowServices = {},
): Promise<CommandResult> {
  const aiw = join(root, WORKFLOW_DIRECTORY);
  try {
    fs = withSafeProjectWrites(fs, root);
    const command = args[0] ?? "help";
    if (command === "--version" || command === "-v") {
      return { exitCode: 0, output: readPackageVersion() };
    }
    const removedError = formatRemovedAliasError(command);
    if (removedError) {
      return { exitCode: 1, error: removedError };
    }
    const handler = Object.hasOwn(COMMAND_HANDLERS, command)
      ? COMMAND_HANDLERS[command]
      : undefined;
    if (handler) {
      return await handler({
        args,
        root,
        aiw,
        fs,
        services,
        runSubcommand: (subArgs) => runCommand(subArgs, root, fs, services),
      });
    }
    return { exitCode: 0, output: HELP_OUTPUT };
  } catch (error) {
    if (error instanceof BlockingError && args.includes("--json")) {
      return { exitCode: 1, output: JSON.stringify(blockingResultToJson(error.result)) };
    }
    return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
}
