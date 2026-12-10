import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument, stringify } from "yaml";
import {
  parseSkillDocument,
  renderResourcePath,
  resolveSkillExposure,
} from "../adapters/adapter.js";
import { HOOK_HARNESS_TARGETS, inspectHarnessHooks } from "../adapters/hook-installer.js";
import { parseManifest } from "../core/manifest.js";
import {
  loadSkillExposureMode,
  loadUpdateSettings,
  type UpdateChannel,
  type UpdateSettings,
} from "../core/settings.js";
import type { FileSystem, Target } from "../core/types.js";
import { loadBundledResources } from "./bundled-resources.js";
import { parseLock, type LockedPackage } from "./lockfile.js";
import { parseOwnership, type OwnedFile } from "./ownership.js";
import { checksumPackage } from "./package-integrity.js";
import { listInstalledPacks } from "./pack-manager.js";
import {
  CURATED_REGISTRY,
  DEFAULT_CURATED_REGISTRY_URL,
  fetchCuratedRemoteRegistry,
  type RegistryPackage,
} from "./registry.js";

export const UPDATE_CACHE_FILE = "update-cache.yml";
export const NPM_PACKAGE_NAME = "@multileaf/ai-workflow";
export const NPM_REGISTRY_LATEST_URL =
  "https://registry.npmjs.org/%40multileaf%2Fai-workflow/latest";
export const NPM_REGISTRY_DIST_TAGS_URL =
  "https://registry.npmjs.org/-/package/%40multileaf%2Fai-workflow/dist-tags";
export const DEFAULT_UPDATE_FETCH_TIMEOUT_MS = 1500;

export type UpdateCache = {
  schema: 1;
  checkedAt: string;
  channel: UpdateChannel;
  cliLatest?: string;
  registryPacks?: Record<string, string>;
};

export type CliUpdateStatus = {
  current: string;
  latest?: string;
  updateAvailable: boolean;
  source: "remote" | "cache" | "skipped" | "offline";
};

export type OrphanedSkillCandidate = {
  id: string;
  path: string;
  owned: boolean;
  modified: boolean;
  neutralCatalogPresent: boolean;
};

export type WorkspaceDriftStatus = {
  installed: boolean;
  target?: Target;
  skillExposure: "core" | "all";
  outdatedResources: Array<{ type: string; id: string; path: string }>;
  conflicts: string[];
  orphanedOnDemandSkills: OrphanedSkillCandidate[];
  partialHooks: Array<{ target: string; configPath: string; missingEvents: string[] }>;
  hasDrift: boolean;
};

export type PackUpdateCheckItem = {
  id: string;
  slug: string;
  installed: string;
  latest?: string;
  updateAvailable: boolean;
  source: "bundled" | "remote" | "cache";
};

export type ExternalLockedItem = {
  id: string;
  version: string;
  provider: string;
  source: string;
};

export type UpdateCheckReport = {
  checkedAt: string;
  mode: UpdateSettings["mode"];
  channel: UpdateChannel;
  remoteAttempted: boolean;
  cacheUsed: boolean;
  cli: CliUpdateStatus;
  workspace: WorkspaceDriftStatus;
  packs: PackUpdateCheckItem[];
  externalPackages: ExternalLockedItem[];
  hasAnyUpdates: boolean;
  summaryLines: string[];
};

export type CheckUpdatesOptions = {
  root: string;
  aiw: string;
  fs: FileSystem;
  /** True when explicitly invoked via `aiw update check` (bypasses `manual` suppression). */
  explicit?: boolean;
  /** Force remote check ignoring TTL cache (e.g. `aiw update check --remote`). */
  forceRemote?: boolean;
  /** Disable remote check even in auto-check mode (`--no-update-check` / `--offline`). */
  noNetwork?: boolean;
  /** CLI args to detect `--no-update-check` / `--json`. */
  args?: string[];
  /** Environment variables (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional custom fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** Current timestamp override (for deterministic tests). */
  now?: Date;
  /** Current CLI version override (defaults to `package.json`). */
  currentVersion?: string;
  /** Timeout in milliseconds for remote metadata requests. */
  timeoutMs?: number;
  /** Optional resource content renderer used to detect exact workspace drift. */
  renderDesired?: (
    type: "skills" | "rules" | "agents" | "hooks" | "templates",
    id: string,
    content: string,
    target: Target,
  ) => string;
};

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

