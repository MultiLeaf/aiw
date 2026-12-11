import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseSkillDocument,
  renderResourcePath,
  renderSkillForTarget,
} from "../adapters/adapter.js";
import { TARGETS, type FileSystem, type Target } from "../core/types.js";
import type { BootstrapResource } from "./bundled-resources.js";
import { parseLock, resolvePackage, serializeLock, type LockedPackage } from "./lockfile.js";
import {
  RESOURCE_TYPES,
  validatePackageContract,
  validateResourcePath,
  type PackageContract,
  type ResourceType,
} from "./package-contract.js";
import {
  checksumPackage,
  checksumPackageSnapshot,
  verifyPackageProvenance,
} from "./package-integrity.js";
import {
  CURATED_REGISTRY,
  DEFAULT_CURATED_REGISTRY_URL,
  fetchCuratedRemoteRegistry,
  findStackPack,
  validateRemoteRegistryUrl,
  type RegistryPackage,
} from "./registry.js";

const packageBase = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const PACKS_DIRECTORY = "packs";

export type InstalledPackInfo = {
  id: string;
  slug: string;
  version: string;
  provider: string;
  source: string;
  integrity?: string;
  resources: Record<ResourceType, string[]>;
};

export type PackSkillContractReport = {
  total: number;
  validated: number;
  issues: string[];
};

export type PackInstallResult = {
  id: string;
  slug: string;
  version: string;
  source: string;
  remote: boolean;
  integrity: string;
  filesWritten: number;
  resources: Record<ResourceType, string[]>;
  skillContracts?: PackSkillContractReport;
};

export type PackUpdateEntry = {
  id: string;
  slug: string;
  previousVersion: string;
  version: string;
  status: "updated" | "up-to-date";
  integrity: string;
};

function derivePackSlug(pkg: Pick<RegistryPackage, "id" | "stack">): string {
  const candidate = (pkg.stack ?? pkg.id.split("/").pop() ?? "")
    .trim()
    .toLowerCase()
    .replace(/^pack-/, "");
  if (!SLUG_PATTERN.test(candidate)) {
    throw new Error(`Invalid stack pack slug derived from '${pkg.id}'.`);
  }
  return candidate;
}

function summarizeResources(contract: PackageContract): Record<ResourceType, string[]> {
  return {
    skills: contract.resources.skills.map((r) => r.id),
    rules: contract.resources.rules.map((r) => r.id),
    agents: contract.resources.agents.map((r) => r.id),
    hooks: contract.resources.hooks.map((r) => r.id),
    templates: contract.resources.templates.map((r) => r.id),
  };
}

function resolveRemoteResourceUrl(manifestUrl: URL, resourcePath: string): URL {
  validateResourcePath(resourcePath, "resource path");
  const baseDirUrl = new URL("./", manifestUrl);
  const resolved = new URL(resourcePath, baseDirUrl);
  if (resolved.origin !== manifestUrl.origin) {
    throw new Error(`Remote resource URL escapes origin: ${resourcePath}`);
  }
  if (!resolved.pathname.startsWith(baseDirUrl.pathname)) {
    throw new Error(`Remote resource URL escapes pack directory: ${resourcePath}`);
  }
  return validateRemoteRegistryUrl(resolved.toString());
}

async function fetchTextOverHttps(url: URL, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(url, { headers: { Accept: "text/plain, text/markdown, */*" } });
  if (!response.ok) {
    throw new Error(`Failed to fetch remote pack asset (${response.status}): ${url}`);
  }
  return await response.text();
}

function removeDirectoryTree(fs: FileSystem, dirPath: string): void {
  if (!fs.exists(dirPath)) return;
  const type = fs.pathType?.(dirPath);
  if (type === "symlink") {
    throw new Error(`Refusing to remove symlink inside packs directory: ${dirPath}`);
  }
  if (type === "directory") {
    for (const child of fs.list?.(dirPath) ?? []) {
      removeDirectoryTree(fs, join(dirPath, child));
    }
    if (!fs.removeDirectory) throw new Error("Filesystem cannot remove pack directories.");
    fs.removeDirectory(dirPath);
    return;
  }
  if (!fs.remove) throw new Error("Filesystem cannot remove pack files.");
  fs.remove(dirPath);
}

function readLockSafe(fs: FileSystem, aiw: string): LockedPackage[] {
  const lockPath = join(aiw, "lock.yml");
  if (!fs.exists(lockPath)) return [];
  const raw = fs.read(lockPath);
  if (!raw.trim()) return [];
  return parseLock(raw);
}

function writeLockEntry(fs: FileSystem, aiw: string, entry: LockedPackage): void {
  const existing = readLockSafe(fs, aiw).filter((pkg) => pkg.id !== entry.id);
  fs.write(join(aiw, "lock.yml"), serializeLock([...existing, entry]));
}

