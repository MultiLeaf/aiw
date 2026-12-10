import { join } from "node:path";
import type { FileSystem } from "../core/types.js";

/**
 * Multi-harness project-scoped hook installer: wires harness lifecycle events
 * to `aiw heartbeat` without a background daemon or global user-home mutations.
 *
 * Supported harnesses:
 * - claude-code (alias: claude) -> `.claude/settings.json`
 * - antigravity (alias: agy)    -> `.agents/hooks.json`
 * - gemini                      -> `.gemini/settings.json`
 * - cursor                      -> `.cursor/hooks.json`
 * - pi (alias: pi.dev)          -> `.pi/extensions/aiw-heartbeat.ts`
 * - opencode                    -> `.opencode/plugins/aiw-heartbeat.ts`
 * - codex                       -> `.codex/config.toml`
 */

export const CLAUDE_HOOK_COMMAND = "npx --yes --package=@multileaf/ai-workflow -- aiw heartbeat";
export const CLAUDE_SKILL_GUARD_COMMAND =
  "npx --yes --package=@multileaf/ai-workflow -- aiw policy check-tool --from-hook";
export const ANTIGRAVITY_HOOK_COMMAND =
  "npx --yes --package=@multileaf/ai-workflow -- aiw heartbeat --json";

export const HOOK_HARNESS_TARGETS = [
  "claude-code",
  "antigravity",
  "gemini",
  "cursor",
  "pi",
  "opencode",
  "codex",
] as const;
export type HookHarnessTarget = (typeof HOOK_HARNESS_TARGETS)[number];

export type ClaudeHookEntry = { hooks: { type: string; command: string; timeout?: number }[] };
export type ClaudeSettings = { hooks?: Record<string, ClaudeHookEntry[]> } & Record<
  string,
  unknown
>;

export const AIW_HEARTBEAT_EVENTS = ["Stop", "UserPromptSubmit"] as const;
export const GEMINI_HEARTBEAT_EVENTS = ["SessionStart", "AfterAgent"] as const;
export const ANTIGRAVITY_HEARTBEAT_EVENTS = ["SessionStart", "Stop"] as const;
export const CURSOR_HEARTBEAT_EVENTS = ["beforeSubmitPrompt", "stop"] as const;
export const PI_HEARTBEAT_EVENTS = ["session_start", "agent_end"] as const;
export const OPENCODE_HEARTBEAT_EVENTS = ["session.created", "session.idle"] as const;
export const CODEX_HEARTBEAT_EVENTS = ["agent-turn-complete"] as const;

const ANTIGRAVITY_HOOK_NAME = "aiw-heartbeat";

export type HarnessHookInstallResult = {
  target: HookHarnessTarget;
  configPath: string;
  added: string[];
  alreadyPresent: string[];
};

export type HarnessHookStatus = {
  target: HookHarnessTarget;
  configPath: string;
  state: "installed" | "partial" | "missing" | "invalid";
  installedEvents: string[];
  missingEvents: string[];
  detail?: string;
};

export function normalizeHookTarget(raw: string): HookHarnessTarget | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "claude-code" || normalized === "claude") return "claude-code";
  if (normalized === "antigravity" || normalized === "agy") return "antigravity";
  if (normalized === "gemini" || normalized === "gemini-cli") return "gemini";
  if (normalized === "cursor") return "cursor";
  if (normalized === "pi" || normalized === "pi.dev") return "pi";
  if (normalized === "opencode") return "opencode";
  if (normalized === "codex") return "codex";
  return undefined;
}

export function hookConfigPath(target: HookHarnessTarget): string {
  switch (target) {
    case "claude-code":
      return ".claude/settings.json";
    case "antigravity":
      return ".agents/hooks.json";
    case "gemini":
      return ".gemini/settings.json";
    case "cursor":
      return ".cursor/hooks.json";
    case "pi":
      return ".pi/extensions/aiw-heartbeat.ts";
    case "opencode":
      return ".opencode/plugins/aiw-heartbeat.ts";
    case "codex":
      return ".codex/config.toml";
  }
}

