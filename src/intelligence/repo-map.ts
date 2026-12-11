import { join, posix } from "node:path";
import { parseDocument, stringify } from "yaml";
import type { FileSystem } from "../core/types.js";
import { deriveModuleKey } from "../sdd/adaptive-scope.js";
import {
  discoverWorkspacePackages,
  findOwningPackagePath,
  parseTsConfigAliases,
  resolveTsConfigAliasCandidates,
  resolveWorkspaceImportCandidates,
  type TsConfigAliasRule,
  type WorkspacePackage,
} from "./workspaces.js";

export const REPO_MAP_PATH = "repo-map.yml";
export const DEFAULT_REPO_MAP_BUDGET_CHARS = 6000;
const MAX_SYMBOLS_PER_FILE = 16;

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec|node-test)\.[a-z0-9]+$/i;

const CODE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
]);

export type RepoMapFileEntry = {
  path: string;
  module: string;
  symbols: string[];
  imports: string[];
  /** Files re-exported via barrel statements (`export * from ...`, `export { ... } from ...`). */
  reexports?: string[];
  /** Owning workspace package path when inside a monorepo package (e.g. `packages/shared`). */
  packagePath?: string;
};

export type RepoMapModuleSummary = {
  module: string;
  files: number;
  exportsCount: number;
  dependsOn: string[];
  dependedOnBy: string[];
};

export type RepoMap = {
  schema: 1;
  fileCount: number;
  moduleCount: number;
  /** Discovered workspace package paths (empty for single-package repos). */
  packages?: string[];
  modules: RepoMapModuleSummary[];
  files: RepoMapFileEntry[];
};

export type RepoMapQueryOptions = {
  pathFilter?: string;
  focus?: string;
  query?: string;
  budgetChars?: number;
};

export type RepoMapQueryView = {
  totalFiles: number;
  totalModules: number;
  matchedModules: RepoMapModuleSummary[];
  matchedFiles: RepoMapFileEntry[];
  focusModules: string[];
  truncated: boolean;
  budgetChars: number;
};

export type RepoMapBlastRadius = {
  directModules: string[];
  dependsOnModules: string[];
  dependentModules: string[];
  dependentFiles: string[];
  directPackages?: string[];
  dependentPackages?: string[];
  crossPackage?: boolean;
  summary: string;
};

function fileExtension(path: string): string {
  const base = path.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function isMappableCodeFile(file: string, includeTests = false): boolean {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalized.startsWith(".aiw/")) return false;
  if (!includeTests && TEST_FILE_PATTERN.test(normalized)) return false;
  return CODE_EXTENSIONS.has(fileExtension(normalized));
}

function extractTsJsSymbols(content: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const add = (kind: string, name: string): void => {
    const label = `${kind} ${name}`;
    if (!seen.has(label) && symbols.length < MAX_SYMBOLS_PER_FILE) {
      seen.add(label);
      symbols.push(label);
    }
  };
  const patterns: [RegExp, string][] = [
    [/^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "fn"],
    [/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "class"],
    [/^\s*export\s+interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "iface"],
    [/^\s*export\s+type\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "type"],
    [/^\s*export\s+(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "enum"],
    [/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm, "const"],
  ];
  for (const [pattern, kind] of patterns) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) add(kind, match[1]);
    }
  }
  return symbols;
}

function extractPythonSymbols(content: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(/^(?:async\s+)?def\s+([A-Za-z][A-Za-z0-9_]*)\s*\(/gm)) {
    if (match[1] && !match[1].startsWith("_") && symbols.length < MAX_SYMBOLS_PER_FILE) {
      const label = `fn ${match[1]}`;
      if (!seen.has(label)) {
        seen.add(label);
        symbols.push(label);
      }
    }
  }
  for (const match of content.matchAll(/^class\s+([A-Za-z][A-Za-z0-9_]*)/gm)) {
    if (match[1] && !match[1].startsWith("_") && symbols.length < MAX_SYMBOLS_PER_FILE) {
      const label = `class ${match[1]}`;
      if (!seen.has(label)) {
        seen.add(label);
        symbols.push(label);
      }
    }
  }
  return symbols;
}

