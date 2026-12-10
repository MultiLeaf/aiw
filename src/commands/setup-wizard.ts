import { join } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { detectTarget, isTarget, normalizeTarget } from "../adapters/adapter.js";
import {
  inspectHarnessHooks,
  installHarnessHooks,
  normalizeHookTarget,
} from "../adapters/hook-installer.js";
import { parseManifest } from "../core/manifest.js";
import { inspectMcpConfig, installMcpConfig, normalizeMcpTarget } from "../mcp/server.js";
import { measureMcpToolOverhead } from "../mcp/tools.js";
import { configureOptionalModels } from "../models/model-onboarding.js";
import {
  parseProjectProfile,
  profileProject,
  type ProjectProfile,
} from "../intelligence/profile.js";
import { recommendCapabilities } from "../intelligence/recommendations.js";
import { loadSemanticConfig } from "../models/semantic.js";
import { offerTelemetryConsent } from "../observability/telemetry.js";
import type { CommandResult, Target } from "../core/types.js";
import type { CommandContext, CommandHandler } from "./types.js";

const SETUP_USAGE =
  "Usage: aiw setup [target | --target=target] [--yes] [--dry-run] [--select=cap1,cap2] [--all-skills] [--with-mcp|--no-mcp] [--with-hooks|--no-hooks] [--with-semantic] [--json]";

const KNOWN_FLAGS = new Set([
  "--yes",
  "-y",
  "--dry-run",
  "--all-skills",
  "--with-mcp",
  "--no-mcp",
  "--with-hooks",
  "--no-hooks",
  "--with-semantic",
  "--json",
]);

type ParsedSetupArgs = {
  requestedTarget?: string;
  yes: boolean;
  dryRun: boolean;
  select?: string[];
  allSkills: boolean;
  withMcp?: boolean;
  withHooks?: boolean;
  withSemantic: boolean;
  json: boolean;
};

type SetupReport = {
  target: Target;
  dryRun: boolean;
  alreadyInstalled: boolean;
  applied: boolean;
  profile: {
    languages: string[];
    frameworks: string[];
    packageManager: string;
    testing?: string;
    ci: string[];
  };
  selected: string[];
  stackPacks: string[];
  sync?: {
    changes: number;
    preserved: number;
    conflicts: string[];
    fingerprint?: string;
  };
  mcp: string;
  hooks: string;
  semantic: string;
  doctor?: string;
};

function parseSetupArgs(args: string[]): ParsedSetupArgs | { error: string } {
  let requestedTarget: string | undefined;
  let yes = false;
  let dryRun = false;
  let select: string[] | undefined;
  let allSkills = false;
  let withMcp: boolean | undefined;
  let withHooks: boolean | undefined;
  let withSemantic = false;
  let json = false;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--target") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) return { error: SETUP_USAGE };
      requestedTarget = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      requestedTarget = arg.slice("--target=".length);
      if (!requestedTarget) return { error: SETUP_USAGE };
      continue;
    }
    if (arg.startsWith("--select=")) {
      const items = arg
        .slice("--select=".length)
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (!items.length) return { error: SETUP_USAGE };
      select = items;
      continue;
    }
    if (!arg.startsWith("-")) {
      if (requestedTarget) return { error: SETUP_USAGE };
      requestedTarget = arg;
      continue;
    }
    if (!KNOWN_FLAGS.has(arg)) return { error: `Unknown option: ${arg}\n${SETUP_USAGE}` };
    if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--all-skills") allSkills = true;
    else if (arg === "--with-mcp") withMcp = true;
    else if (arg === "--no-mcp") withMcp = false;
    else if (arg === "--with-hooks") withHooks = true;
    else if (arg === "--no-hooks") withHooks = false;
    else if (arg === "--with-semantic") withSemantic = true;
    else if (arg === "--json") json = true;
  }
  return {
    requestedTarget,
    yes,
    dryRun,
    select,
    allSkills,
    withMcp,
    withHooks,
    withSemantic,
    json,
  };
}

function summarizeProfile(profile: ProjectProfile): SetupReport["profile"] {
  return {
    languages: [...profile.runtime.languages],
    frameworks: [...profile.frameworks],
    packageManager: profile.packageManager,
    ...(profile.testing ? { testing: profile.testing.name } : {}),
    ci: [...profile.ci],
  };
}

