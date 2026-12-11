import { isAbsolute, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import type { HarnessHookStatus } from "../adapters/hook-installer.js";
import {
  auditStaticContext,
  type StaticContextAuditReport,
} from "../context/static-context-audit.js";
import {
  loadSkillExposureMode,
  loadUpdateSettings,
  type UpdateChannel,
  type UpdateCheckMode,
} from "../core/settings.js";
import type { FileSystem } from "../core/types.js";
import { evaluateSkills } from "../eval/skill-eval.js";
import { listInstalledPacks } from "../packages/pack-manager.js";
import { CURATED_REGISTRY } from "../packages/registry.js";
import {
  compareSemver,
  inspectWorkspaceDrift,
  readInstalledCliVersion,
  readUpdateCache,
} from "../packages/update-checker.js";
import {
  discoverCatalogSkills,
  measureSkillIndexOverhead,
  readActiveSkillGuard,
  type ActiveSkillGuard,
} from "../sdd/skill-router.js";

export const INLINE_LOG_PREVIEW_BYTES = 2048;
export const API_LOG_MAX_BYTES = 32768;
const SAFE_LOG_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export type DashboardSkillSummary = {
  id: string;
  exposure: "core" | "on-demand";
  mode: string;
  indexTokens: number;
};

export type DashboardSkillRouter = {
  exposureMode: "core" | "all";
  coreCount: number;
  onDemandCount: number;
  totalSkills: number;
  coreIndexTokens: number;
  allIndexTokens: number;
  savingsPct: number;
  activeGuard?: ActiveSkillGuard;
  skillGuardHookInstalled: boolean;
  evalHealth?: {
    passed: boolean;
    passedSkills: number;
    totalSkills: number;
    triggerPassed: number;
    triggerTotal: number;
    precision: number;
    recall: number;
  };
  skills: DashboardSkillSummary[];
};

export type DashboardReviewLoopTask = {
  id: string;
  status: string;
  detail: string;
  iterations?: number;
  reviewVerdict?: string;
  reviewerAgent?: string;
  blockerCount?: number;
  circuitBreaker?: string;
  escalatedToHuman?: boolean;
  estimatedTokens?: number;
};

export type DashboardReviewLoopRun = {
  planId: string;
  file: string;
  wallClockMs?: number;
  tasks: DashboardReviewLoopTask[];
};

export type DashboardRawLogEntry = {
  name: string;
  path: string;
  bytes: number;
  preview: string;
  truncated: boolean;
};

export type DashboardUpdatesState = {
  mode: UpdateCheckMode;
  channel: UpdateChannel;
  checkIntervalHours: number;
  checkedAt?: string;
  cliCurrent: string;
  cliLatest?: string;
  cliUpdateAvailable: boolean;
  outdatedResourcesCount: number;
  orphanedSkillsCount: number;
  partialHooksCount: number;
  packUpdates: Array<{ slug: string; installed: string; latest: string }>;
  hasAnyUpdates: boolean;
};

export type DashboardUpdatePreview = {
  prune: boolean;
  output: string;
  generatedAt: string;
};

function isInside(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function buildContextHygieneModel(
  root: string,
  fs: FileSystem,
): StaticContextAuditReport | undefined {
  try {
    return auditStaticContext(root, fs);
  } catch {
    return undefined;
  }
}

export function buildSkillRouterModel(
  fs: FileSystem,
  aiw: string,
  hooks: readonly HarnessHookStatus[],
): DashboardSkillRouter | undefined {
  try {
    const exposureMode = loadSkillExposureMode(fs, aiw);
    const catalog = discoverCatalogSkills(fs, aiw, { includeBundled: true });
    const overhead = measureSkillIndexOverhead(catalog);
    const activeGuard = readActiveSkillGuard(fs, aiw);
    const skillGuardHookInstalled = hooks.some(
      (h) => h.state === "installed" && h.installedEvents.includes("PreToolUse"),
    );

    let evalHealth: DashboardSkillRouter["evalHealth"];
    try {
      const evalReport = evaluateSkills(fs, aiw, { includeBundled: true });
      evalHealth = {
        passed: evalReport.passed,
        passedSkills: evalReport.skillsPassed,
        totalSkills: evalReport.skillsChecked,
        triggerPassed: evalReport.triggers.passed,
        triggerTotal: evalReport.triggers.total,
        precision: evalReport.triggers.precision,
        recall: evalReport.triggers.recall,
      };
    } catch {
      // Non-fatal: eval summary is advisory in dashboard.
    }

    return {
      exposureMode,
      coreCount: overhead.coreCount,
      onDemandCount: overhead.onDemandCount,
      totalSkills: overhead.totalSkills,
      coreIndexTokens: overhead.coreIndexTokens,
      allIndexTokens: overhead.allIndexTokens,
      savingsPct: overhead.savingsPct,
      ...(activeGuard ? { activeGuard } : {}),
      skillGuardHookInstalled,
      ...(evalHealth ? { evalHealth } : {}),
      skills: catalog.map((skill) => ({
        id: skill.id,
        exposure: skill.exposure,
        mode: skill.permissions?.mode ?? "write",
        indexTokens: Math.ceil((skill.name.length + skill.description.length + 24) / 4),
      })),
    };
  } catch {
    return undefined;
  }
}

export function buildReviewLoopsModel(fs: FileSystem, aiw: string): DashboardReviewLoopRun[] {
  const checkpointsDir = join(aiw, "checkpoints");
  if (!fs.exists(checkpointsDir) || !fs.list) return [];
  const files = fs
    .list(checkpointsDir)
    .filter((name) => /^orchestration-.+\.yml$/.test(name))
    .sort()
    .reverse()
    .slice(0, 10);

  const runs: DashboardReviewLoopRun[] = [];
  for (const file of files) {
    const full = join(checkpointsDir, file);
    if (!isInside(checkpointsDir, full)) continue;
    if (fs.pathType && fs.pathType(full) !== "file") continue;
    try {
      const parsed = parseYaml(fs.read(full)) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const planId = typeof parsed.plan === "string" ? parsed.plan : file.replace(/\.yml$/, "");
      const wallClockMs = typeof parsed.wallClockMs === "number" ? parsed.wallClockMs : undefined;
      const rawResults = Array.isArray(parsed.results) ? parsed.results : [];
      const tasks: DashboardReviewLoopTask[] = [];
      for (const item of rawResults) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.id !== "string" || typeof entry.status !== "string") continue;
        tasks.push({
          id: entry.id,
          status: entry.status,
          detail: typeof entry.detail === "string" ? entry.detail : "",
          ...(typeof entry.iterations === "number" ? { iterations: entry.iterations } : {}),
          ...(typeof entry.reviewVerdict === "string"
            ? { reviewVerdict: entry.reviewVerdict }
            : {}),
          ...(typeof entry.reviewerAgent === "string"
            ? { reviewerAgent: entry.reviewerAgent }
            : {}),
          ...(typeof entry.blockerCount === "number" ? { blockerCount: entry.blockerCount } : {}),
          ...(typeof entry.circuitBreaker === "string"
            ? { circuitBreaker: entry.circuitBreaker }
            : {}),
          ...(entry.escalatedToHuman === true ? { escalatedToHuman: true } : {}),
          ...(typeof entry.estimatedTokens === "number"
            ? { estimatedTokens: entry.estimatedTokens }
            : {}),
        });
      }
      runs.push({
        planId,
        file: `.aiw/checkpoints/${file}`,
        ...(wallClockMs !== undefined ? { wallClockMs } : {}),
        tasks,
      });
    } catch {
      // Ignore malformed checkpoint files safely.
    }
  }
  return runs;
}

