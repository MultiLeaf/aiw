import { join } from "node:path";
import { renderResourceContentForTarget } from "../adapters/adapter.js";
import {
  HOOK_HARNESS_TARGETS,
  inspectHarnessHooks,
  installHarnessHooks,
} from "../adapters/hook-installer.js";
import { parseManifest } from "../core/manifest.js";
import {
  clampUpdateIntervalHours,
  loadUpdateSettings,
  saveUpdateSettings,
  type UpdateChannel,
  type UpdateCheckMode,
} from "../core/settings.js";
import type { CommandResult, FileSystem, Target } from "../core/types.js";
import {
  parseProjectProfile,
  profileProject,
  type ProjectProfile,
} from "../intelligence/profile.js";
import {
  DEFAULT_CURATED_REGISTRY_URL,
  updateInstalledPacks,
  type PackUpdateEntry,
} from "../packages/pack-manager.js";
import { assertPermissions } from "../packages/package-audit.js";
import {
  checkUpdates,
  formatUpdateReport,
  formatUpdateReportCompact,
  type CheckUpdatesOptions,
} from "../packages/update-checker.js";
import {
  enforceConfiguredOrganizationPolicy,
  installationRequired,
  parseApprovedPermissions,
} from "./shared.js";
import {
  personalizeBundledResource,
  pruneOrphanedOnDemandSkills,
  runBundledUpdate,
} from "./sync-helpers.js";
import type { CommandContext, WorkflowServices } from "./types.js";

const VALID_MODES = new Set<UpdateCheckMode>(["auto-check", "notify", "manual", "off"]);
const VALID_CHANNELS = new Set<UpdateChannel>(["stable", "prerelease"]);

const UPDATE_USAGE = [
  "Usage:",
  "  aiw update check [--remote] [--offline|--no-update-check] [--compact] [--json]",
  "  aiw update apply [--dry-run] [--prune] [--add=type/id,...] [--remote --allow=network:external] [--json]",
  "  aiw update config [--mode=auto-check|notify|manual|off] [--interval=hours] [--channel=stable|prerelease] [--cli=true|false] [--workspace=true|false] [--packs=true|false] [--skills=true|false] [--json]",
  "  aiw update [--dry-run] [--prune] [--add=type/id,...]",
  "  aiw update --package=path [--target=target]",
].join("\n");

function parseBooleanFlag(raw: string, name: string): boolean {
  if (raw === "true" || raw === "1" || raw === "yes") return true;
  if (raw === "false" || raw === "0" || raw === "no") return false;
  throw new Error(`Invalid boolean value for --${name}: '${raw}' (use true or false).`);
}

function readScannedProfileSync(fs: FileSystem, aiw: string): ProjectProfile | undefined {
  const profilePath = join(aiw, "profile.yml");
  if (!fs.exists(profilePath)) return undefined;
  try {
    const content = fs.read(profilePath);
    if (!/^status:\s*scanned$/m.test(content)) return undefined;
    return parseProjectProfile(content);
  } catch {
    return undefined;
  }
}

/**
 * Build a fast synchronous desired-content renderer for workspace drift inspection.
 * Reuses the exact personalization and target rendering pipeline of `aiw update`.
 */
export function buildWorkspaceDesiredRendererSync(
  fs: FileSystem,
  aiw: string,
): CheckUpdatesOptions["renderDesired"] | undefined {
  const profile = readScannedProfileSync(fs, aiw);
  if (!profile) return undefined;
  return (type, id, content, target): string => {
    const personalized = personalizeBundledResource(type, id, content, profile);
    return renderResourceContentForTarget(target, type, id, personalized);
  };
}

async function buildWorkspaceDesiredRenderer(
  fs: FileSystem,
  root: string,
  aiw: string,
  services: WorkflowServices,
): Promise<CheckUpdatesOptions["renderDesired"] | undefined> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return undefined;
  const cached = readScannedProfileSync(fs, aiw);
  const profile = cached ?? (await (services.profiler?.profile(root) ?? profileProject(root)));
  return (type, id, content, target): string => {
    const personalized = personalizeBundledResource(type, id, content, profile);
    return renderResourceContentForTarget(target, type, id, personalized);
  };
}

async function handleUpdateCheck(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const flags = args.slice(2);
  const allowedFlags = new Set([
    "--remote",
    "--offline",
    "--no-update-check",
    "--compact",
    "--json",
  ]);
  const unknown = flags.filter((flag) => !allowedFlags.has(flag));
  if (unknown.length > 0) {
    return {
      exitCode: 1,
      error: `Unknown flag(s) for \`aiw update check\`: ${unknown.join(", ")}\n${UPDATE_USAGE}`,
    };
  }
  const forceRemote = flags.includes("--remote");
  const noNetwork = flags.includes("--offline") || flags.includes("--no-update-check");
  const compact = flags.includes("--compact");
  const jsonOutput = flags.includes("--json");

  const renderDesired = await buildWorkspaceDesiredRenderer(fs, root, aiw, services);
  const report = await checkUpdates({
    root,
    aiw,
    fs,
    explicit: true,
    forceRemote,
    noNetwork,
    args,
    env: services.environment ?? process.env,
    fetchImpl: services.updateFetch ?? services.curatedRegistryFetch,
    renderDesired,
  });

  if (jsonOutput) {
    return { exitCode: 0, output: JSON.stringify(report, null, 2) };
  }
  return {
    exitCode: 0,
    output: compact ? formatUpdateReportCompact(report) : formatUpdateReport(report),
  };
}