function extractGoSymbols(content: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(/gm)) {
    if (match[1] && symbols.length < MAX_SYMBOLS_PER_FILE) {
      const label = `fn ${match[1]}`;
      if (!seen.has(label)) {
        seen.add(label);
        symbols.push(label);
      }
    }
  }
  for (const match of content.matchAll(/^type\s+([A-Z][A-Za-z0-9_]*)\s+/gm)) {
    if (match[1] && symbols.length < MAX_SYMBOLS_PER_FILE) {
      const label = `type ${match[1]}`;
      if (!seen.has(label)) {
        seen.add(label);
        symbols.push(label);
      }
    }
  }
  return symbols;
}

function extractRustSymbols(content: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(
    /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(fn|struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  )) {
    if (match[1] && match[2] && symbols.length < MAX_SYMBOLS_PER_FILE) {
      const label = `${match[1]} ${match[2]}`;
      if (!seen.has(label)) {
        seen.add(label);
        symbols.push(label);
      }
    }
  }
  return symbols;
}

export function extractFileSymbols(filePath: string, content: string): string[] {
  const ext = fileExtension(filePath);
  if (
    ext === ".ts" ||
    ext === ".tsx" ||
    ext === ".js" ||
    ext === ".jsx" ||
    ext === ".mjs" ||
    ext === ".cjs"
  ) {
    return extractTsJsSymbols(content);
  }
  if (ext === ".py") return extractPythonSymbols(content);
  if (ext === ".go") return extractGoSymbols(content);
  if (ext === ".rs") return extractRustSymbols(content);
  return [];
}

function resolveCandidatePath(
  rawTarget: string,
  fileLookup: ReadonlySet<string>,
): string | undefined {
  const normalized = rawTarget.replaceAll("\\", "/").replace(/^\.\//, "");
  if (fileLookup.has(normalized)) return normalized;
  const stem = normalized.replace(/\.(?:[cm]?js|jsx|ts|tsx)$/i, "");
  const candidates = [
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}.mjs`,
    `${stem}.cjs`,
    `${stem}.py`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
    `${stem}/index.js`,
  ];
  for (const candidate of candidates) {
    if (fileLookup.has(candidate)) return candidate;
  }
  return undefined;
}

function resolveRelativeImport(
  fromFile: string,
  specifier: string,
  fileLookup: ReadonlySet<string>,
): string | undefined {
  const dir = posix.dirname(fromFile);
  const rawTarget = posix.normalize(posix.join(dir, specifier));
  return resolveCandidatePath(rawTarget, fileLookup);
}

function resolveSpecifier(
  fromFile: string,
  specifier: string,
  fileLookup: ReadonlySet<string>,
  aliasRules: readonly TsConfigAliasRule[],
  workspacePackages: readonly WorkspacePackage[],
): string | undefined {
  if (specifier.startsWith(".")) {
    return resolveRelativeImport(fromFile, specifier, fileLookup);
  }
  for (const aliasCandidate of resolveTsConfigAliasCandidates(fromFile, specifier, aliasRules)) {
    const match = resolveCandidatePath(aliasCandidate, fileLookup);
    if (match) return match;
  }
  for (const pkgCandidate of resolveWorkspaceImportCandidates(specifier, workspacePackages)) {
    const match = resolveCandidatePath(pkgCandidate, fileLookup);
    if (match) return match;
  }
  return undefined;
}

function extractImportsAndReexports(
  filePath: string,
  content: string,
  fileLookup: ReadonlySet<string>,
  aliasRules: readonly TsConfigAliasRule[],
  workspacePackages: readonly WorkspacePackage[],
): { imports: string[]; reexports: string[] } {
  const resolved = new Set<string>();
  const reexported = new Set<string>();
  const ext = fileExtension(filePath);
  if (
    ext === ".ts" ||
    ext === ".tsx" ||
    ext === ".js" ||
    ext === ".jsx" ||
    ext === ".mjs" ||
    ext === ".cjs"
  ) {
    // Match imports, re-exports (`export * from`, `export * as x from`, `export { ... } from`), and require()
    for (const match of content.matchAll(
      /(?:(import|export)\s+(?:[^"'`;]*?\s+from\s+)?|require\s*\(\s*)["']([^"']+)["']/g,
    )) {
      const keyword = match[1];
      const specifier = match[2];
      if (!specifier) continue;
      const target = resolveSpecifier(
        filePath,
        specifier,
        fileLookup,
        aliasRules,
        workspacePackages,
      );
      if (target && target !== filePath) {
        resolved.add(target);
        if (keyword === "export") reexported.add(target);
      }
    }
  } else if (ext === ".py") {
    for (const match of content.matchAll(/^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\s+/gm)) {
      if (!match[1]) continue;
      const dots = match[1].match(/^\.+/)?.[0].length ?? 1;
      const rest = match[1].slice(dots).replaceAll(".", "/");
      const prefix = dots === 1 ? "./" : "../".repeat(dots - 1);
      const target = resolveRelativeImport(filePath, `${prefix}${rest}`, fileLookup);
      if (target && target !== filePath) resolved.add(target);
    }
  }
  return {
    imports: [...resolved].sort(),
    reexports: [...reexported].sort(),
  };
}

