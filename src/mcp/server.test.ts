import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { run } from "../cli.js";
import { nodeFileSystem } from "../core/files.js";
import {
  handleMcpRequest,
  MCP_TOOLS,
  runMcpStdioServer,
  type McpJsonRpcResponse,
  type McpServerContext,
} from "./server.js";
import { runCommand } from "../workflow.js";

function createTestMcpContext(cwd: string): McpServerContext {
  return {
    root: cwd,
    aiw: join(cwd, ".aiw"),
    fs: nodeFileSystem,
    services: {},
    version: "0.23.0-test",
    runSubcommand: (args) => runCommand(args, cwd, nodeFileSystem, {}),
  };
}

describe("MCP server protocol and tools", () => {
  it("handles initialize, notifications, ping, tools/list, and JSON-RPC error cases over stdio", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-mcp-proto-"));
    try {
      await run(["install", "--target=codex"], cwd);
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (chunk: Buffer) => chunks.push(chunk.toString("utf8")));

      const serverPromise = runMcpStdioServer(input, output, createTestMcpContext(cwd));
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05" },
        }) + "\n",
      );
      input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "unknown/method" }) + "\n");
      input.write("{not-json\n");
      input.end();

      await serverPromise;

      const responses = chunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as McpJsonRpcResponse);
      // 5 responses (notification produced no response).
      expect(responses).toHaveLength(5);
      expect(responses[0]).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "ai-workflow", version: "0.23.0-test" },
        },
      });
      expect(responses[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
      expect(responses[2].id).toBe(3);
      const listedTools = (responses[2].result as { tools: { name: string }[] }).tools;
      expect(listedTools.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
      expect(responses[3].error?.code).toBe(-32601);
      expect(responses[4].error?.code).toBe(-32700);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("executes aiw_semantic_query, aiw_next, aiw_status, aiw_workflow_summary, and aiw_risk_assess tools", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-mcp-tools-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      execFileSync("git", ["config", "user.email", "t@e.c"], { cwd });
      execFileSync("git", ["config", "user.name", "Test"], { cwd });
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(
        join(cwd, "src/oauth-handler.ts"),
        "export function refreshOAuthToken(code: string) { return `tok_${code}`; }\n",
      );
      execFileSync("git", ["add", "."], { cwd });
      execFileSync("git", ["commit", "-qm", "init"], { cwd });
      await writeFile(
        join(cwd, "src/oauth-handler.ts"),
        "export function refreshOAuthToken(code: string) { return `v2_${code}`; }\n",
      );
      await run(["install", "--target=codex"], cwd);
      await run(["workflow", "start", "--skip=brainstorming", "--skip-reason=clear scope"], cwd);
      const ctx = createTestMcpContext(cwd);

      // 1. aiw_semantic_query (works zero-config via lexical BM25 fallback!)
      const searchRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "aiw_semantic_query", arguments: { query: "refreshOAuthToken" } },
        },
        ctx,
      );
      const searchResult = searchRes?.result as {
        isError: boolean;
        structuredContent: {
          mode: string;
          degraded: boolean;
          matches: { file: string }[];
        };
      };
      expect(searchResult.isError).toBe(false);
      expect(searchResult.structuredContent.mode).toBe("lexical");
      expect(searchResult.structuredContent.degraded).toBe(true);
      expect(searchResult.structuredContent.matches[0]?.file).toBe("src/oauth-handler.ts");

      // 2. aiw_next
      const nextRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "aiw_next", arguments: {} },
        },
        ctx,
      );
      const nextResult = nextRes?.result as {
        isError: boolean;
        structuredContent: { state: string; command?: string; workflowId?: string };
      };
      expect(nextResult.isError).toBe(false);
      expect(nextResult.structuredContent.workflowId).toBeTruthy();
      expect(nextResult.structuredContent.command).toBeTruthy();

      // 3. aiw_workflow_summary
      const summaryRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "aiw_workflow_summary", arguments: {} },
        },
        ctx,
      );
      const summaryResult = summaryRes?.result as {
        isError: boolean;
        structuredContent: { status: string; stages: unknown[] };
      };
      expect(summaryResult.isError).toBe(false);
      expect(summaryResult.structuredContent.status).toBe("active");
      expect(summaryResult.structuredContent.stages.length).toBeGreaterThan(0);

      // 4. aiw_status
      const statusRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "aiw_status", arguments: {} },
        },
        ctx,
      );
      const statusResult = statusRes?.result as {
        isError: boolean;
        structuredContent: { status: string; semantic: string };
      };
      expect(statusResult.isError).toBe(false);
      expect(statusResult.structuredContent.status).toContain("active: codex");

      // 5. aiw_risk_assess
      const riskRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: {
            name: "aiw_risk_assess",
            arguments: {},
          },
        },
        ctx,
      );
      const riskResult = riskRes?.result as {
        isError: boolean;
        structuredContent: { risk: string; changed_paths: number };
      };
      expect(riskResult.isError).toBe(false);
      expect(["low", "medium", "high"]).toContain(riskResult.structuredContent.risk);
      expect(riskResult.structuredContent.changed_paths).toBeGreaterThanOrEqual(1);

      // 6. Unknown tool returns isError=true cleanly
      const unknownRes = await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        },
        ctx,
      );
      expect((unknownRes?.result as { isError: boolean }).isError).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("installs, merges non-destructively, previews, and reports MCP config across targets", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-mcp-cfg-"));
    try {
      await run(["install", "--target=claude"], cwd);

      // Existing unrelated MCP server must be preserved.
      await writeFile(
        join(cwd, ".mcp.json"),
        JSON.stringify({ mcpServers: { other: { command: "node", args: ["other.js"] } } }, null, 2),
      );

      const preview = await run(["mcp", "install", "--target=claude", "--dry-run"], cwd);
      expect(preview.exitCode).toBe(0);
      expect(preview.output).toContain("Dry run: would update .mcp.json");
      // Dry run does not mutate file.
      expect(await readFile(join(cwd, ".mcp.json"), "utf8")).not.toContain("ai-workflow");

      const installed = await run(["mcp", "install", "--target=claude"], cwd);
      expect(installed.exitCode).toBe(0);
      const merged = JSON.parse(await readFile(join(cwd, ".mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(merged.mcpServers.other).toEqual({ command: "node", args: ["other.js"] });
      expect(merged.mcpServers["ai-workflow"]).toEqual({
        command: "npx",
        args: ["-y", "@multileaf/ai-workflow", "mcp"],
      });

      // Idempotent second install
      const second = await run(["mcp", "install", "--target=claude"], cwd);
      expect(second.exitCode).toBe(0);
      expect(second.output).toContain("already configured");

      // Codex TOML install preserves existing content
      await mkdir(join(cwd, ".codex"), { recursive: true });
      await writeFile(join(cwd, ".codex/config.toml"), 'model = "gpt-5"\n');
      const codexInstall = await run(["mcp", "install", "--target=codex"], cwd);
      expect(codexInstall.exitCode).toBe(0);
      const codexToml = await readFile(join(cwd, ".codex/config.toml"), "utf8");
      expect(codexToml).toContain('model = "gpt-5"');
      expect(codexToml).toContain("[mcp_servers.ai-workflow]");

      // Copilot VSCode format (.vscode/mcp.json)
      const copilotInstall = await run(["mcp", "install", "--target=copilot"], cwd);
      expect(copilotInstall.exitCode).toBe(0);
      const vscodeMcp = JSON.parse(await readFile(join(cwd, ".vscode/mcp.json"), "utf8")) as {
        servers: Record<string, { type: string; command: string }>;
      };
      expect(vscodeMcp.servers["ai-workflow"].type).toBe("stdio");

      // Antigravity alias (agy)
      const agyConfig = await run(["mcp", "config", "--target=agy"], cwd);
      expect(agyConfig.exitCode).toBe(0);
      expect(agyConfig.output).toContain(".agents/mcp.json");

      // Status reports installed targets
      const status = await run(["mcp", "status"], cwd);
      expect(status.exitCode).toBe(0);
      expect(status.output).toContain("- claude [.mcp.json]: installed");
      expect(status.output).toContain("- codex [.codex/config.toml]: installed");
      expect(status.output).toContain("- copilot [.vscode/mcp.json]: installed");
      expect(status.output).toContain("- cursor [.cursor/mcp.json]: missing");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