function handleUpdateConfig(ctx: CommandContext): CommandResult {
  const { args, aiw, fs } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const flags = args.slice(2);
  const jsonOutput = flags.includes("--json");
  const settingFlags = flags.filter((flag) => flag !== "--json");
  const current = loadUpdateSettings(fs, aiw);

  if (settingFlags.length === 0) {
    if (jsonOutput) return { exitCode: 0, output: JSON.stringify(current, null, 2) };
    return {
      exitCode: 0,
      output: [
        "Update check settings (.aiw/settings.yml):",
        `- mode: ${current.mode}`,
        `- checkIntervalHours: ${current.checkIntervalHours}`,
        `- channel: ${current.channel}`,
        `- targets: cli=${current.targets.cli}, workspace=${current.targets.workspace}, packs=${current.targets.packs}, skills=${current.targets.skills}`,
      ].join("\n"),
    };
  }

  const next = {
    mode: current.mode,
    checkIntervalHours: current.checkIntervalHours,
    channel: current.channel,
    targets: { ...current.targets },
  };

  for (const flag of settingFlags) {
    if (flag.startsWith("--mode=")) {
      const value = flag.slice("--mode=".length) as UpdateCheckMode;
      if (!VALID_MODES.has(value)) {
        return {
          exitCode: 1,
          error: `Invalid update mode '${value}'. Use one of: auto-check, notify, manual, off.`,
        };
      }
      next.mode = value;
    } else if (flag.startsWith("--interval=")) {
      const parsed = Number(flag.slice("--interval=".length));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return {
          exitCode: 1,
          error: "Invalid --interval value. Provide a positive number of hours (1-720).",
        };
      }
      next.checkIntervalHours = clampUpdateIntervalHours(parsed);
    } else if (flag.startsWith("--channel=")) {
      const value = flag.slice("--channel=".length) as UpdateChannel;
      if (!VALID_CHANNELS.has(value)) {
        return {
          exitCode: 1,
          error: `Invalid update channel '${value}'. Use stable or prerelease.`,
        };
      }
      next.channel = value;
    } else if (flag.startsWith("--cli=")) {
      next.targets.cli = parseBooleanFlag(flag.slice("--cli=".length), "cli");
    } else if (flag.startsWith("--workspace=")) {
      next.targets.workspace = parseBooleanFlag(flag.slice("--workspace=".length), "workspace");
    } else if (flag.startsWith("--packs=")) {
      next.targets.packs = parseBooleanFlag(flag.slice("--packs=".length), "packs");
    } else if (flag.startsWith("--skills=")) {
      next.targets.skills = parseBooleanFlag(flag.slice("--skills=".length), "skills");
    } else {
      return {
        exitCode: 1,
        error: `Unknown flag for \`aiw update config\`: ${flag}\n${UPDATE_USAGE}`,
      };
    }
  }

  saveUpdateSettings(fs, aiw, next);
  if (jsonOutput) return { exitCode: 0, output: JSON.stringify(next, null, 2) };
  return {
    exitCode: 0,
    output: `Update settings saved: mode=${next.mode}, interval=${next.checkIntervalHours}h, channel=${next.channel}.`,
  };
}

