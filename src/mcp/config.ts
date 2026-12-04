import { join } from "node:path";
import { normalizeTarget } from "../adapters/adapter.js";
import type { FileSystem } from "../core/types.js";

export const MCP_SERVER_NAME = "ai-workflow";
export const MCP_TARGETS = [
  "claude",
  "cursor",
  "codex",
  "gemini",
  "antigravity",
  "copilot",
  "universal",
] as const;
export type McpTarget = (typeof MCP_TARGETS)[number];

export function normalizeMcpTarget(raw: string): McpTarget | undefined {
  const normalized = normalizeTarget(raw.trim().toLowerCase());
  if ((MCP_TARGETS as readonly string[]).includes(normalized)) return normalized as McpTarget;
  return undefined;
}

export interface McpConfigDescriptor {
  target: McpTarget;
  configPath: string;
  format: "json-mcpServers" | "json-vscode" | "toml-codex";
}

export function describeMcpConfig(target: McpTarget): McpConfigDescriptor {
  if (target === "cursor")
    return { target, configPath: ".cursor/mcp.json", format: "json-mcpServers" };
  if (target === "gemini")
    return { target, configPath: ".gemini/settings.json", format: "json-mcpServers" };
  if (target === "antigravity")
    return { target, configPath: ".agents/mcp.json", format: "json-mcpServers" };
  if (target === "copilot")
    return { target, configPath: ".vscode/mcp.json", format: "json-vscode" };
  if (target === "codex") return { target, configPath: ".codex/config.toml", format: "toml-codex" };
  return { target, configPath: ".mcp.json", format: "json-mcpServers" };
}

const STANDARD_SERVER_ENTRY = {
  command: "npx",
  args: ["-y", "@multileaf/ai-workflow", "mcp"],
};

const VSCODE_SERVER_ENTRY = {
  type: "stdio",
  command: "npx",
  args: ["-y", "@multileaf/ai-workflow", "mcp"],
};

const CODEX_TOML_BLOCK = [
  "[mcp_servers.ai-workflow]",
  'command = "npx"',
  'args = ["-y", "@multileaf/ai-workflow", "mcp"]',
].join("\n");

export function renderMcpConfigSnippet(target: McpTarget): string {
  const descriptor = describeMcpConfig(target);
  if (descriptor.format === "toml-codex") return `${CODEX_TOML_BLOCK}\n`;
  if (descriptor.format === "json-vscode") {
    return `${JSON.stringify({ servers: { [MCP_SERVER_NAME]: VSCODE_SERVER_ENTRY } }, null, 2)}\n`;
  }
  return `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: STANDARD_SERVER_ENTRY } }, null, 2)}\n`;
}

export interface McpInstallStatus {
  target: McpTarget;
  configPath: string;
  state: "installed" | "missing" | "invalid";
  detail?: string;
}

export function inspectMcpConfig(
  fs: FileSystem,
  root: string,
  target: McpTarget,
): McpInstallStatus {
  const descriptor = describeMcpConfig(target);
  const fullPath = join(root, descriptor.configPath);
  if (!fs.exists(fullPath)) {
    return { target, configPath: descriptor.configPath, state: "missing" };
  }
  const content = fs.read(fullPath);
  if (descriptor.format === "toml-codex") {
    const installed = /^\s*\[mcp_servers\.(?:"ai-workflow"|ai-workflow)\]/m.test(content);
    return {
      target,
      configPath: descriptor.configPath,
      state: installed ? "installed" : "missing",
    };
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        target,
        configPath: descriptor.configPath,
        state: "invalid",
        detail: "root must be a JSON object",
      };
    }
    const containerKey = descriptor.format === "json-vscode" ? "servers" : "mcpServers";
    const container = parsed[containerKey];
    if (
      container &&
      typeof container === "object" &&
      !Array.isArray(container) &&
      Object.hasOwn(container, MCP_SERVER_NAME)
    ) {
      return { target, configPath: descriptor.configPath, state: "installed" };
    }
    return { target, configPath: descriptor.configPath, state: "missing" };
  } catch (error) {
    return {
      target,
      configPath: descriptor.configPath,
      state: "invalid",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function installMcpConfig(
  fs: FileSystem,
  root: string,
  target: McpTarget,
  dryRun = false,
): { configPath: string; changed: boolean; content: string } {
  const descriptor = describeMcpConfig(target);
  const fullPath = join(root, descriptor.configPath);
  const exists = fs.exists(fullPath);

  if (descriptor.format === "toml-codex") {
    const existing = exists ? fs.read(fullPath) : "";
    if (/^\s*\[mcp_servers\.(?:"ai-workflow"|ai-workflow)\]/m.test(existing)) {
      return { configPath: descriptor.configPath, changed: false, content: existing };
    }
    const prefix = existing.trimEnd();
    const updated = prefix ? `${prefix}\n\n${CODEX_TOML_BLOCK}\n` : `${CODEX_TOML_BLOCK}\n`;
    if (!dryRun) fs.write(fullPath, updated);
    return { configPath: descriptor.configPath, changed: true, content: updated };
  }

  let rootObj: Record<string, unknown> = {};
  if (exists) {
    const parsed = JSON.parse(fs.read(fullPath)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Existing ${descriptor.configPath} must contain a JSON object.`);
    }
    rootObj = parsed as Record<string, unknown>;
  }
  const containerKey = descriptor.format === "json-vscode" ? "servers" : "mcpServers";
  const existingContainer = rootObj[containerKey];
  if (
    existingContainer !== undefined &&
    (typeof existingContainer !== "object" ||
      existingContainer === null ||
      Array.isArray(existingContainer))
  ) {
    throw new Error(`Field \`${containerKey}\` in ${descriptor.configPath} must be an object.`);
  }
  const container: Record<string, unknown> = existingContainer
    ? { ...(existingContainer as Record<string, unknown>) }
    : {};
  const entry = descriptor.format === "json-vscode" ? VSCODE_SERVER_ENTRY : STANDARD_SERVER_ENTRY;
  const alreadyMatches = JSON.stringify(container[MCP_SERVER_NAME]) === JSON.stringify(entry);
  if (alreadyMatches) {
    return {
      configPath: descriptor.configPath,
      changed: false,
      content: `${JSON.stringify(rootObj, null, 2)}\n`,
    };
  }
  container[MCP_SERVER_NAME] = entry;
  const updatedObj = { ...rootObj, [containerKey]: container };
  const updated = `${JSON.stringify(updatedObj, null, 2)}\n`;
  if (!dryRun) fs.write(fullPath, updated);
  return { configPath: descriptor.configPath, changed: true, content: updated };
}