function formatSetupReport(report: SetupReport): string {
  const lines = [
    `AI Workflow setup ${report.dryRun ? "(dry-run preview)" : report.applied ? "complete" : "aborted"} — target: ${report.target}`,
    `  profile: languages=[${report.profile.languages.join(", ") || "none"}] frameworks=[${report.profile.frameworks.join(", ") || "none"}] pm=${report.profile.packageManager}${report.profile.testing ? ` test=${report.profile.testing}` : ""}`,
    `  capabilities (${report.selected.length}): ${report.selected.join(", ")}`,
    ...(report.stackPacks.length ? [`  stack packs: ${report.stackPacks.join(", ")}`] : []),
    ...(report.sync
      ? [
          `  sync: ${report.sync.changes} change(s), ${report.sync.preserved} preserved, ${report.sync.conflicts.length} conflict(s)`,
        ]
      : []),
    `  mcp: ${report.mcp}`,
    `  hooks: ${report.hooks}`,
    `  semantic: ${report.semantic}`,
    ...(report.doctor ? [`  doctor: ${report.doctor}`] : []),
  ];
  if (!report.dryRun && report.applied) {
    lines.push(
      "Next: start a task with `aiw task start --auto --ticket=TEAM-123` (or `--lane=light --lane-reason=...` for small localized fixes) and follow `aiw next`.",
    );
  }
  return lines.join("\n");
}

function isAffirmative(answer: string, defaultYes: boolean): boolean {
  const normalized = answer.trim().toLowerCase();
  if (!normalized) return defaultYes;
  return normalized === "y" || normalized === "yes";
}

