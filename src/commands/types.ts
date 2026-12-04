import type { WorkflowDependencies } from "../services.js";
import type { CommandResult, FileSystem } from "../core/types.js";
export type { LightEvidence, ObserveDecisionEntry } from "../sdd/workflow-state.js";

export type WorkflowServices = WorkflowDependencies;

export interface CommandContext {
  args: string[];
  root: string;
  aiw: string;
  fs: FileSystem;
  services: WorkflowServices;
  runSubcommand?: (args: string[]) => Promise<CommandResult>;
}

export type CommandHandler = (ctx: CommandContext) => Promise<CommandResult> | CommandResult;

export type ProjectFileChange = { path: string; content: Uint8Array | undefined };