/**
 * Build a deterministic, zero-Ollama structural repository map (exports + cross-module dependency graph),
 * resolving relative imports, barrel re-exports, `tsconfig.json` `paths` aliases, and monorepo workspace imports.
 */
export async function buildRepoMap(
  files: readonly string[],
  readContent: (file: string) => Promise<string | undefined> | string | undefined,
  options: { includeTests?: boolean } = {},
): Promise<RepoMap> {
  const includeTests = options.includeTests === true;
  const allNormalized = files.map((file) => file.replaceAll("\\", "/").replace(/^\.\//, "")).sort();
  const normalizedFiles = allNormalized.filter((file) => isMappableCodeFile(file, includeTests));
  const fileLookup = new Set(normalizedFiles);

  // Discover tsconfig.json path aliases & monorepo workspace packages cleanly offline
  const aliasRules: TsConfigAliasRule[] = [];
  for (const file of allNormalized) {
    if (
      posix.basename(file) === "tsconfig.json" ||
      /^tsconfig\..+\.json$/.test(posix.basename(file))
    ) {
      const content = await readContent(file);
      if (content) aliasRules.push(...parseTsConfigAliases(file, content));
    }
  }
  const workspacePackages = await discoverWorkspacePackages(allNormalized, readContent);
  const workspacePackagePaths = workspacePackages.map((pkg) => pkg.path);

  const entries: RepoMapFileEntry[] = [];
  const moduleFiles = new Map<string, number>();
  const moduleExports = new Map<string, number>();
  const moduleDeps = new Map<string, Set<string>>();
  const moduleDependents = new Map<string, Set<string>>();

  const ensureModule = (mod: string): void => {
    if (!moduleFiles.has(mod)) moduleFiles.set(mod, 0);
    if (!moduleExports.has(mod)) moduleExports.set(mod, 0);
    if (!moduleDeps.has(mod)) moduleDeps.set(mod, new Set());
    if (!moduleDependents.has(mod)) moduleDependents.set(mod, new Set());
  };

  for (const file of normalizedFiles) {
    const content = await readContent(file);
    if (content === undefined) continue;
    const pkgPath = findOwningPackagePath(file, workspacePackagePaths);
    const mod = pkgPath ?? deriveModuleKey(file);
    ensureModule(mod);
    const symbols = extractFileSymbols(file, content);
    const { imports, reexports } = extractImportsAndReexports(
      file,
      content,
      fileLookup,
      aliasRules,
      workspacePackages,
    );
    entries.push({
      path: file,
      module: mod,
      symbols,
      imports,
      ...(reexports.length > 0 ? { reexports } : {}),
      ...(pkgPath ? { packagePath: pkgPath } : {}),
    });
    moduleFiles.set(mod, (moduleFiles.get(mod) ?? 0) + 1);
    moduleExports.set(mod, (moduleExports.get(mod) ?? 0) + symbols.length);
    for (const target of imports) {
      const targetPkg = findOwningPackagePath(target, workspacePackagePaths);
      const targetMod = targetPkg ?? deriveModuleKey(target);
      if (targetMod !== mod) {
        ensureModule(targetMod);
        moduleDeps.get(mod)!.add(targetMod);
        moduleDependents.get(targetMod)!.add(mod);
      }
    }
  }

  const modules: RepoMapModuleSummary[] = [...moduleFiles.keys()].sort().map((mod) => ({
    module: mod,
    files: moduleFiles.get(mod) ?? 0,
    exportsCount: moduleExports.get(mod) ?? 0,
    dependsOn: [...(moduleDeps.get(mod) ?? [])].sort(),
    dependedOnBy: [...(moduleDependents.get(mod) ?? [])].sort(),
  }));

  return {
    schema: 1,
    fileCount: entries.length,
    moduleCount: modules.length,
    ...(workspacePackagePaths.length > 0 ? { packages: workspacePackagePaths } : {}),
    modules,
    files: entries,
  };
}

export function serializeRepoMap(map: RepoMap): string {
  return stringify(map, { lineWidth: 0 });
}

export function parseRepoMap(text: string): RepoMap {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error("Repo map contains invalid YAML.");
  const raw = doc.toJS() as Record<string, unknown> | null;
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.schema !== 1 ||
    !Array.isArray(raw.modules) ||
    !Array.isArray(raw.files)
  ) {
    throw new Error("Invalid repo map schema.");
  }
  const modules: RepoMapModuleSummary[] = raw.modules.map((item) => {
    const entry = item as Record<string, unknown>;
    return {
      module: String(entry.module ?? ""),
      files: Number(entry.files ?? 0),
      exportsCount: Number(entry.exportsCount ?? 0),
      dependsOn: Array.isArray(entry.dependsOn) ? entry.dependsOn.map(String) : [],
      dependedOnBy: Array.isArray(entry.dependedOnBy) ? entry.dependedOnBy.map(String) : [],
    };
  });
  const files: RepoMapFileEntry[] = raw.files.map((item) => {
    const entry = item as Record<string, unknown>;
    const reexports = Array.isArray(entry.reexports) ? entry.reexports.map(String) : undefined;
    const packagePath =
      typeof entry.packagePath === "string" && entry.packagePath.trim()
        ? entry.packagePath.trim()
        : undefined;
    return {
      path: String(entry.path ?? ""),
      module: String(entry.module ?? ""),
      symbols: Array.isArray(entry.symbols) ? entry.symbols.map(String) : [],
      imports: Array.isArray(entry.imports) ? entry.imports.map(String) : [],
      ...(reexports && reexports.length > 0 ? { reexports } : {}),
      ...(packagePath ? { packagePath } : {}),
    };
  });
  const packages = Array.isArray(raw.packages)
    ? raw.packages.map(String).filter(Boolean)
    : undefined;
  return {
    schema: 1,
    fileCount: files.length,
    moduleCount: modules.length,
    ...(packages && packages.length > 0 ? { packages } : {}),
    modules,
    files,
  };
}

export function loadRepoMap(fs: FileSystem, aiwPath: string): RepoMap | undefined {
  const path = join(aiwPath, REPO_MAP_PATH);
  if (!fs.exists(path)) return undefined;
  try {
    return parseRepoMap(fs.read(path));
  } catch {
    return undefined;
  }
}

/**
 * Compute structural cross-module (and cross-package) blast radius for a set of planned
 * or changed files, expanding transitively through barrel re-exports (`export * from`).
 */
export function computeBlastRadius(
  map: RepoMap,
  targetFiles: readonly string[],
): RepoMapBlastRadius {
  const normalizedTargets = new Set(
    targetFiles
      .map((file) => file.trim().replaceAll("\\", "/").replace(/^\.\//, ""))
      .filter(Boolean),
  );
  const packagePaths = map.packages ?? [];
  const fileByPath = new Map(map.files.map((entry) => [entry.path, entry]));

  // Expand targets transitively through barrel re-export files (cycle-safe)
  const effectiveTargets = new Set(normalizedTargets);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const entry of map.files) {
      if (effectiveTargets.has(entry.path)) continue;
      if (entry.reexports?.some((reexp) => effectiveTargets.has(reexp))) {
        effectiveTargets.add(entry.path);
        expanded = true;
      }
    }
  }

  const directModulesSet = new Set<string>();
  const directPackagesSet = new Set<string>();
  for (const file of normalizedTargets) {
    const entry = fileByPath.get(file);
    const pkg = entry?.packagePath ?? findOwningPackagePath(file, packagePaths);
    if (pkg) directPackagesSet.add(pkg);
    directModulesSet.add(entry?.module ?? pkg ?? deriveModuleKey(file));
  }
  const moduleByName = new Map(map.modules.map((m) => [m.module, m]));
  const dependsOn = new Set<string>();
  const dependentModules = new Set<string>();
  for (const mod of directModulesSet) {
    const info = moduleByName.get(mod);
    if (!info) continue;
    for (const dep of info.dependsOn) if (!directModulesSet.has(dep)) dependsOn.add(dep);
    for (const rev of info.dependedOnBy) if (!directModulesSet.has(rev)) dependentModules.add(rev);
  }
  const dependentFiles = map.files
    .filter(
      (entry) =>
        !normalizedTargets.has(entry.path) &&
        entry.imports.some((imp) => effectiveTargets.has(imp)),
    )
    .map((entry) => entry.path)
    .sort();

  const dependentPackagesSet = new Set<string>();
  for (const depFile of dependentFiles) {
    const entry = fileByPath.get(depFile);
    const pkg = entry?.packagePath ?? findOwningPackagePath(depFile, packagePaths);
    if (pkg && !directPackagesSet.has(pkg)) dependentPackagesSet.add(pkg);
  }
  for (const revMod of dependentModules) {
    if (packagePaths.includes(revMod) && !directPackagesSet.has(revMod)) {
      dependentPackagesSet.add(revMod);
    }
  }

  const directModules = [...directModulesSet].sort();
  const dependsOnModules = [...dependsOn].sort();
  const revModules = [...dependentModules].sort();
  const directPackages = [...directPackagesSet].sort();
  const dependentPackages = [...dependentPackagesSet].sort();
  const crossPackage =
    packagePaths.length > 0 && (directPackages.length > 1 || dependentPackages.length > 0);

  const pkgNote = crossPackage
    ? ` | cross-package: ${directPackages.join(", ")} -> ${dependentPackages.length ? dependentPackages.join(", ") : "multiple packages"}`
    : directPackages.length === 1
      ? ` | intra-package: ${directPackages[0]}`
      : "";
  const summary =
    revModules.length > 0 || dependentFiles.length > 0
      ? `Blast radius: ${directModules.join(", ")} -> depended on by ${revModules.length} module(s) [${revModules.join(", ") || "same module"}] (${dependentFiles.length} direct importer file(s))${pkgNote}`
      : `Blast radius: contained in ${directModules.join(", ") || "none"} (0 external dependent modules)${pkgNote}`;
  return {
    directModules,
    dependsOnModules,
    dependentModules: revModules,
    dependentFiles,
    ...(directPackages.length > 0 ? { directPackages } : {}),
    ...(dependentPackages.length > 0 ? { dependentPackages } : {}),
    ...(packagePaths.length > 0 ? { crossPackage } : {}),
    summary,
  };
}

function tokenizeQuery(query: string): string[] {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 2),
    ),
  ];
}

