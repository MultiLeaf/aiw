import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RESOURCE_TYPES, type ResourceType } from "./package-contract.js";

export type RegistryProvider = "local" | "git" | "vercel-skills" | "private-registry";

export type RegistryPackage = {
  id: string;
  version: string;
  description: string;
  provider: RegistryProvider;
  source: string;
  permissions: string[];
  stack?: string;
  packPath?: string;
  remoteUrl?: string;
  checksum?: string;
  provides?: Partial<Record<ResourceType, string[]>>;
};

export type CuratedRegistryIndex = {
  schema: 1;
  registryUrl: string;
  packages: RegistryPackage[];
};

export const DEFAULT_CURATED_REGISTRY_URL =
  "https://raw.githubusercontent.com/MultiLeaf/aiw/main/registry/index.json";

export const STACK_PACK_IDS = [
  "multileaf/pack-nestjs",
  "multileaf/pack-prisma",
  "multileaf/pack-vite",
  "multileaf/pack-python",
  "multileaf/pack-go",
] as const;

const ALLOWED_PROVIDERS = new Set<RegistryProvider>([
  "local",
  "git",
  "vercel-skills",
  "private-registry",
]);

const registryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../registry");

function clonePackage(pkg: RegistryPackage): RegistryPackage {
  return {
    ...pkg,
    permissions: [...pkg.permissions],
    ...(pkg.provides
      ? {
          provides: Object.fromEntries(
            Object.entries(pkg.provides).map(([type, ids]) => [type, [...(ids ?? [])]]),
          ) as Partial<Record<ResourceType, string[]>>,
        }
      : {}),
  };
}

export function validateRemoteRegistryUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid curated registry URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") throw new Error("Curated remote registry URLs must use HTTPS.");
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("Curated remote registry URLs must not contain credentials, query, or hash.");
  return parsed;
}

export function parseCuratedRegistryIndex(raw: unknown): CuratedRegistryIndex {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Curated registry index must be a JSON object.");
  const record = raw as Record<string, unknown>;
  if (record.schema !== 1) throw new Error("Curated registry index schema must be 1.");
  if (typeof record.registryUrl !== "string" || !record.registryUrl.trim())
    throw new Error("Curated registry index requires a non-empty registryUrl.");
  validateRemoteRegistryUrl(record.registryUrl);
  if (!Array.isArray(record.packages) || record.packages.length === 0)
    throw new Error("Curated registry index requires a non-empty packages array.");

  const seenIds = new Set<string>();
  const packages: RegistryPackage[] = record.packages.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error(`Curated registry entry[${index}] must be an object.`);
    const item = entry as Record<string, unknown>;
    const id = requireString(item.id, `packages[${index}].id`);
    if (seenIds.has(id)) throw new Error(`Duplicate curated registry package id: ${id}`);
    seenIds.add(id);
    const version = requireString(item.version, `packages[${index}].version`);
    const description = requireString(item.description, `packages[${index}].description`);
    const provider = requireString(item.provider, `packages[${index}].provider`);
    if (!ALLOWED_PROVIDERS.has(provider as RegistryProvider))
      throw new Error(`Unsupported curated registry provider: ${provider}`);
    const source = requireString(item.source, `packages[${index}].source`);
    if (
      !Array.isArray(item.permissions) ||
      item.permissions.some((permission) => typeof permission !== "string")
    )
      throw new Error(`Curated registry packages[${index}].permissions must be a string array.`);

    const pkg: RegistryPackage = {
      id,
      version,
      description,
      provider: provider as RegistryProvider,
      source,
      permissions: [...item.permissions],
    };
    if (item.stack !== undefined) pkg.stack = requireString(item.stack, `packages[${index}].stack`);
    if (item.packPath !== undefined)
      pkg.packPath = requireString(item.packPath, `packages[${index}].packPath`);
    if (item.remoteUrl !== undefined) {
      const remoteUrl = requireString(item.remoteUrl, `packages[${index}].remoteUrl`);
      validateRemoteRegistryUrl(remoteUrl);
      pkg.remoteUrl = remoteUrl;
    }
    if (item.checksum !== undefined) {
      const checksum = requireString(item.checksum, `packages[${index}].checksum`);
      if (!/^[a-f0-9]{64}$/.test(checksum))
        throw new Error(`Curated registry packages[${index}].checksum must be a 64-hex SHA-256.`);
      pkg.checksum = checksum;
    }
    if (item.provides !== undefined) {
      if (!item.provides || typeof item.provides !== "object" || Array.isArray(item.provides))
        throw new Error(`Curated registry packages[${index}].provides must be an object.`);
      const provides: Partial<Record<ResourceType, string[]>> = {};
      for (const [key, value] of Object.entries(item.provides as Record<string, unknown>)) {
        if (!(RESOURCE_TYPES as readonly string[]).includes(key))
          throw new Error(`Unsupported resource type in provides: ${key}`);
        if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
          throw new Error(`Curated registry packages[${index}].provides.${key} must be strings.`);
        provides[key as ResourceType] = [...value];
      }
      pkg.provides = provides;
    }
    return pkg;
  });

  return { schema: 1, registryUrl: record.registryUrl, packages };
}