function parseSemver(version: string): ParsedSemver | undefined {
  const cleaned = version.trim().replace(/^v/, "").split("+", 1)[0];
  const [corePart, prePart] = cleaned.split("-", 2);
  const parts = corePart.split(".");
  if (parts.length !== 3) return undefined;
  const nums = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : Number.NaN));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: prePart ? prePart.split(".") : [],
  };
}

/** Compare two SemVer strings: returns -1 if a < b, 0 if equal, 1 if a > b. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : undefined;
    const nb = /^\d+$/.test(ib) ? Number(ib) : undefined;
    if (na !== undefined && nb !== undefined) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (na !== undefined) {
      return -1;
    } else if (nb !== undefined) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

export function readInstalledCliVersion(): string {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "../../package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Ensure `.aiw/.gitignore` ignores `update-cache.yml` idempotently. */
export function ensureUpdateCacheIgnored(fs: FileSystem, aiwPath: string): void {
  const ignorePath = join(aiwPath, ".gitignore");
  const existing = fs.exists(ignorePath) ? fs.read(ignorePath) : "";
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(UPDATE_CACHE_FILE)) return;
  const prefix = existing && !existing.endsWith("\n") ? `${existing}\n` : existing;
  fs.write(ignorePath, `${prefix}${UPDATE_CACHE_FILE}\n`);
}

export function readUpdateCache(fs: FileSystem, aiwPath: string): UpdateCache | undefined {
  const cachePath = join(aiwPath, UPDATE_CACHE_FILE);
  if (!fs.exists(cachePath)) return undefined;
  try {
    const parsed = parseDocument(fs.read(cachePath)).toJSON() as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || parsed.schema !== 1) return undefined;
    if (typeof parsed.checkedAt !== "string") return undefined;
    const channel: UpdateChannel = parsed.channel === "prerelease" ? "prerelease" : "stable";
    const cliLatest = typeof parsed.cliLatest === "string" ? parsed.cliLatest : undefined;
    const registryPacks: Record<string, string> = {};
    if (
      parsed.registryPacks &&
      typeof parsed.registryPacks === "object" &&
      !Array.isArray(parsed.registryPacks)
    ) {
      for (const [k, v] of Object.entries(parsed.registryPacks as Record<string, unknown>)) {
        if (typeof v === "string") registryPacks[k] = v;
      }
    }
    return {
      schema: 1,
      checkedAt: parsed.checkedAt,
      channel,
      ...(cliLatest ? { cliLatest } : {}),
      ...(Object.keys(registryPacks).length > 0 ? { registryPacks } : {}),
    };
  } catch {
    return undefined;
  }
}

export function writeUpdateCache(fs: FileSystem, aiwPath: string, cache: UpdateCache): void {
  try {
    if (!fs.exists(aiwPath)) return;
    ensureUpdateCacheIgnored(fs, aiwPath);
    fs.write(join(aiwPath, UPDATE_CACHE_FILE), stringify(cache));
  } catch {
    // Non-fatal: cache write errors must never break CLI execution.
  }
}

export function isUpdateCacheFresh(
  cache: UpdateCache | undefined,
  nowMs: number,
  intervalHours: number,
  channel: UpdateChannel,
): boolean {
  if (!cache || cache.channel !== channel) return false;
  const checkedMs = Date.parse(cache.checkedAt);
  if (!Number.isFinite(checkedMs)) return false;
  return nowMs - checkedMs < intervalHours * 60 * 60 * 1000;
}

