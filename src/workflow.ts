import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockingError, blockingResultToJson } from "./blocking-reasons.js";
import { contextUsageCommands } from "./commands/context-usage.js";
import { evalProposalsCommands } from "./commands/eval-proposals.js";
import { generationCommands } from "./commands/generation.js";
import { intelligenceCommands } from "./commands/intelligence.js";
import { mcpCommands } from "./commands/mcp.js";
import { migrationCommands } from "./commands/migration.js";
import { packagesPolicyCommands } from "./commands/packages-policy.js";
import { runtimeToolsCommands } from "./commands/runtime-tools.js";
import { sddArtifactsCommands } from "./commands/sdd-artifacts.js";
import { sddLifecycleCommands } from "./commands/sdd-lifecycle.js";
import { setupCommands } from "./commands/setup.js";
import type { CommandHandler, WorkflowServices } from "./commands/types.js";
import { WORKFLOW_DIRECTORY } from "./constants.js";
import { withSafeProjectWrites } from "./files.js";
import type { CommandResult, FileSystem } from "./types.js";

export type { WorkflowServices } from "./commands/types.js";
export { compareVerificationPairs } from "./commands/workflow-state.js";

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  ...sddLifecycleCommands,
  ...sddArtifactsCommands,
  ...setupCommands,
  ...migrationCommands,
  ...intelligenceCommands,
  ...generationCommands,
  ...packagesPolicyCommands,
  ...evalProposalsCommands,
  ...contextUsageCommands,
  ...runtimeToolsCommands,
  ...mcpCommands,
};

export const REGISTERED_COMMANDS: readonly string[] = Object.keys(COMMAND_HANDLERS).sort();

/**
 * Legacy top-level commands kept as soft-deprecated aliases until v1.0.0.
 * Maps each legacy command to its canonical grouped replacement (or retirement note).
 */
export const DEPRECATED_COMMAND_ALIASES: Readonly<Record<string, string>> = {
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
  parity: "scheduled for removal in v1.0.0 (unused island module)",
  routing: "scheduled for removal in v1.0.0 (unused island module)",
};

export function formatDeprecationNotice(command: string): string | undefined {
  if (!Object.hasOwn(DEPRECATED_COMMAND_ALIASES, command)) return undefined;
  const replacement = DEPRECATED_COMMAND_ALIASES[command];
  if (replacement.startsWith("aiw ")) {
    return `Deprecation notice: \`aiw ${command}\` is deprecated and will be removed in v1.0.0. Use \`${replacement}\` instead.`;
  }
  return `Deprecation notice: \`aiw ${command}\` is deprecated (${replacement}).`;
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
  "  aiw install [target | --target target] [--configure-models]",
  "  aiw status | doctor [--fix] | repair | uninstall [--dry-run]",
  "  aiw target <target> [--dry-run] | rollback | migrate [--dry-run|--rollback]",
  "  aiw capabilities [--target=target]",
  "",
  "SDD workflow & gates:",
  "  aiw next [--json]",
  "  aiw workflow <start|status|summary|list|prune|complete|abandon> [--id=id] [--skip=s1,s2 --skip-reason=text] [--reason=text]",
  "  aiw task <start|status|escalate|evidence> [--ticket=TEAM-123|--no-ticket] [--lane=light --lane-reason=text]",
  "  aiw brainstorm | prd | spec | adr | plan | pr | diagnosis | assess",
  "  aiw gate <stage> [--observe] [--triage] | approve <stage> | reject <stage> --reason=text | skip <stage> --reason=text",
  "  aiw verify | trace | digest | risk assess | self-validate --ticket=TYPE-000",
  "",
  "Project intelligence & sync:",
  "  aiw scan | confirm | recommend [--select=id,id] | generate | sync [--preview|--approve-plan=fp]",
  "  aiw semantic <status|index|query|judge-context> | decision <status|triage|findings-triage>",
  "  aiw standards <extract|list|confirm|reject>",
  "",
  "Packages, skills & policy:",
  "  aiw registry [--search=query] [--private=name] | registry configure --file=path [--replace]",
  "  aiw skills <search|inspect|install|check|update> [options]",
  "  aiw package <validate|resolve|audit|verify> [--package=path] [--checksum=sha256]",
  "  aiw validate [--package=path] | resolve --package=path | update [--dry-run] [--add=type/id,...]",
  "  aiw policy <init|check|approve> [--file=path] [--package=path] [--paths=...] | preset --file=path [--replace]",
  "",
  "Evals & proposals:",
  "  aiw eval run --scenarios [--registry=dir] [--harness=id] [--filter=id] [--advisory]",
  "  aiw evaluate | proposals <list|show|approve|reject|suppress> | rules-candidates",
  "",
  "Context, usage & runtime:",
  "  aiw context [get|set|bench|summary|quality|digest] [--layer=name --content=text] [--stage=name]",
  "  aiw usage <record|import|report|tasks|cost|tokens> [options]",
  "  aiw orchestrate --plan=path [--execute] [--runner=cli] [--timeout-ms=ms] [--isolate] [--cleanup] [--max-parallel=number] | orchestrate --from-plan [--out=path]",
  "  aiw ui [--port=number] | mcp [serve|config|install|status] [--target=target] [--dry-run]",
  "  aiw telemetry <status|show|summary|purge|enable|disable> | plugin <create|validate>",
  "  aiw heartbeat [--session=id] [--transcript=path] [--json] | hooks <install|status> [--target=harness]",
  "",
  "Deprecated aliases (removal in v1.0.0):",
  "  audit-package, verify-package, organization-policy, policy-check, context-bench, context-summary, context-quality, token-usage, task-usage, cost-report, usage-sidecar, parity, routing",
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
    const handler = Object.hasOwn(COMMAND_HANDLERS, command)
      ? COMMAND_HANDLERS[command]
      : undefined;
    if (handler) {
      const result = await handler({
        args,
        root,
        aiw,
        fs,
        services,
        runSubcommand: (subArgs) => runCommand(subArgs, root, fs, services),
      });
      const deprecation = formatDeprecationNotice(command);
      return deprecation && !result.deprecation ? { ...result, deprecation } : result;
    }
    return { exitCode: 0, output: HELP_OUTPUT };
  } catch (error) {
    if (error instanceof BlockingError && args.includes("--json")) {
      return { exitCode: 1, output: JSON.stringify(blockingResultToJson(error.result)) };
    }
    return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
}
