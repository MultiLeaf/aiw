import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  parseSemanticIndex,
  type EmbeddingProvider,
  type SemanticIndex,
} from "../models/semantic.js";
import type { FileSystem } from "../core/types.js";

export interface SemanticIndexCacheStats {
  indexHits: number;
  indexMisses: number;
  queryVectorHits: number;
  queryVectorMisses: number;
}

export interface SemanticIndexCache {
  getIndex(indexPath: string, readRaw: () => string): SemanticIndex;
  setIndex(indexPath: string, index: SemanticIndex): void;
  invalidateIndex(indexPath: string): void;
  wrapEmbeddingProvider(model: string, provider: EmbeddingProvider): EmbeddingProvider;
  stats(): SemanticIndexCacheStats;
}

interface CachedIndexEntry {
  mtimeMs: number;
  size: number;
  index: SemanticIndex;
}

function statFileSignature(path: string): { mtimeMs: number; size: number } | undefined {
  try {
    const stat = statSync(path);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

/**
 * In-memory cache for long-lived MCP server sessions:
 * - Caches parsed `SemanticIndex` instances invalidated by file `mtimeMs` + `size`.
 * - Caches single-query embedding vectors in a bounded LRU map keyed by model + query.
 */
export function createSemanticIndexCache(
  options: { maxQueryVectors?: number } = {},
): SemanticIndexCache {
  const maxQueryVectors = Math.max(1, options.maxQueryVectors ?? 64);
  const indexEntries = new Map<string, CachedIndexEntry>();
  const queryVectors = new Map<string, number[]>();
  const counters: SemanticIndexCacheStats = {
    indexHits: 0,
    indexMisses: 0,
    queryVectorHits: 0,
    queryVectorMisses: 0,
  };

  return {
    getIndex(indexPath, readRaw): SemanticIndex {
      const signature = statFileSignature(indexPath);
      const cached = indexEntries.get(indexPath);
      if (
        cached &&
        signature &&
        cached.mtimeMs === signature.mtimeMs &&
        cached.size === signature.size
      ) {
        counters.indexHits += 1;
        return cached.index;
      }
      counters.indexMisses += 1;
      const parsed = parseSemanticIndex(readRaw());
      if (signature) {
        indexEntries.set(indexPath, {
          mtimeMs: signature.mtimeMs,
          size: signature.size,
          index: parsed,
        });
      } else {
        indexEntries.delete(indexPath);
      }
      return parsed;
    },

    setIndex(indexPath, index): void {
      const signature = statFileSignature(indexPath);
      if (signature) {
        indexEntries.set(indexPath, {
          mtimeMs: signature.mtimeMs,
          size: signature.size,
          index,
        });
      } else {
        indexEntries.delete(indexPath);
      }
    },

    invalidateIndex(indexPath): void {
      indexEntries.delete(indexPath);
    },

    wrapEmbeddingProvider(model, provider): EmbeddingProvider {
      return {
        available: (): Promise<boolean> => provider.available(),
        embed: async (texts): Promise<number[][]> => {
          if (texts.length !== 1) return provider.embed(texts);
          const key = `${model}\0${texts[0]}`;
          const hit = queryVectors.get(key);
          if (hit) {
            // Refresh LRU order.
            queryVectors.delete(key);
            queryVectors.set(key, hit);
            counters.queryVectorHits += 1;
            return [hit];
          }
          counters.queryVectorMisses += 1;
          const result = await provider.embed(texts);
          if (result.length === 1 && Array.isArray(result[0])) {
            queryVectors.set(key, result[0]);
            if (queryVectors.size > maxQueryVectors) {
              const oldestKey = queryVectors.keys().next().value;
              if (oldestKey !== undefined) queryVectors.delete(oldestKey);
            }
          }
          return result;
        },
      };
    },

    stats(): SemanticIndexCacheStats {
      return { ...counters };
    },
  };
}

export const MAX_SLICE_LINES = 400;
export const DEFAULT_SLICE_LINES = 120;

export interface ProjectFileSlice {
  file: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
  formattedText: string;
}

function isWithinRoot(rootPath: string, candidatePath: string): boolean {
  const rel = relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Safely read a bounded 1-based inclusive line slice of a project-relative file.
 * Enforces strict project-root confinement (rejects traversal, absolute paths, and symlink escapes).
 */
export function readProjectSlice(
  fs: FileSystem,
  root: string,
  file: string,
  requestedStartLine?: number,
  requestedEndLine?: number,
): { ok: true; slice: ProjectFileSlice } | { ok: false; error: string } {
  const trimmed = file.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { ok: false, error: "Parameter `file` must be a valid project-relative path." };
  }
  if (isAbsolute(trimmed)) {
    return { ok: false, error: "Parameter `file` must be project-relative, not an absolute path." };
  }

  const resolvedRoot = resolve(root);
  const candidate = resolve(resolvedRoot, trimmed);
  if (!isWithinRoot(resolvedRoot, candidate)) {
    return { ok: false, error: `Path escapes project root: ${trimmed}` };
  }

  if (!fs.exists(candidate)) {
    return { ok: false, error: `File not found: ${trimmed}` };
  }
  if (fs.pathType?.(candidate) === "directory") {
    return { ok: false, error: `Path is a directory, not a file: ${trimmed}` };
  }

  // Guard against symlinks pointing outside the project root.
  try {
    const realRoot = realpathSync(resolvedRoot);
    const realTarget = realpathSync(candidate);
    if (!isWithinRoot(realRoot, realTarget)) {
      return { ok: false, error: `Symlink escapes project root: ${trimmed}` };
    }
  } catch {
    // Virtual in-memory FileSystems do not exist on disk; lexical confinement already passed.
  }

  const startLine = requestedStartLine ?? 1;
  if (!Number.isInteger(startLine) || startLine < 1) {
    return { ok: false, error: "Parameter `startLine` must be a positive integer." };
  }
  const defaultEnd = startLine + DEFAULT_SLICE_LINES - 1;
  const rawEnd = requestedEndLine ?? defaultEnd;
  if (!Number.isInteger(rawEnd) || rawEnd < startLine) {
    return {
      ok: false,
      error: "Parameter `endLine` must be an integer greater than or equal to `startLine`.",
    };
  }

  const rawText = fs.read(candidate);
  const allLines = rawText.split(/\r?\n/);
  const totalLines = allLines.length;
  const maxAllowedEnd = startLine + MAX_SLICE_LINES - 1;
  const cappedEnd = Math.min(rawEnd, maxAllowedEnd, totalLines);
  const truncated = rawEnd > maxAllowedEnd || cappedEnd < totalLines;

  if (startLine > totalLines) {
    const normalizedFile = relative(resolvedRoot, candidate).split(sep).join("/");
    return {
      ok: true,
      slice: {
        file: normalizedFile,
        startLine,
        endLine: totalLines,
        totalLines,
        truncated: false,
        content: "",
        formattedText: `# ${normalizedFile} (startLine ${startLine} exceeds totalLines ${totalLines})`,
      },
    };
  }

  const selected = allLines.slice(startLine - 1, cappedEnd);
  const normalizedFile = relative(resolvedRoot, candidate).split(sep).join("/");
  const numbered = selected.map((line, index) => `${startLine + index}: ${line}`).join("\n");
  const header = `# ${normalizedFile}:${startLine}-${cappedEnd} (of ${totalLines} lines${rawEnd > maxAllowedEnd ? `, capped at ${MAX_SLICE_LINES} lines` : ""})`;

  return {
    ok: true,
    slice: {
      file: normalizedFile,
      startLine,
      endLine: cappedEnd,
      totalLines,
      truncated,
      content: selected.join("\n"),
      formattedText: `${header}\n${numbered}`,
    },
  };
}