export function queryRepoMap(map: RepoMap, options: RepoMapQueryOptions = {}): RepoMapQueryView {
  const budgetChars = Math.max(400, options.budgetChars ?? DEFAULT_REPO_MAP_BUDGET_CHARS);
  const normalizedPath = options.pathFilter
    ?.replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  const normalizedFocus = options.focus
    ?.replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  const queryTokens = options.query ? tokenizeQuery(options.query) : [];

  const focusModules = new Set<string>();
  const neighborModules = new Set<string>();

  if (normalizedFocus) {
    const exactFile = map.files.find((f) => f.path === normalizedFocus);
    if (exactFile) {
      focusModules.add(exactFile.module);
    } else {
      for (const mod of map.modules) {
        if (mod.module === normalizedFocus || mod.module.startsWith(`${normalizedFocus}/`)) {
          focusModules.add(mod.module);
        }
      }
      if (focusModules.size === 0) {
        focusModules.add(deriveModuleKey(normalizedFocus));
      }
    }
    const modIndex = new Map(map.modules.map((m) => [m.module, m]));
    for (const mod of focusModules) {
      const info = modIndex.get(mod);
      if (!info) continue;
      for (const dep of info.dependsOn) neighborModules.add(dep);
      for (const rev of info.dependedOnBy) neighborModules.add(rev);
    }
  }

  let candidateFiles = map.files;
  if (normalizedPath) {
    candidateFiles = candidateFiles.filter(
      (f) =>
        f.path === normalizedPath ||
        f.path.startsWith(`${normalizedPath}/`) ||
        f.module === normalizedPath,
    );
  }
  if (focusModules.size > 0) {
    const allowed = new Set([...focusModules, ...neighborModules]);
    candidateFiles = candidateFiles.filter((f) => allowed.has(f.module));
  }

  const scoreFile = (entry: RepoMapFileEntry): number => {
    let score = 0;
    if (normalizedFocus && entry.path === normalizedFocus) score += 100;
    if (focusModules.has(entry.module)) score += 40;
    else if (neighborModules.has(entry.module)) score += 15;
    if (queryTokens.length > 0) {
      const hay = `${entry.path} ${entry.symbols.join(" ")}`.toLowerCase();
      for (const token of queryTokens) {
        if (hay.includes(token)) score += 10;
      }
    }
    return score + Math.min(entry.symbols.length, 8) * 0.1;
  };

  const rankedFiles = [...candidateFiles].sort((a, b) => {
    const diff = scoreFile(b) - scoreFile(a);
    return diff !== 0 ? diff : a.path.localeCompare(b.path);
  });

  const allowedModuleSet = new Set(rankedFiles.map((f) => f.module));
  const candidateModules = map.modules
    .filter((m) => allowedModuleSet.has(m.module) || focusModules.has(m.module))
    .sort((a, b) => {
      const aPri = focusModules.has(a.module) ? 2 : neighborModules.has(a.module) ? 1 : 0;
      const bPri = focusModules.has(b.module) ? 2 : neighborModules.has(b.module) ? 1 : 0;
      if (bPri !== aPri) return bPri - aPri;
      return b.dependedOnBy.length - a.dependedOnBy.length || a.module.localeCompare(b.module);
    });

  // Pack modules (up to 50% of budget) and files strictly within budgetChars.
  let used = 160;
  const moduleBudget = Math.max(300, Math.floor(budgetChars * 0.5));
  const matchedModules: RepoMapModuleSummary[] = [];
  let truncated = false;
  for (const mod of candidateModules) {
    const est =
      mod.module.length + mod.dependsOn.join(",").length + mod.dependedOnBy.join(",").length + 45;
    if (used + est > moduleBudget && matchedModules.length > 0) {
      truncated = true;
      break;
    }
    matchedModules.push(mod);
    used += est;
  }

  const matchedFiles: RepoMapFileEntry[] = [];
  for (const file of rankedFiles) {
    if (queryTokens.length > 0 && scoreFile(file) < 5 && matchedFiles.length >= 8) {
      break;
    }
    const lineEst = file.path.length + file.symbols.join(", ").length + 12;
    if (used + lineEst > budgetChars && matchedFiles.length > 0) {
      truncated = true;
      break;
    }
    matchedFiles.push(file);
    used += lineEst;
  }

  return {
    totalFiles: map.fileCount,
    totalModules: map.moduleCount,
    matchedModules,
    matchedFiles,
    focusModules: [...focusModules].sort(),
    truncated,
    budgetChars,
  };
}

