#!/usr/bin/env node
import { nodeFileSystem } from "./core/files.js";
import { runCommand, type WorkflowServices } from "./workflow.js";
import type { CommandResult } from "./core/types.js";
import { extractBlockingReasonCode, recordConfiguredTelemetry } from "./observability/telemetry.js";
import { join } from "node:path";
import { startDashboard } from "./ui/dashboard.js";

function readActiveTarget(aiwPath: string): string | undefined {
  const manifestPath = join(aiwPath, "manifest.yml");
  if (!nodeFileSystem.exists(manifestPath)) return undefined;
  try {
    return nodeFileSystem.read(manifestPath).match(/^\s*active:\s*(\S+)/m)?.[1];
  } catch {
    return undefined;
  }
}

export function run(
  args: string[],
  root: string = process.cwd(),
  services: WorkflowServices = {},
): Promise<CommandResult> {
  return runWithTelemetry(args, root, services);
}

async function runWithTelemetry(
  args: string[],
  root: string,
  services: WorkflowServices,
): Promise<CommandResult> {
  const dependencies: WorkflowServices = {
    dashboard: {
      start: (dashboardRoot, port) =>
        startDashboard(
          dashboardRoot,
          nodeFileSystem,
          (commandArgs) => runCommand(commandArgs, dashboardRoot, nodeFileSystem, services),
          port,
        ),
    },
    ...services,
  };
  const startedAt = Date.now();
  const result = await runCommand(args, root, nodeFileSystem, dependencies);
  if (
    args[0] === "ui" ||
    (args[0] === "mcp" && (args[1] === undefined || args[1] === "serve")) ||
    (args[0] === "telemetry" && (result.exitCode !== 0 || args[1] === "purge"))
  )
    return result;
  const aiwPath = join(root, ".aiw");
  await recordConfiguredTelemetry(nodeFileSystem, aiwPath, services.telemetry, args[0], result, {
    durationMs: Date.now() - startedAt,
    reasonCode:
      result.exitCode !== 0 ? extractBlockingReasonCode(result.error ?? result.output) : undefined,
    target: readActiveTarget(aiwPath),
  });
  return result;
}
if (process.argv[1]?.endsWith("cli.js") || process.argv[1]?.endsWith("/aiw")) {
  const result = await run(process.argv.slice(2));
  if (result.deprecation) console.error(result.deprecation);
  if (result.output) console.log(result.output);
  if (result.error) console.error(result.error);
  process.exitCode = result.exitCode;
}