export function isValidLogFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 160 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("..") &&
    SAFE_LOG_NAME_PATTERN.test(name)
  );
}

export function readRawLogFile(
  root: string,
  fs: FileSystem,
  name: string,
  maxBytes = API_LOG_MAX_BYTES,
): { name: string; path: string; content: string; truncated: boolean; bytes: number } | undefined {
  if (!isValidLogFilename(name)) return undefined;
  const logsDir = join(root, ".aiw/logs");
  const full = join(logsDir, name);
  if (!isInside(logsDir, full) || !isInside(root, full)) return undefined;
  if (!fs.exists(full)) return undefined;
  if (fs.pathType && fs.pathType(full) !== "file") return undefined;
  const raw = fs.read(full);
  const bytes = Buffer.byteLength(raw, "utf8");
  const truncated = raw.length > maxBytes;
  return {
    name,
    path: `.aiw/logs/${name}`,
    content: truncated ? `${raw.slice(0, maxBytes)}\n… (truncated)` : raw,
    truncated,
    bytes,
  };
}

export function listRawLogs(root: string, fs: FileSystem): DashboardRawLogEntry[] {
  const logsDir = join(root, ".aiw/logs");
  if (!fs.exists(logsDir) || !fs.list) return [];
  const names = fs
    .list(logsDir)
    .filter((name) => isValidLogFilename(name))
    .sort()
    .reverse()
    .slice(0, 12);
  const entries: DashboardRawLogEntry[] = [];
  for (const name of names) {
    const read = readRawLogFile(root, fs, name, INLINE_LOG_PREVIEW_BYTES);
    if (!read) continue;
    entries.push({
      name: read.name,
      path: read.path,
      bytes: read.bytes,
      preview: read.content,
      truncated: read.truncated,
    });
  }
  return entries;
}

export function buildUpdatesStateModel(
  root: string,
  fs: FileSystem,
  aiw: string,
): DashboardUpdatesState | undefined {
  try {
    const settings = loadUpdateSettings(fs, aiw);
    const cliCurrent = readInstalledCliVersion();
    const cache = readUpdateCache(fs, aiw);
    const cliLatest = cache && cache.channel === settings.channel ? cache.cliLatest : undefined;
    const cliUpdateAvailable = Boolean(cliLatest && compareSemver(cliCurrent, cliLatest) < 0);
    const drift = inspectWorkspaceDrift(fs, root, aiw);
    const installedPacks = listInstalledPacks(fs, aiw);
    const bundledMap = new Map(CURATED_REGISTRY.map((pkg) => [pkg.id, pkg.version]));
    const packUpdates: Array<{ slug: string; installed: string; latest: string }> = [];
    for (const pack of installedPacks) {
      const latest = cache?.registryPacks?.[pack.id] ?? bundledMap.get(pack.id);
      if (latest && compareSemver(pack.version, latest) < 0) {
        packUpdates.push({ slug: pack.slug, installed: pack.version, latest });
      }
    }
    const hasAnyUpdates = cliUpdateAvailable || drift.hasDrift || packUpdates.length > 0;
    return {
      mode: settings.mode,
      channel: settings.channel,
      checkIntervalHours: settings.checkIntervalHours,
      ...(cache?.checkedAt ? { checkedAt: cache.checkedAt } : {}),
      cliCurrent,
      ...(cliLatest ? { cliLatest } : {}),
      cliUpdateAvailable,
      outdatedResourcesCount: drift.outdatedResources.length,
      orphanedSkillsCount: drift.orphanedOnDemandSkills.length,
      partialHooksCount: drift.partialHooks.length,
      packUpdates,
      hasAnyUpdates,
    };
  } catch {
    return undefined;
  }
}
