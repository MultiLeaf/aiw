import { join } from "node:path";
import { debugLog } from "../core/debug.js";
import type { FileSystem } from "../core/types.js";
import {
  createOllamaEmbeddingProvider,
  isExcludedIndexFile,
  loadSemanticConfig,
  SEMANTIC_INDEX_PATH,
  type DecisionReranker,
  type EmbeddingProvider,
  type RerankedMatch,
  type RerankOutcome,
  type SemanticConfig,
  type SemanticIndex,
  type SemanticMatch,
} from "./semantic-config.js";
import {
  cosineSimilarity,
  hashFileContent,
  normalizeVectorFloat32,
  parseSemanticIndex,
} from "./semantic-index.js";

export * from "./semantic-config.js";
export * from "./semantic-index.js";

export async function querySemanticIndex(
  index: SemanticIndex,
  query: string,
  provider: EmbeddingProvider,
  config: SemanticConfig,
): Promise<SemanticMatch[]> {
  if (index.model !== config.model)
    throw new Error(
      `Semantic index was built with ${index.model} but the active semantic model is ${config.model}`,
    );
  if (index.chunks.length === 0) return [];
  const [rawVector] = await provider.embed([query]);
  const useFastDot = index.schema === 2;
  const queryVec = useFastDot ? normalizeVectorFloat32(rawVector) : rawVector;
  return index.chunks
    .map((chunk) => {
      let score = 0;
      if (useFastDot) {
        for (let i = 0; i < queryVec.length && i < chunk.vector.length; i += 1) {
          score += queryVec[i] * chunk.vector[i];
        }
      } else {
        score = cosineSimilarity(queryVec, chunk.vector);
      }
      return {
        file: chunk.file,
        ...(chunk.startLine !== undefined ? { startLine: chunk.startLine } : {}),
        ...(chunk.endLine !== undefined ? { endLine: chunk.endLine } : {}),
        score,
        excerpt: chunk.text.split("\n").slice(0, 3).join("\n").slice(0, 200),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, config.topK);
}

export async function rerankSemanticMatches(
  matches: SemanticMatch[],
  query: string,
  reranker: DecisionReranker,
): Promise<RerankOutcome> {
  if (matches.length === 0) return { matches: [], changedPositions: 0 };
  const candidates = matches.map((match, index) => ({
    id: `match_${index}`,
    text: `${match.file}\n${match.excerpt}`,
  }));
  const scores = await reranker(query, candidates);
  const reranked: RerankedMatch[] = matches.map((match, index) => {
    const rerankScore = scores[`match_${index}`];
    return Number.isFinite(rerankScore)
      ? { ...match, rerankScore: rerankScore as number }
      : { ...match };
  });
  reranked.sort((a, b) => (b.rerankScore ?? b.score) - (a.rerankScore ?? a.score));
  let changedPositions = 0;
  for (let index = 0; index < reranked.length; index += 1)
    if (reranked[index].file !== matches[index].file) changedPositions += 1;
  return { matches: reranked, changedPositions };
}

/** OPP-008: path-semantics-only query for covering tests (no symbol parsing). */
export function buildCoveringTestQuery(path: string): string {
  const generic = new Set(["src", "lib", "app", "index", "main", "test", "tests", "spec"]);
  const terms = path
    .split(/[/.-]/)
    .filter((segment) => segment && !generic.has(segment.toLowerCase()));
  return `tests exercising ${terms.join(" ") || path}`;
}

const TEST_FILE_PATTERN = /(\.test\.|\.spec\.|(^|\/)tests?\/)/;

export type CoveringEvidence = { covering: string[]; degraded: boolean };

/**
 * OPP-008 REQ-001: retrieval-aided covering-test detection. `undefined` keeps
 * the deterministic sibling heuristic byte-identical (no config/index).
 * Provider failures degrade to empty coverage (REQ-004: fail safe).
 */
export async function semanticCoveringEvidence(
  fs: FileSystem,
  aiwPath: string,
  paths: string[],
  provider?: EmbeddingProvider,
): Promise<CoveringEvidence | undefined> {
  const config = loadSemanticConfig(fs, aiwPath);
  if (!config?.enabled) return undefined;
  const indexPath = join(aiwPath, SEMANTIC_INDEX_PATH);
  if (!fs.exists(indexPath)) return undefined;
  try {
    const index = parseSemanticIndex(fs.read(indexPath));
    const embed = provider ?? createOllamaEmbeddingProvider(config);
    if (!(await embed.available())) return { covering: [], degraded: true };
    const covering: string[] = [];
    for (const path of paths) {
      const matches = await querySemanticIndex(index, buildCoveringTestQuery(path), embed, config);
      if (matches.some((match) => TEST_FILE_PATTERN.test(match.file))) covering.push(path);
    }
    return { covering, degraded: false };
  } catch (error) {
    debugLog("models", "semantic covering evidence degraded", error);
    return { covering: [], degraded: true };
  }
}

/**
 * FLOW-001: advisory semantic context lookup for SDD artifact scaffolds.
 * Never throws; returns undefined when semantic retrieval is disabled, missing,
 * offline, or yields no matches.
 */
export async function suggestSemanticContext(
  fs: FileSystem,
  aiwPath: string,
  query: string,
  provider?: EmbeddingProvider,
  maxItems = 5,
): Promise<string | undefined> {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const config = loadSemanticConfig(fs, aiwPath);
  if (!config?.enabled) return undefined;
  const indexPath = join(aiwPath, SEMANTIC_INDEX_PATH);
  if (!fs.exists(indexPath)) return undefined;
  try {
    const index = parseSemanticIndex(fs.read(indexPath));
    if (index.model !== config.model || index.chunks.length === 0) return undefined;
    const embed = provider ?? createOllamaEmbeddingProvider(config);
    if (!(await embed.available())) return undefined;
    const matches = await querySemanticIndex(index, trimmed, embed, {
      ...config,
      topK: Math.min(config.topK, maxItems),
    });
    if (matches.length === 0) return undefined;
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const match of matches) {
      if (seen.has(match.file)) continue;
      seen.add(match.file);
      const snippet = match.excerpt.replace(/\s+/g, " ").trim().slice(0, 120);
      lines.push(`- \`${match.file}\` (score ${match.score.toFixed(3)}): ${snippet}`);
      if (lines.length >= maxItems) break;
    }
    if (lines.length === 0) return undefined;
    return `\n## Relevant Context (Semantic Retrieval — Advisory)\n\n${lines.join("\n")}\n`;
  } catch (error) {
    debugLog("models", `semantic context suggestion degraded for query "${trimmed}"`, error);
    return undefined;
  }
}

/** OPP-008 REQ-003: diff first, retrieved chunks fill the remaining budget, labeled as aids. */
export function renderJudgeContext(
  diff: string,
  chunks: { file: string; excerpt: string }[],
  budget: number,
): string {
  const lines: string[] = [diff];
  let used = diff.length;
  for (const chunk of chunks) {
    const block = `\n- ${chunk.file} (context aid (retrieval — not a confirmed fact)): ${chunk.excerpt}`;
    if (used + block.length > budget) break;
    lines.push(block);
    used += block.length;
  }
  return lines.join("");
}

export type SemanticQueryMode = "hybrid" | "vector" | "lexical";

export interface SemanticQueryArgs {
  text: string;
  rerank: boolean;
  refresh: boolean;
  mode: SemanticQueryMode;
  json: boolean;
  topK?: number;
  pathFilter?: string;
  excludeTests?: boolean;
}

/**
 * Parse arguments after `aiw semantic query`:
 * supports positional query terms (`aiw semantic query auth session`),
 * named `--text=<query>`, `--mode=hybrid|vector|lexical`, `--top-k=<N>`,
 * `--path=<prefix-or-glob>`, `--exclude-tests`, `--rerank`, `--refresh`, and `--json`.
 */
export function parseSemanticQueryArgs(rawArgs: string[]): SemanticQueryArgs | undefined {
  let textFromFlag: string | undefined;
  let rerank = false;
  let refresh = false;
  let json = false;
  let excludeTests = false;
  let mode: SemanticQueryMode = "hybrid";
  let modeSeen = false;
  let topK: number | undefined;
  let pathFilter: string | undefined;
  const positional: string[] = [];
  for (const arg of rawArgs) {
    if (arg === "--rerank") {
      rerank = true;
      continue;
    }
    if (arg === "--refresh") {
      refresh = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--exclude-tests") {
      excludeTests = true;
      continue;
    }
    if (arg.startsWith("--path=")) {
      if (pathFilter !== undefined) return undefined;
      const value = arg.slice("--path=".length).trim();
      if (!value) return undefined;
      pathFilter = value;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      if (modeSeen) return undefined;
      const value = arg.slice("--mode=".length);
      if (value !== "hybrid" && value !== "vector" && value !== "lexical") return undefined;
      mode = value;
      modeSeen = true;
      continue;
    }
    if (arg.startsWith("--top-k=")) {
      if (topK !== undefined) return undefined;
      const raw = arg.slice("--top-k=".length);
      if (!/^\d+$/.test(raw)) return undefined;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
      topK = parsed;
      continue;
    }
    if (arg.startsWith("--text=")) {
      if (textFromFlag !== undefined) return undefined;
      textFromFlag = arg.slice("--text=".length);
      continue;
    }
    if (arg.startsWith("--")) return undefined;
    positional.push(arg);
  }
  if (textFromFlag !== undefined && positional.length > 0) return undefined;
  const text = (textFromFlag ?? positional.join(" ")).trim();
  if (!text) return undefined;
  return {
    text,
    rerank,
    refresh,
    mode,
    json,
    ...(topK !== undefined ? { topK } : {}),
    ...(pathFilter !== undefined ? { pathFilter } : {}),
    ...(excludeTests ? { excludeTests } : {}),
  };
}

export interface SemanticIndexFreshness {
  incremental: boolean;
  addedFiles: number;
  changedFiles: number;
  removedFiles: number;
  totalStale: number;
}

/**
 * Compare current repository files against the stored sha256 `fileHashes` in a
 * semantic index without making any embedding/network requests.
 */
export async function inspectSemanticIndexFreshness(
  index: SemanticIndex,
  files: string[],
  readContent: (file: string) => Promise<string | undefined>,
  config: SemanticConfig,
): Promise<SemanticIndexFreshness> {
  if (!index.fileHashes) {
    return {
      incremental: false,
      addedFiles: 0,
      changedFiles: 0,
      removedFiles: 0,
      totalStale: 0,
    };
  }
  let addedFiles = 0;
  let changedFiles = 0;
  const currentFiles = new Set<string>();
  for (const file of files) {
    if (config.excludeLockfiles && isExcludedIndexFile(file)) continue;
    const content = await readContent(file);
    if (content === undefined) continue;
    currentFiles.add(file);
    const previous = index.fileHashes[file];
    if (previous === undefined) {
      addedFiles += 1;
    } else if (hashFileContent(content) !== previous) {
      changedFiles += 1;
    }
  }
  let removedFiles = 0;
  for (const indexedFile of Object.keys(index.fileHashes)) {
    if (!currentFiles.has(indexedFile)) removedFiles += 1;
  }
  return {
    incremental: true,
    addedFiles,
    changedFiles,
    removedFiles,
    totalStale: addedFiles + changedFiles + removedFiles,
  };
}