function removeLockEntry(fs: FileSystem, aiw: string, id: string): void {
  const lockPath = join(aiw, "lock.yml");
  if (!fs.exists(lockPath)) return;
  const existing = readLockSafe(fs, aiw);
  const next = existing.filter((pkg) => pkg.id !== id);
  if (next.length !== existing.length) {
    fs.write(lockPath, serializeLock(next));
  }
}

export async function resolvePackDescriptor(
  idOrStack: string,
  options: { remoteUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<{ pack: RegistryPackage; fromRemoteIndex: boolean }> {
  if (options.remoteUrl) {
    const index = await fetchCuratedRemoteRegistry(
      options.remoteUrl,
      options.fetchImpl ?? globalThis.fetch,
    );
    const match = findStackPack(idOrStack, index.packages);
    if (!match) {
      throw new Error(
        `Stack pack '${idOrStack}' not found in remote registry ${options.remoteUrl}.`,
      );
    }
    return { pack: match, fromRemoteIndex: true };
  }
  const match = findStackPack(idOrStack, CURATED_REGISTRY);
  if (!match) {
    throw new Error(
      `Unknown stack pack '${idOrStack}'. Run \`aiw registry --stacks\` to list curated stack packs.`,
    );
  }
  return { pack: match, fromRemoteIndex: false };
}

export async function installCuratedPack(
  fs: FileSystem,
  aiw: string,
  pack: RegistryPackage,
  options: { useRemote: boolean; fetchImpl?: typeof fetch },
): Promise<PackInstallResult> {
  const slug = derivePackSlug(pack);
  const packDir = join(aiw, PACKS_DIRECTORY, slug);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let manifestText: string;
  const resourceFiles = new Map<string, string>();
  let usedRemote = options.useRemote;

  if (usedRemote) {
    if (!pack.remoteUrl) {
      throw new Error(`Stack pack '${pack.id}' does not declare a remoteUrl.`);
    }
    const manifestUrl = validateRemoteRegistryUrl(pack.remoteUrl);
    manifestText = await fetchTextOverHttps(manifestUrl, fetchImpl);
    if (pack.checksum) {
      verifyPackageProvenance(manifestText, { checksum: pack.checksum });
    }
    const contract = validatePackageContract(manifestText);
    if (contract.id !== pack.id) {
      throw new Error(
        `Remote pack manifest id mismatch: expected '${pack.id}', received '${contract.id}'.`,
      );
    }
    for (const type of RESOURCE_TYPES) {
      for (const entry of contract.resources[type]) {
        const assetUrl = resolveRemoteResourceUrl(manifestUrl, entry.path);
        resourceFiles.set(entry.path, await fetchTextOverHttps(assetUrl, fetchImpl));
      }
    }
  } else {
    if (!pack.packPath) {
      throw new Error(
        `Stack pack '${pack.id}' is not bundled locally; pass \`--remote --allow=network:external\` to download it.`,
      );
    }
    const localManifestPath = resolve(packageBase, pack.packPath);
    const relManifest = relative(packageBase, localManifestPath);
    if (
      relManifest === ".." ||
      relManifest.startsWith(`..${sep}`) ||
      !existsSync(localManifestPath)
    ) {
      throw new Error(`Bundled stack pack manifest not found: ${pack.packPath}`);
    }
    manifestText = readFileSync(localManifestPath, "utf8");
    if (pack.checksum) {
      verifyPackageProvenance(manifestText, { checksum: pack.checksum });
    }
    const localPackDir = dirname(localManifestPath);
    const contract = validatePackageContract(manifestText, (resPath) => {
      const candidate = resolve(localPackDir, resPath);
      const rel = relative(localPackDir, candidate);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && existsSync(candidate);
    });
    for (const type of RESOURCE_TYPES) {
      for (const entry of contract.resources[type]) {
        const sourcePath = resolve(localPackDir, entry.path);
        resourceFiles.set(entry.path, readFileSync(sourcePath, "utf8"));
      }
    }
    usedRemote = false;
  }

  // Replace pack cache directory cleanly and write validated files.
  if (fs.exists(packDir)) removeDirectoryTree(fs, packDir);
  fs.mkdir(packDir);
  fs.write(join(packDir, "package.yaml"), manifestText);
  for (const [relPath, content] of resourceFiles) {
    const dest = join(packDir, relPath);
    fs.mkdir(dirname(dest));
    fs.write(dest, content);
  }

  const installedContract = validatePackageContract(manifestText, (resPath) =>
    fs.exists(join(packDir, resPath)),
  );
  const integrity = checksumPackageSnapshot(
    Buffer.from(manifestText, "utf8"),
    installedContract,
    packDir,
    fs,
    "package.yaml",
  );

  const lockEntry = resolvePackage(
    {
      ...installedContract,
      source: usedRemote && pack.remoteUrl ? pack.remoteUrl : installedContract.source,
    },
    integrity,
  );
  writeLockEntry(fs, aiw, lockEntry);

  const skillContracts = validatePackSkillContracts(fs, packDir, installedContract);

  return {
    id: installedContract.id,
    slug,
    version: installedContract.version,
    source: lockEntry.source,
    remote: usedRemote,
    integrity,
    filesWritten: resourceFiles.size + 1,
    resources: summarizeResources(installedContract),
    skillContracts,
  };
}

export function listInstalledPacks(fs: FileSystem, aiw: string): InstalledPackInfo[] {
  const packsRoot = join(aiw, PACKS_DIRECTORY);
  if (!fs.exists(packsRoot) || !fs.list) return [];
  const lockById = new Map(readLockSafe(fs, aiw).map((entry) => [entry.id, entry]));
  const slugs = fs
    .list(packsRoot)
    .filter(
      (entry) => SLUG_PATTERN.test(entry) && fs.exists(join(packsRoot, entry, "package.yaml")),
    )
    .sort();

  const installed: InstalledPackInfo[] = [];
  for (const slug of slugs) {
    const dir = join(packsRoot, slug);
    const manifest = fs.read(join(dir, "package.yaml"));
    const contract = validatePackageContract(manifest, (relPath) => fs.exists(join(dir, relPath)));
    const locked = lockById.get(contract.id);
    installed.push({
      id: contract.id,
      slug,
      version: contract.version,
      provider: contract.provider,
      source: locked?.source ?? contract.source,
      ...(locked?.integrity ? { integrity: locked.integrity } : {}),
      resources: summarizeResources(contract),
    });
  }
  return installed;
}

export function removeInstalledPack(
  fs: FileSystem,
  aiw: string,
  idOrStack: string,
): InstalledPackInfo {
  const normalized = idOrStack.trim().toLowerCase();
  const installed = listInstalledPacks(fs, aiw);
  const match = installed.find(
    (pack) => pack.id.toLowerCase() === normalized || pack.slug.toLowerCase() === normalized,
  );
  if (!match) {
    throw new Error(`Stack pack '${idOrStack}' is not installed in .aiw/packs/.`);
  }
  removeDirectoryTree(fs, join(aiw, PACKS_DIRECTORY, match.slug));
  removeLockEntry(fs, aiw, match.id);
  return match;
}

export async function updateInstalledPacks(
  fs: FileSystem,
  aiw: string,
  options: { targetPack?: string; remoteUrl?: string; fetchImpl?: typeof fetch },
): Promise<PackUpdateEntry[]> {
  const installed = listInstalledPacks(fs, aiw);
  const targets = options.targetPack
    ? installed.filter(
        (pack) =>
          pack.id.toLowerCase() === options.targetPack!.trim().toLowerCase() ||
          pack.slug.toLowerCase() === options.targetPack!.trim().toLowerCase(),
      )
    : installed;
  if (options.targetPack && targets.length === 0) {
    throw new Error(`Stack pack '${options.targetPack}' is not installed.`);
  }
  if (targets.length === 0) return [];

  const results: PackUpdateEntry[] = [];
  for (const current of targets) {
    const resolved = await resolvePackDescriptor(current.id, {
      ...(options.remoteUrl ? { remoteUrl: options.remoteUrl } : {}),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const next = await installCuratedPack(fs, aiw, resolved.pack, {
      useRemote: Boolean(options.remoteUrl),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const unchanged = current.version === next.version && current.integrity === next.integrity;
    results.push({
      id: next.id,
      slug: next.slug,
      previousVersion: current.version,
      version: next.version,
      status: unchanged ? "up-to-date" : "updated",
      integrity: next.integrity,
    });
  }
  return results;
}

/** Loads all validated stack packs cached in `.aiw/packs/` rendered for `target`. */
export function loadInstalledProjectPacks(
  fs: FileSystem,
  aiw: string,
  target: Target,
): BootstrapResource[] {
  const packsRoot = join(aiw, PACKS_DIRECTORY);
  if (!fs.exists(packsRoot) || !fs.list) return [];
  const slugs = fs
    .list(packsRoot)
    .filter(
      (entry) => SLUG_PATTERN.test(entry) && fs.exists(join(packsRoot, entry, "package.yaml")),
    )
    .sort();

  const resources: BootstrapResource[] = [];
  for (const slug of slugs) {
    const dir = join(packsRoot, slug);
    const manifest = fs.read(join(dir, "package.yaml"));
    const contract = validatePackageContract(manifest, (relPath) => fs.exists(join(dir, relPath)));
    if (contract.targets && !contract.targets.includes(target)) continue;
    for (const type of RESOURCE_TYPES) {
      for (const entry of contract.resources[type]) {
        const source = resolve(dir, entry.path);
        const rel = relative(dir, source);
        if (rel === ".." || rel.startsWith(`..${sep}`)) {
          throw new Error(`Installed pack resource path escapes pack directory: ${entry.path}`);
        }
        resources.push({
          type,
          id: entry.id,
          path: renderResourcePath(target, type, entry.path ? entry.id : entry.id),
          content: fs.read(source),
        });
      }
    }
  }
  return resources;
}

/**
 * V170-004: validate v1.6 skill frontmatter, index ceiling, and 7-target adapter
 * compilation contracts for every skill shipped inside a stack pack.
 */
export function validatePackSkillContracts(
  fs: FileSystem,
  packDir: string,
  contract: PackageContract,
): PackSkillContractReport {
  const issues: string[] = [];
  let validated = 0;
  for (const skill of contract.resources.skills) {
    const source = resolve(packDir, skill.path);
    const rel = relative(packDir, source);
    if (rel === ".." || rel.startsWith(`..${sep}`) || !fs.exists(source)) {
      issues.push(`${skill.id}: missing or unsafe skill path ${skill.path}`);
      continue;
    }
    const raw = fs.read(source);
    const parsed = parseSkillDocument(raw, skill.id);
    const skillIssues: string[] = [];
    const name = (parsed.metadata.name ?? skill.id).trim();
    const description = (parsed.metadata.description ?? "").trim();
    const indexTokens = Math.ceil(`- ${name}: ${description}`.length / 4);
    if (!parsed.body.trim()) {
      skillIssues.push("body is empty");
    }
    if (indexTokens > 90) {
      skillIssues.push(`index metadata (~${indexTokens} tok) exceeds 90-token ceiling`);
    }
    const maxTokens = parsed.metadata.limits?.maxTokens ?? 4000;
    const bodyTokens = Math.ceil(parsed.body.length / 4);
    if (bodyTokens > maxTokens) {
      skillIssues.push(`body (~${bodyTokens} tok) exceeds limits.maxTokens (${maxTokens})`);
    }
    for (const target of TARGETS) {
      const compiled = renderSkillForTarget(target, skill.id, raw);
      if (target !== "universal" && /^(?:exposure|scope|limits|allowedMcp):/m.test(compiled)) {
        skillIssues.push(`target '${target}' leaked unsupported frontmatter`);
        break;
      }
    }
    if (skillIssues.length > 0) {
      issues.push(`${skill.id}: ${skillIssues.join("; ")}`);
    } else {
      validated += 1;
    }
  }
  return { total: contract.resources.skills.length, validated, issues };
}

/** Discover raw skill entries shipped inside installed `.aiw/packs/<slug>/` directories. */
export function loadInstalledPackSkills(
  fs: FileSystem,
  aiw: string,
): Array<{ id: string; path: string; content: string }> {
  const packsRoot = join(aiw, PACKS_DIRECTORY);
  if (!fs.exists(packsRoot) || !fs.list) return [];
  const slugs = fs
    .list(packsRoot)
    .filter(
      (entry) => SLUG_PATTERN.test(entry) && fs.exists(join(packsRoot, entry, "package.yaml")),
    )
    .sort();
  const entries: Array<{ id: string; path: string; content: string }> = [];
  for (const slug of slugs) {
    const dir = join(packsRoot, slug);
    try {
      const manifest = fs.read(join(dir, "package.yaml"));
      const contract = validatePackageContract(manifest, (relPath) =>
        fs.exists(join(dir, relPath)),
      );
      for (const skill of contract.resources.skills) {
        const source = resolve(dir, skill.path);
        const rel = relative(dir, source).split(sep).join("/");
        if (rel === ".." || rel.startsWith("../") || !fs.exists(source)) continue;
        entries.push({
          id: skill.id,
          path: `.aiw/${PACKS_DIRECTORY}/${slug}/${rel}`,
          content: fs.read(source),
        });
      }
    } catch {
      // Ignore invalid pack directories during catalog discovery.
    }
  }
  return entries;
}

/** Load optional `eval/skill-tests.yml` contents shipped by installed stack packs. */
export function loadInstalledPackSkillTestSuites(fs: FileSystem, aiw: string): string[] {
  const packsRoot = join(aiw, PACKS_DIRECTORY);
  if (!fs.exists(packsRoot) || !fs.list) return [];
  const slugs = fs
    .list(packsRoot)
    .filter((entry) => SLUG_PATTERN.test(entry))
    .sort();
  const contents: string[] = [];
  for (const slug of slugs) {
    const suitePath = join(packsRoot, slug, "eval", "skill-tests.yml");
    if (fs.exists(suitePath) && (!fs.pathType || fs.pathType(suitePath) === "file")) {
      contents.push(fs.read(suitePath));
    }
  }
  return contents;
}

export { checksumPackage, DEFAULT_CURATED_REGISTRY_URL };
