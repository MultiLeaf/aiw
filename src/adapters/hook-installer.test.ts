import { describe, expect, it } from "vitest";
import { memoryFileSystem } from "../fixtures/plugin-files.js";
import {
  AIW_HEARTBEAT_EVENTS,
  CLAUDE_HOOK_COMMAND,
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  installHarnessHooks,
  installHeartbeatHooks,
  normalizeHookTarget,
  parseClaudeSettings,
  writeClaudeSettings,
} from "./hook-installer.js";

describe("Claude Code heartbeat hook installer", () => {
  it("parses valid settings JSON and rejects non-objects or malformed hooks maps", () => {
    expect(parseClaudeSettings("")).toEqual({});
    expect(parseClaudeSettings('{"permissions":{"allow":[]}}')).toEqual({
      permissions: { allow: [] },
    });
    expect(() => parseClaudeSettings("[]")).toThrow("must be a JSON object");
    expect(() => parseClaudeSettings('{"hooks":[]}')).toThrow("must be an object");
    expect(() => parseClaudeSettings('{"hooks":{"Stop":"bad"}}')).toThrow("must be a list");
  });

  it("appends heartbeat hooks idempotently while preserving unrelated settings and hooks", () => {
    const initial = parseClaudeSettings(
      JSON.stringify({
        theme: "dark",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo custom-stop" }] }],
        },
      }),
    );
    const first = installHeartbeatHooks(initial);
    expect(first.added).toEqual([...AIW_HEARTBEAT_EVENTS]);
    expect(first.alreadyPresent).toEqual([]);
    expect(first.settings.theme).toBe("dark");
    expect(first.settings.hooks?.Stop).toHaveLength(2);
    expect(first.settings.hooks?.Stop?.[0].hooks[0].command).toBe("echo custom-stop");
    expect(first.settings.hooks?.Stop?.[1].hooks[0].command).toBe(CLAUDE_HOOK_COMMAND);

    const second = installHeartbeatHooks(first.settings);
    expect(second.added).toEqual([]);
    expect(second.alreadyPresent).toEqual([...AIW_HEARTBEAT_EVENTS]);
    expect(second.settings.hooks?.Stop).toHaveLength(2);

    const fs = memoryFileSystem();
    writeClaudeSettings(fs, "/project/.claude/settings.json", second.settings);
    expect(parseClaudeSettings(fs.read("/project/.claude/settings.json"))).toEqual(second.settings);
  });

  it("installs and inspects hooks idempotently across all 7 harnesses (FLOW-002)", () => {
    expect(normalizeHookTarget("claude")).toBe("claude-code");
    expect(normalizeHookTarget("agy")).toBe("antigravity");
    expect(normalizeHookTarget("pi.dev")).toBe("pi");
    expect(normalizeHookTarget("opencode")).toBe("opencode");

    const fs = memoryFileSystem({
      "/project/.agents/hooks.json": JSON.stringify({
        "user-lint": { Stop: [{ type: "command", command: "npm run lint" }] },
      }),
      "/project/.codex/config.toml": 'model = "o3"\n',
    });

    for (const target of HOOK_HARNESS_TARGETS) {
      expect(inspectHarnessHooks(fs, "/project", target).state).toBe("missing");
      const first = installHarnessHooks(fs, "/project", target);
      expect(first.added.length).toBeGreaterThan(0);
      expect(inspectHarnessHooks(fs, "/project", target).state).toBe("installed");

      const second = installHarnessHooks(fs, "/project", target);
      expect(second.added).toEqual([]);
      expect(second.alreadyPresent).toEqual(first.added);
    }

    const agyHooks = JSON.parse(fs.read("/project/.agents/hooks.json")) as Record<string, unknown>;
    expect(agyHooks["user-lint"]).toBeDefined();
    expect(agyHooks["aiw-heartbeat"]).toBeDefined();
    expect(fs.read("/project/.pi/extensions/aiw-heartbeat.ts")).toContain('pi.on("agent_end"');
    expect(fs.read("/project/.opencode/plugins/aiw-heartbeat.ts")).toContain("session.idle");
    expect(fs.read("/project/.codex/config.toml")).toContain('model = "o3"');
    expect(fs.read("/project/.codex/config.toml")).toContain("notify =");

    const conflictFs = memoryFileSystem({
      "/project/.codex/config.toml": 'notify = ["echo", "custom"]\n',
    });
    expect(() => installHarnessHooks(conflictFs, "/project", "codex")).toThrow(
      /already configures a custom notify hook/,
    );
  });
});