export function parseSettingsWithHooks(content: string, label: string): ClaudeSettings {
  if (!content.trim()) return {};
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${label} must be a JSON object.`);
  const settings = parsed as ClaudeSettings;
  if (settings.hooks !== undefined) {
    if (
      typeof settings.hooks !== "object" ||
      settings.hooks === null ||
      Array.isArray(settings.hooks)
    )
      throw new Error(`${label} hooks must be an object keyed by event name.`);
    for (const [event, entries] of Object.entries(settings.hooks))
      if (!Array.isArray(entries)) throw new Error(`${label} hooks.${event} must be a list.`);
  }
  return settings;
}

export function parseClaudeSettings(content: string): ClaudeSettings {
  return parseSettingsWithHooks(content, ".claude/settings.json");
}

function mergeGroupedHookEvents(
  settings: ClaudeSettings,
  events: readonly string[],
  command: string,
): { settings: ClaudeSettings; added: string[]; alreadyPresent: string[] } {
  const hooks = { ...(settings.hooks ?? {}) };
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  for (const event of events) {
    const entries = hooks[event] ? [...hooks[event]] : [];
    const exists = entries.some((entry) => entry.hooks?.some((hook) => hook.command === command));
    if (exists) alreadyPresent.push(event);
    else {
      entries.push({
        hooks: [{ type: "command", command, timeout: 15 }],
      });
      added.push(event);
    }
    hooks[event] = entries;
  }
  return { settings: { ...settings, hooks }, added, alreadyPresent };
}

export function installHeartbeatHooks(settings: ClaudeSettings): {
  settings: ClaudeSettings;
  added: string[];
  alreadyPresent: string[];
} {
  return mergeGroupedHookEvents(settings, AIW_HEARTBEAT_EVENTS, CLAUDE_HOOK_COMMAND);
}

export function writeClaudeSettings(fs: FileSystem, path: string, settings: ClaudeSettings): void {
  fs.write(path, `${JSON.stringify(settings, null, 2)}\n`);
}

type AntigravityHandler = { type?: string; command?: string; timeout?: number };
type AntigravityNamedHook = Record<string, unknown>;
type AntigravityHooksFile = Record<string, AntigravityNamedHook>;

function parseAntigravityHooks(content: string): AntigravityHooksFile {
  if (!content.trim()) return {};
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(".agents/hooks.json must be a JSON object.");
  return parsed as AntigravityHooksFile;
}

function mergeAntigravityHooks(doc: AntigravityHooksFile): {
  doc: AntigravityHooksFile;
  added: string[];
  alreadyPresent: string[];
} {
  const existing = doc[ANTIGRAVITY_HOOK_NAME];
  if (
    existing !== undefined &&
    (typeof existing !== "object" || existing === null || Array.isArray(existing))
  )
    throw new Error(`.agents/hooks.json entry '${ANTIGRAVITY_HOOK_NAME}' must be an object.`);
  const nextHook: AntigravityNamedHook = { ...(existing ?? {}) };
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  for (const event of ANTIGRAVITY_HEARTBEAT_EVENTS) {
    const current = nextHook[event];
    if (current !== undefined && !Array.isArray(current))
      throw new Error(`.agents/hooks.json ${ANTIGRAVITY_HOOK_NAME}.${event} must be a list.`);
    const handlers: AntigravityHandler[] = Array.isArray(current)
      ? [...(current as AntigravityHandler[])]
      : [];
    const exists = handlers.some((handler) => handler?.command === ANTIGRAVITY_HOOK_COMMAND);
    if (exists) alreadyPresent.push(event);
    else {
      handlers.push({ type: "command", command: ANTIGRAVITY_HOOK_COMMAND, timeout: 15 });
      added.push(event);
    }
    nextHook[event] = handlers;
  }
  return {
    doc: { ...doc, [ANTIGRAVITY_HOOK_NAME]: nextHook },
    added,
    alreadyPresent,
  };
}

type CursorHookEntry = { command?: string };
type CursorHooksFile = { version?: number; hooks?: Record<string, CursorHookEntry[]> } & Record<
  string,
  unknown
>;

function parseCursorHooks(content: string): CursorHooksFile {
  if (!content.trim()) return { version: 1, hooks: {} };
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(".cursor/hooks.json must be a JSON object.");
  const file = parsed as CursorHooksFile;
  if (
    file.hooks !== undefined &&
    (typeof file.hooks !== "object" || file.hooks === null || Array.isArray(file.hooks))
  )
    throw new Error(".cursor/hooks.json hooks must be an object keyed by event name.");
  return file;
}

function mergeCursorHooks(file: CursorHooksFile): {
  file: CursorHooksFile;
  added: string[];
  alreadyPresent: string[];
} {
  const hooks = { ...(file.hooks ?? {}) };
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  for (const event of CURSOR_HEARTBEAT_EVENTS) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current))
      throw new Error(`.cursor/hooks.json hooks.${event} must be a list.`);
    const entries = Array.isArray(current) ? [...current] : [];
    const exists = entries.some((entry) => entry?.command === CLAUDE_HOOK_COMMAND);
    if (exists) alreadyPresent.push(event);
    else {
      entries.push({ command: CLAUDE_HOOK_COMMAND });
      added.push(event);
    }
    hooks[event] = entries;
  }
  return {
    file: { version: file.version ?? 1, ...file, hooks },
    added,
    alreadyPresent,
  };
}

const PI_EXTENSION_CONTENT = `// Managed by AI Workflow (aiw hooks install --target=pi)
import { spawn } from "node:child_process";

function sendHeartbeat(payload: Record<string, unknown>): void {
  const child = spawn(
    "npx",
    ["--yes", "--package=@multileaf/ai-workflow", "--", "aiw", "heartbeat"],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  child.on("error", () => {});
  child.stdin.end(JSON.stringify(payload));
}

export default function aiwHeartbeatExtension(pi: {
  on(event: string, handler: (event: unknown, ctx: unknown) => void | Promise<void>): void;
}): void {
  const emit = (_event: unknown, ctx: unknown): void => {
    const context = (ctx ?? {}) as {
      cwd?: string;
      sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string };
    };
    const sessionId = context.sessionManager?.getSessionId?.() ?? "pi-session";
    const transcriptPath = context.sessionManager?.getSessionFile?.();
    sendHeartbeat({
      source: "pi",
      session_id: sessionId,
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
      ...(context.cwd ? { cwd: context.cwd } : {}),
    });
  };
  pi.on("session_start", emit);
  pi.on("agent_end", emit);
}
`;

const OPENCODE_PLUGIN_CONTENT = `// Managed by AI Workflow (aiw hooks install --target=opencode)
import { spawn } from "node:child_process";

function sendHeartbeat(payload: Record<string, unknown>): void {
  const child = spawn(
    "npx",
    ["--yes", "--package=@multileaf/ai-workflow", "--", "aiw", "heartbeat"],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  child.on("error", () => {});
  child.stdin.end(JSON.stringify(payload));
}

export const AiwHeartbeatPlugin = async (ctx: {
  directory?: string;
}): Promise<{ event(input: { event: { type?: string; properties?: Record<string, unknown> } }): Promise<void> }> => ({
  event: async ({ event }) => {
    if (event.type !== "session.created" && event.type !== "session.idle") return;
    const props = event.properties ?? {};
    const info = (props.info ?? {}) as { id?: string };
    const sessionId =
      typeof props.sessionID === "string"
        ? props.sessionID
        : typeof info.id === "string"
          ? info.id
          : "opencode-session";
    sendHeartbeat({
      source: "opencode",
      session_id: sessionId,
      ...(ctx.directory ? { cwd: ctx.directory } : {}),
    });
  },
});
`;

const CODEX_NOTIFY_LINE =
  'notify = ["npx", "--yes", "--package=@multileaf/ai-workflow", "--", "aiw", "heartbeat"]';

export function installSkillGuardHooks(settings: ClaudeSettings): {
  settings: ClaudeSettings;
  added: string[];
  alreadyPresent: string[];
} {
  return mergeGroupedHookEvents(settings, ["PreToolUse"], CLAUDE_SKILL_GUARD_COMMAND);
}

export function installHarnessHooks(
  fs: FileSystem,
  root: string,
  target: HookHarnessTarget,
  options: { withSkillGuard?: boolean } = {},
): HarnessHookInstallResult {
  const relPath = hookConfigPath(target);
  const fullPath = join(root, relPath);
  if (fs.pathType?.(fullPath) === "symlink")
    throw new Error(`${relPath} is a symbolic link; install hooks manually.`);

  const existingContent = fs.exists(fullPath) ? fs.read(fullPath) : "";

  if (target === "claude-code") {
    const settings = parseClaudeSettings(existingContent);
    const merged = installHeartbeatHooks(settings);
    let finalSettings = merged.settings;
    const added = [...merged.added];
    const alreadyPresent = [...merged.alreadyPresent];
    if (options.withSkillGuard) {
      const guard = installSkillGuardHooks(finalSettings);
      finalSettings = guard.settings;
      added.push(...guard.added);
      alreadyPresent.push(...guard.alreadyPresent);
    }
    writeClaudeSettings(fs, fullPath, finalSettings);
    return {
      target,
      configPath: relPath,
      added,
      alreadyPresent,
    };
  }

  if (target === "gemini") {
    const settings = parseSettingsWithHooks(existingContent, relPath);
    const merged = mergeGroupedHookEvents(settings, GEMINI_HEARTBEAT_EVENTS, CLAUDE_HOOK_COMMAND);
    writeClaudeSettings(fs, fullPath, merged.settings);
    return {
      target,
      configPath: relPath,
      added: merged.added,
      alreadyPresent: merged.alreadyPresent,
    };
  }

  if (target === "antigravity") {
    const doc = parseAntigravityHooks(existingContent);
    const merged = mergeAntigravityHooks(doc);
    fs.write(fullPath, `${JSON.stringify(merged.doc, null, 2)}\n`);
    return {
      target,
      configPath: relPath,
      added: merged.added,
      alreadyPresent: merged.alreadyPresent,
    };
  }

  if (target === "cursor") {
    const file = parseCursorHooks(existingContent);
    const merged = mergeCursorHooks(file);
    fs.write(fullPath, `${JSON.stringify(merged.file, null, 2)}\n`);
    return {
      target,
      configPath: relPath,
      added: merged.added,
      alreadyPresent: merged.alreadyPresent,
    };
  }

  if (target === "pi") {
    const alreadyPresent = existingContent === PI_EXTENSION_CONTENT;
    if (!alreadyPresent) fs.write(fullPath, PI_EXTENSION_CONTENT);
    return {
      target,
      configPath: relPath,
      added: alreadyPresent ? [] : [...PI_HEARTBEAT_EVENTS],
      alreadyPresent: alreadyPresent ? [...PI_HEARTBEAT_EVENTS] : [],
    };
  }

  if (target === "opencode") {
    const alreadyPresent = existingContent === OPENCODE_PLUGIN_CONTENT;
    if (!alreadyPresent) fs.write(fullPath, OPENCODE_PLUGIN_CONTENT);
    return {
      target,
      configPath: relPath,
      added: alreadyPresent ? [] : [...OPENCODE_HEARTBEAT_EVENTS],
      alreadyPresent: alreadyPresent ? [...OPENCODE_HEARTBEAT_EVENTS] : [],
    };
  }

  // Codex TOML notify hook
  const notifyMatch = existingContent.match(/^\s*notify\s*=\s*(.+)$/m);
  if (notifyMatch) {
    if (notifyMatch[1].includes("aiw") && notifyMatch[1].includes("heartbeat")) {
      return {
        target,
        configPath: relPath,
        added: [],
        alreadyPresent: [...CODEX_HEARTBEAT_EVENTS],
      };
    }
    throw new Error(
      `${relPath} already configures a custom notify hook; merge \`${CODEX_NOTIFY_LINE}\` manually.`,
    );
  }
  const prefix =
    existingContent.length === 0
      ? ""
      : existingContent.endsWith("\n")
        ? existingContent
        : `${existingContent}\n`;
  fs.write(fullPath, `${prefix}${CODEX_NOTIFY_LINE}\n`);
  return {
    target,
    configPath: relPath,
    added: [...CODEX_HEARTBEAT_EVENTS],
    alreadyPresent: [],
  };
}