async function handleUpdateApply(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const flags = args.slice(2);
  const dryRun = flags.includes("--dry-run");
  const prune = flags.includes("--prune");
  const remote = flags.includes("--remote");
  const jsonOutput = flags.includes("--json");

  const allowedPrefixes = ["--dry-run", "--prune", "--remote", "--json", "--add=", "--allow="];
  const unknown = flags.filter(
    (flag) => !allowedPrefixes.some((prefix) => flag === prefix || flag.startsWith(prefix)),
  );
  if (unknown.length > 0) {
    return {
      exitCode: 1,
      error: `Unknown flag(s) for \`aiw update apply\`: ${unknown.join(", ")}\n${UPDATE_USAGE}`,
    };
  }

  // 1. Prune legacy on-demand skills first (or preview on dry-run) so bundled update
  // does not spend work rewriting files slated for removal.
  const pruneResult = prune
    ? pruneOrphanedOnDemandSkills(fs, root, aiw, { dryRun })
    : { pruned: [], preserved: [], neutralRestored: [] };

  // 2. Drift-safe bundled resource update (reuses runBundledUpdate).
  const bundledArgs = [
    "update",
    ...(dryRun ? ["--dry-run"] : []),
    ...flags.filter((flag) => flag.startsWith("--add=")),
  ];
  const bundledResult = await runBundledUpdate(bundledArgs, root, fs, aiw, services);
  if (bundledResult.exitCode !== 0) return bundledResult;

  // 3. Repair any partial installed harness hooks.
  const partialHooks = HOOK_HARNESS_TARGETS.map((hookTarget) =>
    inspectHarnessHooks(fs, root, hookTarget),
  ).filter((status) => status.state === "partial");
  const hooksRepaired: string[] = [];
  for (const status of partialHooks) {
    if (dryRun) {
      hooksRepaired.push(`${status.target} (missing: ${status.missingEvents.join(", ")})`);
    } else {
      const repaired = installHarnessHooks(fs, root, status.target);
      hooksRepaired.push(`${status.target} (added: ${repaired.added.join(", ")})`);
    }
  }

  // 4. Optional remote stack pack updates (strictly gated by network:external + org policy).
  let packUpdates: PackUpdateEntry[] = [];
  if (remote) {
    const approvedPermissions = parseApprovedPermissions(args);
    assertPermissions(["network:external"], approvedPermissions);
    enforceConfiguredOrganizationPolicy(fs, aiw, {
      provider: "curated",
      source: "remote-registry",
      permissions: ["network:external"],
    });
    if (!dryRun) {
      packUpdates = await updateInstalledPacks(fs, aiw, {
        remoteUrl: DEFAULT_CURATED_REGISTRY_URL,
        fetchImpl: services.curatedRegistryFetch ?? services.updateFetch,
      });
    }
  }

  if (jsonOutput) {
    return {
      exitCode: 0,
      output: JSON.stringify(
        {
          dryRun,
          prune: pruneResult,
          bundledOutput: bundledResult.output ?? "",
          hooksRepaired,
          packUpdates,
        },
        null,
        2,
      ),
    };
  }

  const lines: string[] = [bundledResult.output ?? ""];
  if (prune) {
    lines.push(
      dryRun
        ? `prune preview: ${pruneResult.pruned.length} legacy on-demand skill(s)` +
            (pruneResult.pruned.length ? ` (${pruneResult.pruned.join(", ")})` : "")
        : `pruned legacy on-demand skills: ${pruneResult.pruned.length}` +
            (pruneResult.neutralRestored.length
              ? ` (restored ${pruneResult.neutralRestored.length} neutral catalog file(s))`
              : ""),
    );
    if (pruneResult.preserved.length > 0) {
      lines.push(`preserved modified skills: ${pruneResult.preserved.join(", ")}`);
    }
  }
  if (hooksRepaired.length > 0) {
    lines.push(`${dryRun ? "hooks to repair" : "hooks repaired"}: ${hooksRepaired.join("; ")}`);
  }
  if (remote) {
    lines.push(
      dryRun
        ? "remote packs: would check and update installed stack packs"
        : packUpdates.length > 0
          ? `packs: ${packUpdates.map((p) => `${p.slug}@${p.version} (${p.status})`).join(", ")}`
          : "packs: no installed stack packs to update",
    );
  }
  return { exitCode: 0, output: lines.filter(Boolean).join("\n") };
}

/**
 * Dispatcher for `aiw update` subcommands (`check`, `apply`, `config`) while preserving
 * backward-compatible `aiw update [--dry-run] [--prune] [--add=...]` and `aiw update --package=...`.
 */
export async function handleUpdateCommand(
  ctx: CommandContext,
  legacyPackageHandler: (ctx: CommandContext) => Promise<CommandResult>,
): Promise<CommandResult> {
  const sub = ctx.args[1];
  if (sub === "check") return await handleUpdateCheck(ctx);
  if (sub === "apply") return await handleUpdateApply(ctx);
  if (sub === "config") return handleUpdateConfig(ctx);
  if (ctx.args.some((arg) => arg.startsWith("--package="))) {
    return await legacyPackageHandler(ctx);
  }
  if (!ctx.fs.exists(join(ctx.aiw, "manifest.yml"))) return installationRequired();
  if (ctx.args.includes("--prune")) {
    const rewritten: CommandContext = {
      ...ctx,
      args: ["update", "apply", ...ctx.args.slice(1)],
    };
    return await handleUpdateApply(rewritten);
  }
  // Verify target exists cleanly before delegating to legacy bundled update
  parseManifest(ctx.fs.read(join(ctx.aiw, "manifest.yml")));
  return await runBundledUpdate(ctx.args, ctx.root, ctx.fs, ctx.aiw, ctx.services);
}

/** Helper used by `aiw status` / `aiw doctor` / `aiw next` for non-blocking update notices. */
export async function runAutoUpdateCheck(
  ctx: CommandContext,
  options: { offlineOnly?: boolean } = {},
): Promise<Awaited<ReturnType<typeof checkUpdates>>> {
  const { args, root, aiw, fs, services } = ctx;
  const renderDesired = buildWorkspaceDesiredRendererSync(fs, aiw);
  return await checkUpdates({
    root,
    aiw,
    fs,
    explicit: false,
    noNetwork: Boolean(options.offlineOnly),
    args,
    env: services.environment ?? process.env,
    fetchImpl: services.updateFetch ?? services.curatedRegistryFetch,
    renderDesired,
  });
}

export type { Target };