function loadBundledCuratedIndex(): CuratedRegistryIndex {
  const indexPath = resolve(registryRoot, "index.json");
  const raw: unknown = JSON.parse(readFileSync(indexPath, "utf8"));
  return parseCuratedRegistryIndex(raw);
}

export const CURATED_REGISTRY_INDEX: Readonly<CuratedRegistryIndex> = loadBundledCuratedIndex();
export const CURATED_REGISTRY: readonly RegistryPackage[] = CURATED_REGISTRY_INDEX.packages;

export function listStackPacks(
  packages: readonly RegistryPackage[] = CURATED_REGISTRY,
): RegistryPackage[] {
  return packages.filter((pkg) => Boolean(pkg.stack)).map(clonePackage);
}

export function findStackPack(
  idOrStack: string,
  packages: readonly RegistryPackage[] = CURATED_REGISTRY,
): RegistryPackage | undefined {
  const normalized = idOrStack.trim().toLowerCase();
  const match = packages.find(
    (pkg) =>
      pkg.stack && (pkg.id.toLowerCase() === normalized || pkg.stack.toLowerCase() === normalized),
  );
  return match ? clonePackage(match) : undefined;
}

export function searchRegistry(
  query = "",
  options: { stacksOnly?: boolean; packages?: readonly RegistryPackage[] } = {},
): RegistryPackage[] {
  const normalized = query.trim().toLowerCase();
  const source = options.packages ?? CURATED_REGISTRY;
  return source
    .filter((pkg) => (!options.stacksOnly || Boolean(pkg.stack)) && matchesQuery(pkg, normalized))
    .map(clonePackage);
}

export async function fetchCuratedRemoteRegistry(
  url = DEFAULT_CURATED_REGISTRY_URL,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<CuratedRegistryIndex> {
  const endpoint = validateRemoteRegistryUrl(url);
  const response = await fetchImpl(endpoint, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok)
    throw new Error(`Curated remote registry returned HTTP ${response.status} from ${endpoint}.`);
  const payload: unknown = await response.json();
  return parseCuratedRegistryIndex(payload);
}

export function serializeRegistry(packages: readonly RegistryPackage[]): string {
  return packages
    .map((pkg) => {
      const stackTag = pkg.stack ? ` (stack:${pkg.stack})` : "";
      return `${pkg.id}@${pkg.version} [${pkg.provider}]${stackTag} permissions: ${pkg.permissions.join(",") || "none"} - ${pkg.description}`;
    })
    .join("\n");
}

function matchesQuery(pkg: RegistryPackage, normalized: string): boolean {
  if (!normalized) return true;
  const providesTerms = pkg.provides ? Object.values(pkg.provides).flat() : [];
  return [pkg.id, pkg.description, pkg.provider, pkg.stack ?? "", ...providesTerms].some((field) =>
    field.toLowerCase().includes(normalized),
  );
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`Curated registry field '${field}' must be a non-empty string.`);
  return value.trim();
}