export function inspectHarnessHooks(
  fs: FileSystem,
  root: string,
  target: HookHarnessTarget,
): HarnessHookStatus {
  const relPath = hookConfigPath(target);
  const fullPath = join(root, relPath);
  const expectedEvents =
    target === "claude-code"
      ? AIW_HEARTBEAT_EVENTS
      : target === "gemini"
        ? GEMINI_HEARTBEAT_EVENTS
        : target === "antigravity"
          ? ANTIGRAVITY_HEARTBEAT_EVENTS
          : target === "cursor"
            ? CURSOR_HEARTBEAT_EVENTS
            : target === "pi"
              ? PI_HEARTBEAT_EVENTS
              : target === "opencode"
                ? OPENCODE_HEARTBEAT_EVENTS
                : CODEX_HEARTBEAT_EVENTS;

  if (!fs.exists(fullPath)) {
    return {
      target,
      configPath: relPath,
      state: "missing",
      installedEvents: [],
      missingEvents: [...expectedEvents],
    };
  }
  try {
    const content = fs.read(fullPath);
    let installedEvents: string[] = [];
    if (target === "claude-code" || target === "gemini") {
      const settings = parseSettingsWithHooks(content, relPath);
      installedEvents = expectedEvents.filter((event) =>
        (settings.hooks?.[event] ?? []).some((entry) =>
          entry.hooks?.some((hook) => hook.command === CLAUDE_HOOK_COMMAND),
        ),
      );
    } else if (target === "antigravity") {
      const doc = parseAntigravityHooks(content);
      const hook = doc[ANTIGRAVITY_HOOK_NAME];
      installedEvents = expectedEvents.filter((event) => {
        const list = hook?.[event];
        return (
          Array.isArray(list) &&
          (list as AntigravityHandler[]).some(
            (handler) => handler?.command === ANTIGRAVITY_HOOK_COMMAND,
          )
        );
      });
    } else if (target === "cursor") {
      const file = parseCursorHooks(content);
      installedEvents = expectedEvents.filter((event) =>
        (file.hooks?.[event] ?? []).some((entry) => entry?.command === CLAUDE_HOOK_COMMAND),
      );
    } else if (target === "pi") {
      installedEvents =
        content.includes("aiw") && content.includes("heartbeat") ? [...PI_HEARTBEAT_EVENTS] : [];
    } else if (target === "opencode") {
      installedEvents =
        content.includes("aiw") && content.includes("heartbeat")
          ? [...OPENCODE_HEARTBEAT_EVENTS]
          : [];
    } else {
      const notifyMatch = content.match(/^\s*notify\s*=\s*(.+)$/m);
      installedEvents =
        notifyMatch && notifyMatch[1].includes("aiw") && notifyMatch[1].includes("heartbeat")
          ? [...CODEX_HEARTBEAT_EVENTS]
          : [];
    }
    const missingEvents = expectedEvents.filter((event) => !installedEvents.includes(event));
    const state =
      installedEvents.length === expectedEvents.length
        ? "installed"
        : installedEvents.length > 0
          ? "partial"
          : "missing";
    return { target, configPath: relPath, state, installedEvents, missingEvents };
  } catch (error) {
    return {
      target,
      configPath: relPath,
      state: "invalid",
      installedEvents: [],
      missingEvents: [...expectedEvents],
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