async function handleSetup(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services, runSubcommand } = ctx;
  if (!runSubcommand) return { exitCode: 1, error: "Setup requires subcommand dispatcher." };

  const parsed = parseSetupArgs(args);
  if ("error" in parsed) return { exitCode: 1, error: parsed.error };

  const manifestPath = join(aiw, "manifest.yml");
  const alreadyInstalled = fs.exists(manifestPath);
  const activeTarget = alreadyInstalled
    ? parseManifest(fs.read(manifestPath)).target.active
    : undefined;

  const interactive =
    !parsed.yes && !parsed.dryRun && !parsed.json && Boolean(services.prompt || stdin.isTTY);
  if (!interactive && !parsed.yes && !parsed.dryRun) {
    return {
      exitCode: 1,
      error:
        "Non-interactive terminal detected. Pass `--yes` to apply recommended defaults or `--dry-run` to preview.",
    };
  }

  let terminal: ReturnType<typeof createInterface> | undefined;
  const ask: ((question: string) => Promise<string>) | undefined = interactive
    ? (services.prompt ??
      (() => {
        terminal = createInterface({ input: stdin, output: stdout });
        return (question: string): Promise<string> => terminal!.question(question);
      })())
    : undefined;

  try {
    let rawTarget = parsed.requestedTarget ?? activeTarget ?? detectTarget(root, fs) ?? "codex";
    if (ask && !parsed.requestedTarget && !alreadyInstalled) {
      const reply = (
        await ask(
          `Target agent [codex|claude|cursor|gemini|antigravity|copilot|universal] (default: ${rawTarget}): `,
        )
      ).trim();
      if (reply) rawTarget = reply;
    }
    const normalizedTarget = normalizeTarget(rawTarget);
    if (!isTarget(normalizedTarget))
      return { exitCode: 1, error: `Unsupported target: ${rawTarget}` };
    const target: Target = normalizedTarget;

    // Read-only dry-run: zero disk writes when not yet installed.
    if (parsed.dryRun) {
      const profile = await (services.profiler?.profile(root) ?? profileProject(root));
      const recommendations =
        services.recommender?.recommend(profile) ?? recommendCapabilities(profile);
      const selected =
        parsed.select ??
        recommendations.filter((rec) => rec.permissions.length === 0).map((rec) => rec.id);
      const stackPacks = [
        ...new Set(
          recommendations
            .filter((rec) => selected.includes(rec.id) && rec.pack)
            .map((rec) => rec.pack!),
        ),
      ];
      const mcpTarget = normalizeMcpTarget(target);
      const hookTarget = normalizeHookTarget(target);
      const mcpOverhead = measureMcpToolOverhead();
      const report: SetupReport = {
        target,
        dryRun: true,
        alreadyInstalled,
        applied: false,
        profile: summarizeProfile(profile),
        selected,
        stackPacks,
        mcp:
          parsed.withMcp === true
            ? mcpTarget
              ? `planned (${mcpTarget}; ~${mcpOverhead.estimatedTokensPerTurn} est. standing tokens/turn)`
              : "unsupported"
            : parsed.withMcp === false
              ? "skipped (--no-mcp)"
              : mcpTarget
                ? `skipped (CLI-first default, 0 standing tokens; pass --with-mcp to install ~${mcpOverhead.estimatedTokensPerTurn} tok/turn)`
                : "unsupported",
        hooks:
          parsed.withHooks === false
            ? "skipped (--no-hooks)"
            : hookTarget
              ? `planned (${hookTarget})`
              : "unsupported",
        semantic: parsed.withSemantic
          ? "planned (--with-semantic)"
          : "skipped (BM25 + native search default; opt into embeddings for large >300-500 file repos via --with-semantic)",
      };
      return {
        exitCode: 0,
        output: parsed.json ? JSON.stringify(report, null, 2) : formatSetupReport(report),
      };
    }

    // 1. Install (idempotent, non-interactive so setup owns prompts)
    if (!alreadyInstalled) {
      const installRes = await runSubcommand([
        "install",
        `--target=${target}`,
        "--non-interactive",
      ]);
      if (installRes.exitCode !== 0) return installRes;
    }

    // 2. Scan repository profile
    const scanRes = await runSubcommand(["scan"]);
    if (scanRes.exitCode !== 0) return scanRes;
    const profile = parseProjectProfile(fs.read(join(aiw, "profile.yml")));

    // 3. Recommend & select capabilities (excluding external network skills unless explicitly selected)
    const recommendations =
      services.recommender?.recommend(profile) ?? recommendCapabilities(profile);
    let selected =
      parsed.select ??
      recommendations.filter((rec) => rec.permissions.length === 0).map((rec) => rec.id);
    if (ask && !parsed.select) {
      const summary = recommendations
        .filter((rec) => rec.permissions.length === 0)
        .map((rec) => (rec.pack ? `${rec.id} (${rec.pack})` : rec.id))
        .join(", ");
      const reply = (
        await ask(
          `Recommended capabilities: ${summary}\nPress Enter to accept all, or enter comma-separated IDs: `,
        )
      ).trim();
      if (reply) {
        selected = reply
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
      }
    }
    const stackPacks = [
      ...new Set(
        recommendations
          .filter((rec) => selected.includes(rec.id) && rec.pack)
          .map((rec) => rec.pack!),
      ),
    ];

    const recRes = await runSubcommand(["recommend", `--select=${selected.join(",")}`]);
    if (recRes.exitCode !== 0) return recRes;

    // 4. Sync preview & approval (no manual fingerprint copy-paste)
    const syncFlags = parsed.allSkills ? ["--all-skills"] : [];
    const previewRes = await runSubcommand(["sync", "--preview", ...syncFlags]);
    if (previewRes.exitCode !== 0) return previewRes;
    const preview = JSON.parse(previewRes.output ?? "{}") as {
      plan: { changes: unknown[]; preserved: unknown[]; conflicts: string[] };
      fingerprint: string;
    };
    if (preview.plan.conflicts.length > 0) {
      return {
        exitCode: 1,
        error: `Setup sync paused due to conflicts (no files overwritten): ${preview.plan.conflicts.join(", ")}`,
      };
    }

    let applySync = true;
    if (ask) {
      const reply = await ask(
        `Apply ${preview.plan.changes.length} synced file change(s) for ${target}? [Y/n] `,
      );
      applySync = isAffirmative(reply, true);
    }

    if (!applySync) {
      const report: SetupReport = {
        target,
        dryRun: false,
        alreadyInstalled,
        applied: false,
        profile: summarizeProfile(profile),
        selected,
        stackPacks,
        sync: {
          changes: preview.plan.changes.length,
          preserved: preview.plan.preserved.length,
          conflicts: preview.plan.conflicts,
          fingerprint: preview.fingerprint,
        },
        mcp: "skipped",
        hooks: "skipped",
        semantic: "skipped",
      };
      return {
        exitCode: 0,
        output: parsed.json ? JSON.stringify(report, null, 2) : formatSetupReport(report),
      };
    }

    const applyRes = await runSubcommand([
      "sync",
      `--approve-plan=${preview.fingerprint}`,
      ...syncFlags,
    ]);
    if (applyRes.exitCode !== 0) return applyRes;

    // 5. Optional integrations: MCP, harness hooks, semantic index, and interactive models/telemetry
    let mcpStatus = "unsupported";
    const mcpTarget = normalizeMcpTarget(target);
    if (mcpTarget) {
      const current = inspectMcpConfig(fs, root, mcpTarget);
      const mcpOverhead = measureMcpToolOverhead();
      if (current.state === "installed") {
        mcpStatus = `already installed (${current.configPath})`;
      } else if (parsed.withMcp === false) {
        mcpStatus = "skipped (--no-mcp)";
      } else {
        const shouldInstall =
          parsed.withMcp === true ||
          (ask
            ? isAffirmative(
                await ask(
                  `Optional: configure local MCP server (ai-workflow) for ${mcpTarget}? Adds ~${mcpOverhead.estimatedTokensPerTurn} est. standing schema tokens/turn; CLI commands are already available at 0 standing tokens. [y/N] `,
                ),
                false,
              )
            : false);
        if (shouldInstall) {
          const installed = installMcpConfig(fs, root, mcpTarget);
          mcpStatus = `installed (${installed.configPath})`;
        } else {
          mcpStatus =
            parsed.yes && parsed.withMcp === undefined
              ? "skipped (CLI-first default; pass --with-mcp to enable)"
              : "skipped";
        }
      }
    }

    let hooksStatus = "unsupported";
    const hookTarget = normalizeHookTarget(target);
    if (hookTarget) {
      const current = inspectHarnessHooks(fs, root, hookTarget);
      if (current.state === "installed") {
        hooksStatus = `already installed (${current.configPath})`;
      } else if (parsed.withHooks === false) {
        hooksStatus = "skipped (--no-hooks)";
      } else {
        const shouldInstall =
          parsed.withHooks === true ||
          parsed.yes ||
          (ask
            ? isAffirmative(
                await ask(`Install harness heartbeat hooks for ${hookTarget}? [Y/n] `),
                true,
              )
            : false);
        if (shouldInstall) {
          const installed = installHarnessHooks(fs, root, hookTarget);
          hooksStatus = `installed (${installed.configPath})`;
        } else {
          hooksStatus = "skipped";
        }
      }
    }

    if (ask && !services.prompt && !fs.exists(join(aiw, "settings.yml"))) {
      await configureOptionalModels(fs, aiw, ask);
      await offerTelemetryConsent(fs, aiw, ask);
    }

    let semanticStatus =
      "skipped (BM25 + native search default; opt into embeddings for large >300-500 file repos via --with-semantic)";
    const semanticConfigured = Boolean(loadSemanticConfig(fs, aiw)?.enabled);
    if (parsed.withSemantic || semanticConfigured) {
      const idxRes = await runSubcommand(["semantic", "index"]);
      semanticStatus =
        idxRes.exitCode === 0
          ? "indexed"
          : `skipped (${idxRes.error ?? "embedding provider unavailable"})`;
    }

    // 6. Final health verification via doctor
    const doctorRes = await runSubcommand(["doctor", "--non-interactive"]);
    const doctorSummary =
      doctorRes.exitCode === 0 ? "ok" : `issues detected (${doctorRes.error ?? "see aiw doctor"})`;

    const report: SetupReport = {
      target,
      dryRun: false,
      alreadyInstalled,
      applied: true,
      profile: summarizeProfile(profile),
      selected,
      stackPacks,
      sync: {
        changes: preview.plan.changes.length,
        preserved: preview.plan.preserved.length,
        conflicts: preview.plan.conflicts,
        fingerprint: preview.fingerprint,
      },
      mcp: mcpStatus,
      hooks: hooksStatus,
      semantic: semanticStatus,
      doctor: doctorSummary,
    };

    return {
      exitCode: doctorRes.exitCode,
      output: parsed.json ? JSON.stringify(report, null, 2) : formatSetupReport(report),
      ...(doctorRes.exitCode !== 0 && doctorRes.error ? { error: doctorRes.error } : {}),
    };
  } finally {
    terminal?.close();
  }
}

export const setupWizardCommands: Record<string, CommandHandler> = {
  setup: handleSetup,
};
