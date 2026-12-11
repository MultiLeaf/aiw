import { dirname, join, posix } from "node:path";
import { parseDocument } from "yaml";
import type { ProjectModule, ProjectProfile } from "./profile.js";

export type WorkspaceEcosystem = "node" | "python" | "go" | "rust";

export type WorkspacePackage = {
  /** Workspace-relative directory path (posix, e.g. "packages/shared"). */
  path: string;
  /** Package name from package.json / pyproject.toml / go.mod / Cargo.toml, or directory path. */
  name: string;
  ecosystem: WorkspaceEcosystem;
  /** Relative entry file if resolvable (e.g. "packages/shared/src/index.ts"). */
  entryFile?: string;
};

export type TsConfigAliasRule = {
  /** Directory containing the tsconfig.json ("" for repo root). */
  configDir: string;
  /** Resolved base directory for target paths (posix, relative to repo root). */
  baseDir: string;
  /** Alias pattern prefix before wildcard (e.g. "@/" for "@/*"). */
  prefix: string;
  /** Alias pattern suffix after wildcard (usually ""). */
  suffix: string;
  /** True when the pattern contains a `*` wildcard. */
  wildcard: boolean;
  /** Replacement target templates (e.g. ["src/*"]). */
  targets: string[];
};

export type ScopedVerificationCommand = {
  command: string;
  cwd: string;
  label: string;
  packagePath?: string;
};

/** Parse `packages:` patterns from `pnpm-workspace.yaml` without requiring external tooling. */
export function parsePnpmWorkspacePatterns(content: string): string[] {
  try {
    const doc = parseDocument(content);
    const raw = doc.toJS() as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.packages)) return [];
    return raw.packages
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
  } catch {
    return [];
  }
}