export function shouldRunRemoteUpdateCheck(options: {
  settings: UpdateSettings;
  explicit: boolean;
  forceRemote: boolean;
  noNetwork: boolean;
  args: string[];
  env: Readonly<Record<string, string | undefined>>;
  hasFetchOverride: boolean;
}): boolean {
  if (options.noNetwork) return false;
  if (options.args.includes("--no-update-check")) return false;
  if (options.env.AIW_NO_UPDATE_CHECK === "1" || options.env.AIW_NO_UPDATE_CHECK === "true")
    return false;
  if (options.explicit && options.forceRemote) return true;
  if (options.env.CI === "true" || options.env.CI === "1") return false;
  if (options.env.VITEST === "true" && !options.hasFetchOverride) return false;
  if (options.explicit) return options.settings.mode !== "off";
  if (options.args.includes("--json")) return false;
  return options.settings.mode === "auto-check";
}

export function findOrphanedOnDemandSkills(
  fs: FileSystem,
  root: string,
  aiw: string,
  target: Target,
  skillExposure: "core" | "all",
): OrphanedSkillCandidate[] {
  if (skillExposure !== "core" || target === "universal") return [];
  const ownershipPath = join(aiw, "ownership.yml");
  const owned: OwnedFile[] = fs.exists(ownershipPath) ? parseOwnership(fs.read(ownershipPath)) : [];
  const ownedByPath = new Map(owned.map((entry) => [entry.path, entry]));
  const bundledSkills = loadBundledResources(target).filter((r) => r.type === "skills");
  const candidates: OrphanedSkillCandidate[] = [];
  const seenPaths = new Set<string>();

  for (const resource of bundledSkills) {
    const parsed = parseSkillDocument(resource.content, resource.id);
    const exposure = resolveSkillExposure(resource.id, parsed.metadata);
    if (exposure !== "on-demand") continue;
    const relTargetPath = renderResourcePath(target, "skills", resource.id);
    const relNeutralPath = renderResourcePath("universal", "skills", resource.id);
    if (relTargetPath === relNeutralPath || seenPaths.has(relTargetPath)) continue;
    const fullTargetPath = join(root, relTargetPath);
    if (!fs.exists(fullTargetPath) || fs.pathType?.(fullTargetPath) !== "file") continue;
    seenPaths.add(relTargetPath);
    const ownedEntry = ownedByPath.get(relTargetPath);
    const modified = ownedEntry
      ? `sha256-${checksumPackage(fs.read(fullTargetPath))}` !== ownedEntry.checksum
      : false;
    const neutralCatalogPresent = fs.exists(join(root, relNeutralPath));
    candidates.push({
      id: resource.id,
      path: relTargetPath,
      owned: Boolean(ownedEntry),
      modified,
      neutralCatalogPresent,
    });
  }
  return candidates.sort((a, b) => a.id.localeCompare(b.id));
}

