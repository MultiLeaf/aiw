import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { renderResourcePath } from "../adapters/adapter.js";
import { RESOURCE_TYPES, validatePackageContract, type ResourceType } from "./package-contract.js";
import { findStackPack, listStackPacks } from "./registry.js";
import type { Target } from "../core/types.js";

const packageBase = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const resourceRoot = resolve(packageBase, "resources");

export type BootstrapResource = { type: ResourceType; id: string; path: string; content: string };

function loadPackageFromDir(packRoot: string, target: Target, label: string): BootstrapResource[] {
  const manifestPath = join(packRoot, "package.yaml");
  const manifest = readFileSync(manifestPath, "utf8");
  const contract = validatePackageContract(manifest, (path) => {
    const candidate = resolve(packRoot, path);
    const rel = relative(packRoot, candidate);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && existsSync(candidate);
  });
  if (contract.targets && !contract.targets.includes(target))
    throw new Error(`The ${label} resources do not support target: ${target}`);

  return RESOURCE_TYPES.flatMap((type) =>
    contract.resources[type].map(({ id, path }) => {
      const source = resolve(packRoot, path);
      const rel = relative(packRoot, source);
      if (rel === ".." || rel.startsWith(`..${sep}`))
        throw new Error(`Bundled resource path escapes the package: ${path}`);
      return {
        type,
        id,
        path: renderResourcePath(target, type, id),
        content: readFileSync(source, "utf8"),
      };
    }),
  );
}

/** Loads the core stack-agnostic bundled workflow resources from `resources/package.yaml`. */
export function loadBundledResources(target: Target): BootstrapResource[] {
  return loadPackageFromDir(resourceRoot, target, "bundled workflow");
}

/** Loads a single optional stack pack (e.g. `nestjs`, `prisma`, `vite`, `python`, `go` or `multileaf/pack-*`). */
export function loadStackPackResources(packIdOrStack: string, target: Target): BootstrapResource[] {
  const pack = findStackPack(packIdOrStack);
  if (!pack || !pack.packPath)
    throw new Error(`Unknown stack pack in curated registry: ${packIdOrStack}`);
  const manifestPath = resolve(packageBase, pack.packPath);
  const rel = relative(packageBase, manifestPath);
  if (rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error(`Stack pack path escapes package root: ${pack.packPath}`);
  return loadPackageFromDir(dirname(manifestPath), target, `stack pack ${pack.id}`);
}

/** Loads all curated optional stack packs for target rendering and capability sync resolution. */
export function loadAllStackPackResources(target: Target): BootstrapResource[] {
  return listStackPacks().flatMap((pack) => loadStackPackResources(pack.id, target));
}
