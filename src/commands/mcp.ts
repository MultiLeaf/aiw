import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { parseManifest } from "../core/manifest.js";
import {
  describeMcpConfig,
  inspectMcpConfig,
  installMcpConfig,
  MCP_TARGETS,
  normalizeMcpTarget,
  renderMcpConfigSnippet,
  runMcpStdioServer,
  type McpTarget,
} from "../mcp/server.js";
import type { CommandResult } from "../core/types.js";
import { parseNamedOptions } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";

function readPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version?: string;
  };
  return pkg.version ?? "0.0.0";
}

function resolveDefaultMcpTarget(ctx: CommandContext): McpTarget {
  const manifestPath = join(ctx.aiw, "manifest.yml");
  if (ctx.fs.exists(manifestPath)) {
    try {
      const target = normalizeMcpTarget(parseManifest(ctx.fs.read(manifestPath)).target.active);
      if (target) return target;
    } catch {
      // Fall back to universal when manifest is unreadable.
    }
  }
  return "universal";
}

async function handleMcp(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const usage =
    "Usage: aiw mcp [serve] | aiw mcp config [--target=claude|cursor|codex|gemini|antigravity|copilot|universal] | aiw mcp install [--target=<target>] [--dry-run] | aiw mcp status";
  const action = args[1] ?? "serve";

  if (action === "serve") {
    if (args.length > 2) return { exitCode: 1, error: usage };
    const runSubcommand =
      ctx.runSubcommand ??
      (async (): Promise<CommandResult> => ({
        exitCode: 1,
        error: "Subcommand dispatcher is unavailable.",
      }));
    await runMcpStdioServer(stdin, stdout, {
      root,
      aiw,
      fs,
      services,
      version: readPackageVersion(),
      runSubcommand,
    });
    return { exitCode: 0 };
  }

  if (action === "status") {
    if (args.length > 2) return { exitCode: 1, error: usage };
    const seenPaths = new Set<string>();
    const lines: string[] = [];
    for (const target of MCP_TARGETS) {
      const status = inspectMcpConfig(fs, root, target);
      if (seenPaths.has(status.configPath)) continue;
      seenPaths.add(status.configPath);
      const suffix = status.detail ? ` (${status.detail})` : "";
      lines.push(`- ${status.target} [${status.configPath}]: ${status.state}${suffix}`);
    }
    return { exitCode: 0, output: `MCP server status (ai-workflow):\n${lines.join("\n")}` };
  }

  if (action === "config") {
    const parsed = parseNamedOptions(args.slice(2), ["target"]);
    if (!parsed) return { exitCode: 1, error: usage };
    const target = parsed.target ? normalizeMcpTarget(parsed.target) : resolveDefaultMcpTarget(ctx);
    if (!target) {
      return {
        exitCode: 1,
        error: `Unsupported MCP target "${parsed.target}". Supported targets: ${MCP_TARGETS.join(", ")}.`,
      };
    }
    const descriptor = describeMcpConfig(target);
    const snippet = renderMcpConfigSnippet(target);
    return {
      exitCode: 0,
      output: `# MCP configuration for ${target} (${descriptor.configPath})\n${snippet}`.trimEnd(),
    };
  }

  if (action === "install") {
    const dryRun = args.slice(2).includes("--dry-run");
    const optionArgs = args.slice(2).filter((arg) => arg !== "--dry-run");
    const parsed = parseNamedOptions(optionArgs, ["target"]);
    if (!parsed) return { exitCode: 1, error: usage };
    const target = parsed.target ? normalizeMcpTarget(parsed.target) : resolveDefaultMcpTarget(ctx);
    if (!target) {
      return {
        exitCode: 1,
        error: `Unsupported MCP target "${parsed.target}". Supported targets: ${MCP_TARGETS.join(", ")}.`,
      };
    }
    const result = installMcpConfig(fs, root, target, dryRun);
    if (dryRun) {
      return {
        exitCode: 0,
        output: result.changed
          ? `Dry run: would update ${result.configPath} for ${target}:\n${result.content}`.trimEnd()
          : `Dry run: ${result.configPath} already configures the ai-workflow MCP server.`,
      };
    }
    return {
      exitCode: 0,
      output: result.changed
        ? `Installed ai-workflow MCP server for ${target} in ${result.configPath}.`
        : `ai-workflow MCP server is already configured for ${target} in ${result.configPath}.`,
    };
  }

  return { exitCode: 1, error: usage };
}

export const mcpCommands: Record<string, CommandHandler> = {
  mcp: handleMcp,
};