export function inspectWorkspaceDrift(
  fs: FileSystem,
  root: string,
  aiw: string,
  renderDesired?: CheckUpdatesOptions["renderDesired"],
): WorkspaceDriftStatus {
  const manifestPath = join(aiw, "manifest.yml");
  if (!fs.exists(manifestPath)) {
    return {
      installed: false,
      skillExposure: "core",
      outdatedResources: [],
      conflicts: [],
      orphanedOnDemandSkills: [],
      partialHooks: [],
      hasDrift: false,
    };
  }
  const target = parseManifest(fs.read(manifestPath)).target.active;
  const skillExposure = loadSkillExposureMode(fs, aiw);
  const orphanedOnDemandSkills = findOrphanedOnDemandSkills(fs, root, aiw, target, skillExposure);
  const partialHooks = HOOK_HARNESS_TARGETS.map((hookTarget) =>
    inspectHarnessHooks(fs, root, hookTarget),
  )
    .filter((status) => status.state === "partial")
    .map((status) => ({
      target: status.target,
      configPath: status.configPath,
      missingEvents: status.missingEvents,
    }));

  const outdatedResources: Array<{ type: string; id: string; path: string }> = [];
  const conflicts: string[] = [];
  const ownershipPath = join(aiw, "ownership.yml");
  if (fs.exists(ownershipPath)) {
    const owned = parseOwnership(fs.read(ownershipPath));
    const bundledMap = new Map(
      loadBundledResources(target).map((resource) => [`${resource.type}/${resource.id}`, resource]),
    );
    const orphanedPaths = new Set(orphanedOnDemandSkills.map((item) => item.path));
    for (const file of owned) {
      if (!file.resourceType || !file.resourceId) continue;
      if (orphanedPaths.has(file.path)) continue;
      const key = `${file.resourceType}/${file.resourceId}`;
      const resource = bundledMap.get(key);
      if (!resource) continue;
      const fullPath = join(root, file.path);
      if (!fs.exists(fullPath)) continue;
      const bytes = fs.read(fullPath);
      if (`sha256-${checksumPackage(bytes)}` !== file.checksum) {
        conflicts.push(file.path);
        continue;
      }
      if (renderDesired) {
        const desired = renderDesired(
          resource.type,
          resource.id,
          resource.content,
          (file.target as Target | undefined) ?? target,
        );
        if (desired !== bytes) {
          outdatedResources.push({
            type: resource.type,
            id: resource.id,
            path: file.path,
          });
        }
      }
    }
  }

  const hasDrift =
    outdatedResources.length > 0 || orphanedOnDemandSkills.length > 0 || partialHooks.length > 0;
  return {
    installed: true,
    target,
    skillExposure,
    outdatedResources,
    conflicts,
    orphanedOnDemandSkills,
    partialHooks,
    hasDrift,
  };
}