export function formatRepoMap(view: RepoMapQueryView): string {
  const lines = [
    `Structural Repo Map (${view.matchedFiles.length}/${view.totalFiles} files, ${view.matchedModules.length}/${view.totalModules} modules, budget ${view.budgetChars} chars${view.truncated ? ", truncated" : ""})`,
  ];
  if (view.focusModules.length > 0) {
    lines.push(`Focus: ${view.focusModules.join(", ")}`);
  }
  if (view.matchedModules.length > 0) {
    lines.push("", "## Modules & Dependencies");
    for (const mod of view.matchedModules) {
      const deps = mod.dependsOn.length ? ` -> [${mod.dependsOn.join(", ")}]` : "";
      const rev = mod.dependedOnBy.length ? ` <- [${mod.dependedOnBy.join(", ")}]` : "";
      lines.push(`- ${mod.module} (${mod.files}f, ${mod.exportsCount} exports)${deps}${rev}`);
    }
  }
  if (view.matchedFiles.length > 0) {
    lines.push("", "## Key Exports");
    for (const file of view.matchedFiles) {
      const syms = file.symbols.length ? file.symbols.join(", ") : "(no exports)";
      lines.push(`- ${file.path}: ${syms}`);
    }
  }
  return lines.join("\n");
}

/**
 * Advisory zero-Ollama structural context snippet for `plan` and `diagnosis` scaffolds.
 */
export function suggestRepoMapContext(
  fs: FileSystem,
  aiwPath: string,
  query: string,
  budgetChars = 2200,
): string | undefined {
  const map = loadRepoMap(fs, aiwPath);
  if (!map || map.fileCount === 0) return undefined;
  const view = queryRepoMap(map, { query, budgetChars });
  if (view.matchedFiles.length === 0 && view.matchedModules.length === 0) return undefined;
  return `\n## Structural Repo Map (Advisory — Zero-Ollama)\n\n${formatRepoMap(view)}\n`;
}