/**
 * Strip single-line (`//`) and block (`/* ... *\/`) comments plus trailing commas
 * from JSONC (`tsconfig.json`) safely without corrupting strings.
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

/** Parse `compilerOptions.baseUrl` and `compilerOptions.paths` from a `tsconfig.json`. */
export function parseTsConfigAliases(tsconfigPath: string, content: string): TsConfigAliasRule[] {
  try {
    const cleaned = stripJsonCommentsAndTrailingCommas(content);
    const parsed = JSON.parse(cleaned) as {
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };
    const paths = parsed?.compilerOptions?.paths;
    if (!paths || typeof paths !== "object") return [];
    const normalizedPath = tsconfigPath.replaceAll("\\", "/").replace(/^\.\//, "");
    const rawDir = posix.dirname(normalizedPath);
    const configDir = rawDir === "." ? "" : rawDir;
    const baseUrl =
      typeof parsed.compilerOptions?.baseUrl === "string"
        ? parsed.compilerOptions.baseUrl.replaceAll("\\", "/").replace(/^\.\//, "")
        : "";
    const joinedBase = baseUrl ? posix.normalize(posix.join(configDir || ".", baseUrl)) : configDir;
    const baseDir = joinedBase === "." ? "" : joinedBase;

    const rules: TsConfigAliasRule[] = [];
    for (const [pattern, rawTargets] of Object.entries(paths)) {
      if (!Array.isArray(rawTargets) || rawTargets.length === 0) continue;
      const targets = rawTargets.filter((t): t is string => typeof t === "string" && t.length > 0);
      if (targets.length === 0) continue;
      const starIndex = pattern.indexOf("*");
      if (starIndex >= 0) {
        rules.push({
          configDir,
          baseDir,
          prefix: pattern.slice(0, starIndex),
          suffix: pattern.slice(starIndex + 1),
          wildcard: true,
          targets,
        });
      } else {
        rules.push({
          configDir,
          baseDir,
          prefix: pattern,
          suffix: "",
          wildcard: false,
          targets,
        });
      }
    }
    return rules;
  } catch {
    return [];
  }
}

/**
 * Resolve a non-relative import specifier against `tsconfig.json` `paths` rules
 * scoped to the importing file's nearest `tsconfig.json`.
 */
export function resolveTsConfigAliasCandidates(
  fromFile: string,
  specifier: string,
  rules: readonly TsConfigAliasRule[],
): string[] {
  if (!specifier || specifier.startsWith(".")) return [];
  const normalizedFrom = fromFile.replaceAll("\\", "/");
  // Prefer deeper (package-local) tsconfig rules over root tsconfig rules
  const applicable = rules
    .filter(
      (rule) =>
        rule.configDir === "" ||
        normalizedFrom === rule.configDir ||
        normalizedFrom.startsWith(`${rule.configDir}/`),
    )
    .sort((a, b) => b.configDir.length - a.configDir.length);

  const candidates: string[] = [];
  for (const rule of applicable) {
    if (rule.wildcard) {
      if (!specifier.startsWith(rule.prefix) || (rule.suffix && !specifier.endsWith(rule.suffix))) {
        continue;
      }
      const matched = specifier.slice(
        rule.prefix.length,
        rule.suffix ? specifier.length - rule.suffix.length : undefined,
      );
      for (const targetTemplate of rule.targets) {
        const replaced = targetTemplate.replace("*", matched);
        const normalized = posix.normalize(posix.join(rule.baseDir || ".", replaced));
        candidates.push(normalized);
      }
    } else if (specifier === rule.prefix) {
      for (const targetTemplate of rule.targets) {
        const normalized = posix.normalize(posix.join(rule.baseDir || ".", targetTemplate));
        candidates.push(normalized);
      }
    }
  }
  return candidates;
}

/**
 * Extract workspace package descriptors from discovered manifests (`package.json`,
 * `pyproject.toml`, `go.mod`, `Cargo.toml`) for import resolution and package scoping.
 */
export async function discoverWorkspacePackages(
  files: readonly string[],
  readContent: (file: string) => Promise<string | undefined> | string | undefined,
): Promise<WorkspacePackage[]> {
  const normalizedFiles = files.map((file) => file.replaceAll("\\", "/").replace(/^\.\//, ""));
  const fileSet = new Set(normalizedFiles);
  const packages: WorkspacePackage[] = [];
  const seenDirs = new Set<string>();

  const findEntry = (dir: string, explicitMain?: string): string | undefined => {
    const attempts: string[] = [];
    if (explicitMain) {
      const cleaned = explicitMain.replace(/^\.\//, "");
      const joined = posix.normalize(posix.join(dir, cleaned));
      attempts.push(
        joined,
        joined.replace(/\.js$/, ".ts"),
        joined.replace(/^([^/]+(?:\/[^/]+)*)\/dist\//, "$1/src/").replace(/\.js$/, ".ts"),
      );
    }
    attempts.push(
      `${dir}/src/index.ts`,
      `${dir}/src/index.tsx`,
      `${dir}/src/index.js`,
      `${dir}/index.ts`,
      `${dir}/index.js`,
      `${dir}/src/lib.rs`,
      `${dir}/src/main.rs`,
    );
    for (const candidate of attempts) {
      if (fileSet.has(candidate)) return candidate;
    }
    return undefined;
  };

  for (const file of normalizedFiles) {
    const dir = posix.dirname(file);
    if (dir === "." || seenDirs.has(dir)) continue;

    if (posix.basename(file) === "package.json") {
      seenDirs.add(dir);
      const raw = await readContent(file);
      let name = dir;
      let explicitMain: string | undefined;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as {
            name?: string;
            main?: string;
            module?: string;
            types?: string;
            exports?: unknown;
          };
          if (typeof parsed.name === "string" && parsed.name.trim()) {
            name = parsed.name.trim();
          }
          if (typeof parsed.module === "string") explicitMain = parsed.module;
          else if (typeof parsed.main === "string") explicitMain = parsed.main;
        } catch {
          // Malformed package.json falls back to directory path.
        }
      }
      packages.push({
        path: dir,
        name,
        ecosystem: "node",
        entryFile: findEntry(dir, explicitMain),
      });
    } else if (posix.basename(file) === "pyproject.toml") {
      seenDirs.add(dir);
      const raw = (await readContent(file)) ?? "";
      const name = raw.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1]?.trim() || dir;
      packages.push({ path: dir, name, ecosystem: "python", entryFile: findEntry(dir) });
    } else if (posix.basename(file) === "go.mod") {
      seenDirs.add(dir);
      const raw = (await readContent(file)) ?? "";
      const name = raw.match(/^\s*module\s+(\S+)/m)?.[1]?.trim() || dir;
      packages.push({ path: dir, name, ecosystem: "go", entryFile: findEntry(dir) });
    } else if (posix.basename(file) === "Cargo.toml") {
      seenDirs.add(dir);
      const raw = (await readContent(file)) ?? "";
      const name = raw.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1]?.trim() || dir;
      packages.push({ path: dir, name, ecosystem: "rust", entryFile: findEntry(dir) });
    }
  }

  return packages.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Resolve a workspace package import specifier (e.g. `@acme/shared` or `@acme/shared/utils`)
 * to candidate file paths within the monorepo.
 */
export function resolveWorkspaceImportCandidates(
  specifier: string,
  packages: readonly WorkspacePackage[],
): string[] {
  if (!specifier || specifier.startsWith(".")) return [];
  const candidates: string[] = [];
  for (const pkg of packages) {
    if (specifier === pkg.name) {
      if (pkg.entryFile) candidates.push(pkg.entryFile);
      candidates.push(`${pkg.path}/src/index`, `${pkg.path}/index`);
      continue;
    }
    if (specifier.startsWith(`${pkg.name}/`)) {
      const subpath = specifier.slice(pkg.name.length + 1);
      candidates.push(`${pkg.path}/src/${subpath}`, `${pkg.path}/${subpath}`);
    }
  }
  return candidates;
}

/** Find the owning workspace package path for a repo-relative file path (longest prefix match). */
export function findOwningPackagePath(
  filePath: string,
  packagePaths: readonly string[],
): string | undefined {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  let best: string | undefined;
  for (const pkgPath of packagePaths) {
    const clean = pkgPath.replaceAll("\\", "/").replace(/\/$/, "");
    if (!clean || clean === ".") continue;
    if (normalized === clean || normalized.startsWith(`${clean}/`)) {
      if (!best || clean.length > best.length) best = clean;
    }
  }
  return best;
}

/**
 * Build package-scoped verification commands for monorepos based on changed files.
 * Returns `undefined` when root-level verification should run instead (non-monorepo,
 * `--all-packages`, root files modified, or no package-specific commands available).
 */
export function resolveScopedVerificationCommands(
  root: string,
  profile: ProjectProfile,
  changedFiles: readonly string[],
  options: { allPackages?: boolean } = {},
): ScopedVerificationCommand[] | undefined {
  if (options.allPackages) return undefined;
  const modules = (profile.modules ?? []).filter((mod) => mod.path && mod.path !== ".");
  if (modules.length === 0 || changedFiles.length === 0) return undefined;

  const modulePaths = modules.map((mod) => mod.path);
  const affectedModules = new Map<string, ProjectModule>();
  let touchedRootFile = false;

  const AIW_MANAGED =
    /^(?:\.aiw|\.agents|\.claude|\.cursor|\.gemini)\/|^\.context\/adrs\/INDEX\.md$/;

  for (const rawFile of changedFiles) {
    const file = rawFile.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!file || AIW_MANAGED.test(file)) continue;
    const owner = findOwningPackagePath(file, modulePaths);
    if (!owner) {
      touchedRootFile = true;
      continue;
    }
    const mod = modules.find((m) => m.path === owner);
    if (mod) affectedModules.set(mod.path, mod);
  }

  // If root config/source files changed or no nested modules matched, run full repo verification.
  if (touchedRootFile || affectedModules.size === 0) return undefined;

  const scoped: ScopedVerificationCommand[] = [];
  for (const mod of [...affectedModules.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    const cwd = join(root, mod.path);
    const labelBase = mod.name ?? mod.path;
    if (mod.testing?.command) {
      scoped.push({
        command: mod.testing.command,
        cwd,
        label: `verify-${labelBase.replace(/[^a-zA-Z0-9_-]/g, "-")}-test`,
        packagePath: mod.path,
      });
    }
    if (mod.quality.linter?.command) {
      scoped.push({
        command: mod.quality.linter.command,
        cwd,
        label: `verify-${labelBase.replace(/[^a-zA-Z0-9_-]/g, "-")}-lint`,
        packagePath: mod.path,
      });
    }
  }
  return scoped.length > 0 ? scoped : undefined;
}

/** Detect polyglot sub-app directories (`pyproject.toml`, `go.mod`, `Cargo.toml`) beyond `package.json`. */
export function findPolyglotSubAppManifests(files: readonly string[]): Array<{
  manifestPath: string;
  dir: string;
  ecosystem: Exclude<WorkspaceEcosystem, "node">;
}> {
  const results: Array<{
    manifestPath: string;
    dir: string;
    ecosystem: Exclude<WorkspaceEcosystem, "node">;
  }> = [];
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    const dir = dirname(normalized);
    if (dir === ".") continue;
    const base = posix.basename(normalized);
    if (base === "pyproject.toml") {
      results.push({ manifestPath: normalized, dir, ecosystem: "python" });
    } else if (base === "go.mod") {
      results.push({ manifestPath: normalized, dir, ecosystem: "go" });
    } else if (base === "Cargo.toml") {
      results.push({ manifestPath: normalized, dir, ecosystem: "rust" });
    }
  }
  return results;
}