async function fetchNpmLatestVersion(
  channel: UpdateChannel,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | undefined> {
  const url = channel === "prerelease" ? NPM_REGISTRY_DIST_TAGS_URL : NPM_REGISTRY_LATEST_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    const data = (await response.json()) as Record<string, unknown>;
    if (channel === "prerelease") {
      const candidates = Object.values(data).filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      );
      if (candidates.length === 0) return undefined;
      return candidates.sort((a, b) => compareSemver(b, a))[0];
    }
    return typeof data.version === "string" ? data.version : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemotePackVersions(
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Record<string, string> | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const wrappedFetch: typeof fetch = (input, init) =>
      fetchImpl(input, { ...init, signal: controller.signal });
    const registry = await fetchCuratedRemoteRegistry(DEFAULT_CURATED_REGISTRY_URL, wrappedFetch);
    const versions: Record<string, string> = {};
    for (const pkg of registry.packages) {
      versions[pkg.id] = pkg.version;
    }
    return versions;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function readExternalLockedPackages(fs: FileSystem, aiw: string): ExternalLockedItem[] {
  const lockPath = join(aiw, "lock.yml");
  if (!fs.exists(lockPath)) return [];
  try {
    const locked: LockedPackage[] = parseLock(fs.read(lockPath));
    return locked
      .filter((entry) => entry.provider !== "curated" && entry.provider !== "bundled")
      .map((entry) => ({
        id: entry.id,
        version: entry.version,
        provider: entry.provider,
        source: entry.source,
      }));
  } catch {
    return [];
  }
}

export async function checkUpdates(options: CheckUpdatesOptions): Promise<UpdateCheckReport> {
  const { root, aiw, fs } = options;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const args = options.args ?? [];
  const settings = loadUpdateSettings(fs, aiw);
  const currentVersion = options.currentVersion ?? readInstalledCliVersion();
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_FETCH_TIMEOUT_MS;
  const workspace = settings.targets.workspace
    ? inspectWorkspaceDrift(fs, root, aiw, options.renderDesired)
    : {
        installed: fs.exists(join(aiw, "manifest.yml")),
        skillExposure: loadSkillExposureMode(fs, aiw),
        outdatedResources: [],
        conflicts: [],
        orphanedOnDemandSkills: [],
        partialHooks: [],
        hasDrift: false,
      };

  const installedPacks = settings.targets.packs ? listInstalledPacks(fs, aiw) : [];
  const externalPackages = settings.targets.skills ? readExternalLockedPackages(fs, aiw) : [];

  const allowRemote = shouldRunRemoteUpdateCheck({
    settings,
    explicit: Boolean(options.explicit),
    forceRemote: Boolean(options.forceRemote),
    noNetwork: Boolean(options.noNetwork),
    args,
    env,
    hasFetchOverride: Boolean(options.fetchImpl),
  });

  const existingCache = readUpdateCache(fs, aiw);
  const cacheFresh =
    !options.forceRemote &&
    isUpdateCacheFresh(existingCache, now.getTime(), settings.checkIntervalHours, settings.channel);

  let cliLatest: string | undefined;
  let cliSource: CliUpdateStatus["source"] = "skipped";
  let remotePackVersions: Record<string, string> | undefined;
  let packVersionSource: "bundled" | "remote" | "cache" = "bundled";
  let remoteAttempted = false;
  let cacheUsed = false;

  if (allowRemote && cacheFresh && existingCache) {
    cacheUsed = true;
    cliLatest = settings.targets.cli ? existingCache.cliLatest : undefined;
    cliSource = cliLatest ? "cache" : "skipped";
    if (existingCache.registryPacks) {
      remotePackVersions = existingCache.registryPacks;
      packVersionSource = "cache";
    }
  } else if (allowRemote) {
    remoteAttempted = true;
    const fetchImpl = options.fetchImpl ?? fetch;
    const [fetchedCli, fetchedPacks] = await Promise.all([
      settings.targets.cli
        ? fetchNpmLatestVersion(settings.channel, fetchImpl, timeoutMs)
        : Promise.resolve(undefined),
      settings.targets.packs && installedPacks.length > 0
        ? fetchRemotePackVersions(fetchImpl, timeoutMs)
        : Promise.resolve(undefined),
    ]);
    if (fetchedCli) {
      cliLatest = fetchedCli;
      cliSource = "remote";
    } else if (settings.targets.cli) {
      cliSource = "offline";
    }
    if (fetchedPacks) {
      remotePackVersions = fetchedPacks;
      packVersionSource = "remote";
    }
    if (fetchedCli || fetchedPacks) {
      writeUpdateCache(fs, aiw, {
        schema: 1,
        checkedAt: now.toISOString(),
        channel: settings.channel,
        ...(fetchedCli ? { cliLatest: fetchedCli } : {}),
        ...(fetchedPacks ? { registryPacks: fetchedPacks } : {}),
      });
    }
  } else if (existingCache && existingCache.channel === settings.channel && settings.targets.cli) {
    if (existingCache.cliLatest && settings.mode !== "off") {
      cliLatest = existingCache.cliLatest;
      cliSource = "cache";
      cacheUsed = true;
    }
  }

  const cliUpdateAvailable = Boolean(cliLatest && compareSemver(currentVersion, cliLatest) < 0);
  const bundledPackMap = new Map<string, RegistryPackage>(
    CURATED_REGISTRY.map((pkg) => [pkg.id, pkg]),
  );

  const packs: PackUpdateCheckItem[] = installedPacks.map((pack) => {
    const latest = remotePackVersions?.[pack.id] ?? bundledPackMap.get(pack.id)?.version;
    const source: PackUpdateCheckItem["source"] = remotePackVersions?.[pack.id]
      ? packVersionSource
      : "bundled";
    const updateAvailable = Boolean(latest && compareSemver(pack.version, latest) < 0);
    return {
      id: pack.id,
      slug: pack.slug,
      installed: pack.version,
      ...(latest ? { latest } : {}),
      updateAvailable,
      source,
    };
  });

  const summaryLines: string[] = [];
  if (cliUpdateAvailable && cliLatest) {
    summaryLines.push(
      `CLI update available: ${NPM_PACKAGE_NAME} ${currentVersion} -> ${cliLatest}`,
    );
  }
  if (workspace.outdatedResources.length > 0) {
    summaryLines.push(
      `${workspace.outdatedResources.length} bundled resource(s) have updates available`,
    );
  }
  if (workspace.orphanedOnDemandSkills.length > 0) {
    summaryLines.push(
      `${workspace.orphanedOnDemandSkills.length} legacy on-demand skill(s) still exposed in harness dir (run \`aiw update apply --prune\`)`,
    );
  }
  if (workspace.partialHooks.length > 0) {
    summaryLines.push(
      `${workspace.partialHooks.length} harness hook config(s) missing events (run \`aiw doctor --fix\`)`,
    );
  }
  const outdatedPacks = packs.filter((pack) => pack.updateAvailable);
  if (outdatedPacks.length > 0) {
    summaryLines.push(
      `${outdatedPacks.length} stack pack update(s): ${outdatedPacks.map((p) => `${p.slug} ${p.installed}->${p.latest}`).join(", ")}`,
    );
  }

  const hasAnyUpdates = cliUpdateAvailable || workspace.hasDrift || outdatedPacks.length > 0;

  return {
    checkedAt: now.toISOString(),
    mode: settings.mode,
    channel: settings.channel,
    remoteAttempted,
    cacheUsed,
    cli: {
      current: currentVersion,
      ...(cliLatest ? { latest: cliLatest } : {}),
      updateAvailable: cliUpdateAvailable,
      source: cliSource,
    },
    workspace,
    packs,
    externalPackages,
    hasAnyUpdates,
    summaryLines,
  };
}

export function formatUpdateReport(report: UpdateCheckReport): string {
  const lines: string[] = [
    `AI Workflow Update Check — status: ${report.hasAnyUpdates ? "UPDATES AVAILABLE" : "UP TO DATE"}`,
    `Mode: ${report.mode} · Channel: ${report.channel}${report.cacheUsed ? " (cached)" : ""}`,
    "",
    `CLI (${NPM_PACKAGE_NAME}): v${report.cli.current}` +
      (report.cli.updateAvailable && report.cli.latest
        ? ` -> v${report.cli.latest} available (upgrade: \`npm i -g ${NPM_PACKAGE_NAME}@latest\` or \`npx ${NPM_PACKAGE_NAME}@latest\`)`
        : report.cli.latest
          ? ` (latest v${report.cli.latest}, ${report.cli.source})`
          : ` (${report.cli.source})`),
  ];

  if (report.workspace.installed) {
    lines.push(
      `Workspace (${report.workspace.target}, exposure=${report.workspace.skillExposure}): ` +
        (report.workspace.hasDrift
          ? `${report.workspace.outdatedResources.length} outdated resource(s), ${report.workspace.orphanedOnDemandSkills.length} legacy on-demand skill(s), ${report.workspace.partialHooks.length} partial hook(s)`
          : "in sync with current CLI"),
    );
    for (const item of report.workspace.outdatedResources.slice(0, 12)) {
      lines.push(`  - [outdated] ${item.path} (${item.type}/${item.id})`);
    }
    if (report.workspace.outdatedResources.length > 12) {
      lines.push(`  - ... and ${report.workspace.outdatedResources.length - 12} more`);
    }
    for (const skill of report.workspace.orphanedOnDemandSkills.slice(0, 12)) {
      lines.push(
        `  - [legacy-on-demand] ${skill.path}${skill.modified ? " (modified — preserved)" : ""}`,
      );
    }
    if (report.workspace.orphanedOnDemandSkills.length > 12) {
      lines.push(`  - ... and ${report.workspace.orphanedOnDemandSkills.length - 12} more`);
    }
    for (const hook of report.workspace.partialHooks) {
      lines.push(
        `  - [partial-hook] ${hook.target} (${hook.configPath}): missing ${hook.missingEvents.join(", ")}`,
      );
    }
    if (report.workspace.conflicts.length > 0) {
      lines.push(
        `  - [preserved-conflicts] ${report.workspace.conflicts.length} manually edited file(s) left untouched`,
      );
    }
  } else {
    lines.push("Workspace: not installed in this directory.");
  }

  if (report.packs.length > 0) {
    lines.push(`Stack packs (${report.packs.length}):`);
    for (const pack of report.packs) {
      lines.push(
        `  - ${pack.slug} (${pack.id}): ${pack.installed}` +
          (pack.updateAvailable && pack.latest ? ` -> ${pack.latest} available` : " (up-to-date)"),
      );
    }
  } else {
    lines.push("Stack packs: none installed.");
  }

  if (report.externalPackages.length > 0) {
    lines.push(
      `External skills/packages (${report.externalPackages.length} locked): check with \`aiw skills check --allow=network:external\``,
    );
    for (const ext of report.externalPackages) {
      lines.push(`  - ${ext.id}@${ext.version} (${ext.provider}: ${ext.source})`);
    }
  }

  if (report.hasAnyUpdates) {
    lines.push("");
    lines.push(
      "Next: run `aiw update apply --dry-run` (add `--prune` to remove legacy on-demand skills).",
    );
  }
  return lines.join("\n");
}

export function formatUpdateReportCompact(report: UpdateCheckReport): string {
  const status = report.hasAnyUpdates ? "UPDATES" : "OK";
  const cliPart =
    report.cli.updateAvailable && report.cli.latest
      ? `cli=${report.cli.current}->${report.cli.latest}`
      : `cli=${report.cli.current}`;
  const wsPart = `outdated=${report.workspace.outdatedResources.length} legacy_skills=${report.workspace.orphanedOnDemandSkills.length} hooks=${report.workspace.partialHooks.length}`;
  const packUpdates = report.packs.filter((p) => p.updateAvailable).length;
  const line1 = `updates=${status} | ${cliPart} | ${wsPart} | packs=${packUpdates}/${report.packs.length} | mode=${report.mode}`;
  if (!report.hasAnyUpdates) return line1;
  const cmd =
    report.workspace.orphanedOnDemandSkills.length > 0
      ? "aiw update apply --prune"
      : report.workspace.outdatedResources.length > 0
        ? "aiw update apply"
        : report.cli.updateAvailable
          ? `npm i -g ${NPM_PACKAGE_NAME}@latest`
          : "aiw pack update --allow=network:external";
  return `${line1}\ncmd: ${cmd}`;
}

/** Discrete 1-line notice for `aiw status` / `aiw doctor`. Returns undefined if nothing to report. */
export function formatInlineUpdateNotice(report: UpdateCheckReport): string | undefined {
  if (!report.hasAnyUpdates) return undefined;
  const parts: string[] = [];
  if (report.cli.updateAvailable && report.cli.latest) {
    parts.push(`CLI ${report.cli.current} -> ${report.cli.latest}`);
  }
  if (report.workspace.outdatedResources.length > 0) {
    parts.push(`${report.workspace.outdatedResources.length} bundled resource(s)`);
  }
  if (report.workspace.orphanedOnDemandSkills.length > 0) {
    parts.push(`${report.workspace.orphanedOnDemandSkills.length} legacy on-demand skill(s)`);
  }
  if (report.workspace.partialHooks.length > 0) {
    parts.push(`${report.workspace.partialHooks.length} partial hook(s)`);
  }
  const packCount = report.packs.filter((p) => p.updateAvailable).length;
  if (packCount > 0) parts.push(`${packCount} pack update(s)`);
  if (parts.length === 0) return undefined;
  return `Update available: ${parts.join(", ")}. Run \`aiw update check\` or \`aiw update apply --prune\`.`;
}

/** Compact local drift hint for `aiw next` when skills/hooks lag behind the running CLI. */
export function formatNextDriftHint(report: UpdateCheckReport): string | undefined {
  if (!report.workspace.hasDrift) return undefined;
  const parts: string[] = [];
  if (report.workspace.outdatedResources.length > 0) {
    parts.push(`${report.workspace.outdatedResources.length} resource(s)`);
  }
  if (report.workspace.orphanedOnDemandSkills.length > 0) {
    parts.push(`${report.workspace.orphanedOnDemandSkills.length} legacy skill(s)`);
  }
  if (report.workspace.partialHooks.length > 0) {
    parts.push(`${report.workspace.partialHooks.length} hook(s)`);
  }
  if (parts.length === 0) return undefined;
  return `workspace_drift: ${parts.join(", ")} -> aiw update apply --prune`;
}
