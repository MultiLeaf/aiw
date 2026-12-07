import { join } from "node:path";
import { parseDocument } from "yaml";
import { debugLog } from "../core/debug.js";
import { loadSettings } from "../core/settings.js";
import type { FileSystem } from "../core/types.js";

export type SemanticConfig = {
  enabled: boolean;
  model: string;
  baseUrl: string;
  chunkChars: number;
  topK: number;
  excludeLockfiles: boolean;
  includeDocs?: boolean;
  apiKeyEnv?: string;
  timeoutMs?: number;
};

export const DEFAULT_SEMANTIC_AVAILABILITY_TIMEOUT_MS = 5_000;
export const DEFAULT_SEMANTIC_EMBED_TIMEOUT_MS = 30_000;

export type SemanticIndexChunk = {
  file: string;
  text: string;
  vector: number[];
  startLine?: number;
  endLine?: number;
};
export type SemanticIndex = {
  schema: 1 | 2;
  model: string;
  chunkChars?: number;
  fileHashes?: Record<string, string>;
  chunks: SemanticIndexChunk[];
};
export type SemanticIndexBuildStats = {
  totalChunks: number;
  reusedChunks: number;
  embeddedChunks: number;
  embeddedChars: number;
  reusedFiles: number;
  embeddedFiles: number;
  excludedFiles?: number;
};
export type BuildSemanticIndexOptions = {
  existingIndex?: SemanticIndex;
  onStats?: (stats: SemanticIndexBuildStats) => void;
};
export type SemanticMatch = {
  file: string;
  score: number;
  excerpt: string;
  startLine?: number;
  endLine?: number;
};
export type RerankedMatch = SemanticMatch & { rerankScore?: number };
export type RerankOutcome = { matches: RerankedMatch[]; changedPositions: number };

export type DecisionReranker = (
  query: string,
  candidates: { id: string; text: string }[],
) => Promise<Record<string, number | undefined>>;

export type EmbeddingUsageResult = {
  vectors: number[][];
  promptTokens: number;
  label: "measured" | "estimated";
};

export type EmbeddingProvider = {
  available(): Promise<boolean>;
  embed(texts: string[]): Promise<number[][]>;
  embedWithUsage?(texts: string[]): Promise<EmbeddingUsageResult>;
};

export const SEMANTIC_CONFIG_PATH = "semantic.yml";
export const SEMANTIC_INDEX_PATH = "semantic/index.json";

export const DEFAULT_SEMANTIC_CONFIG: SemanticConfig = {
  enabled: false,
  model: "embeddinggemma-2:latest",
  baseUrl: "http://localhost:11434",
  chunkChars: 1200,
  topK: 8,
  excludeLockfiles: true,
  includeDocs: false,
};

export const SEMANTIC_LOCKFILE_NAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "composer.lock",
  "deno.lock",
  "flake.lock",
  "gemfile.lock",
  "go.sum",
  "npm-shrinkwrap.json",
  "package-lock.json",
  "pipfile.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "yarn.lock",
]);

/** Top-level non-code documentation, prompt resource, and registry directories excluded by default. */
export const SEMANTIC_DOC_DIRECTORIES = new Set([
  "docs",
  "doc",
  "documentation",
  "resources",
  "registry",
  ".context",
]);

/** Prose/documentation file extensions excluded by default unless `includeDocs` is enabled. */
export const SEMANTIC_DOC_EXTENSIONS = new Set([".md", ".mdx", ".rst", ".txt"]);

/** Extensionless documentation/legal filenames excluded by default unless `includeDocs` is enabled. */
export const SEMANTIC_DOC_FILENAMES = new Set([
  "authors",
  "changelog",
  "contributors",
  "copying",
  "history",
  "license",
  "notice",
]);

export function isExcludedIndexFile(file: string): boolean {
  return SEMANTIC_LOCKFILE_NAMES.has(file.split("/").pop()?.toLowerCase() ?? "");
}

export function isNonCodeDocFile(file: string): boolean {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  const topDir = segments.length > 1 ? segments[0].toLowerCase() : "";
  if (topDir && SEMANTIC_DOC_DIRECTORIES.has(topDir)) return true;
  const basename = (segments[segments.length - 1] ?? "").toLowerCase();
  if (SEMANTIC_DOC_FILENAMES.has(basename)) return true;
  const dot = basename.lastIndexOf(".");
  if (dot > 0 && SEMANTIC_DOC_EXTENSIONS.has(basename.slice(dot))) return true;
  return false;
}

/** Returns true when a `--path` filter explicitly targets a doc directory or doc file pattern. */
export function isDocPathFilter(pattern: string): boolean {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized) return false;
  const firstSegment = normalized.split("/")[0]?.toLowerCase() ?? "";
  if (SEMANTIC_DOC_DIRECTORIES.has(firstSegment)) return true;
  return isNonCodeDocFile(normalized);
}

export function shouldExcludeSemanticFile(
  file: string,
  config: Pick<SemanticConfig, "excludeLockfiles" | "includeDocs">,
): boolean {
  if (config.excludeLockfiles && isExcludedIndexFile(file)) return true;
  if (!config.includeDocs && isNonCodeDocFile(file)) return true;
  return false;
}

export function parseSemanticMapping(raw: unknown): SemanticConfig {
  if (!raw || typeof raw !== "object") throw new Error("semantic must be a YAML mapping");
  const raw2 = raw as Record<string, unknown>;
  const enabled = raw2.enabled;
  const model = raw2.model;
  const baseUrl = raw2.baseUrl;
  const chunkChars = raw2.chunkChars;
  const topK = raw2.topK;
  const rawExclude = raw2.excludeLockfiles;
  const rawIncludeDocs = raw2.includeDocs;
  const apiKeyEnv = raw2.apiKeyEnv;
  const timeoutMs = raw2.timeoutMs;
  if (typeof enabled !== "boolean") throw new Error("semantic.enabled must be a boolean");
  if (rawExclude !== undefined && typeof rawExclude !== "boolean")
    throw new Error("semantic.excludeLockfiles must be a boolean");
  if (rawIncludeDocs !== undefined && typeof rawIncludeDocs !== "boolean")
    throw new Error("semantic.includeDocs must be a boolean");
  const excludeLockfiles = rawExclude === undefined ? true : rawExclude;
  const includeDocs = rawIncludeDocs === undefined ? false : rawIncludeDocs;
  if (!enabled)
    return { ...DEFAULT_SEMANTIC_CONFIG, enabled: false, excludeLockfiles, includeDocs };
  if (
    apiKeyEnv !== undefined &&
    (typeof apiKeyEnv !== "string" || !/^[A-Z_][A-Z0-9_]*$/.test(apiKeyEnv))
  )
    throw new Error("semantic.apiKeyEnv must be an uppercase environment variable name");
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1)
  )
    throw new Error("semantic.timeoutMs must be a positive integer");
  if (typeof model !== "string" || model.trim() === "")
    throw new Error("semantic.model must be a non-empty string when semantic mapping is enabled");
  if (typeof baseUrl !== "string" || !/^https?:\/\//i.test(baseUrl))
    throw new Error("semantic.baseUrl must be an http(s) URL when semantic mapping is enabled");
  const parsedChunk = chunkChars === undefined ? DEFAULT_SEMANTIC_CONFIG.chunkChars : chunkChars;
  const parsedTopK = topK === undefined ? DEFAULT_SEMANTIC_CONFIG.topK : topK;

  if (typeof parsedChunk !== "number" || !Number.isInteger(parsedChunk) || parsedChunk < 200)
    throw new Error("semantic.chunkChars must be an integer of at least 200");
  if (typeof parsedTopK !== "number" || !Number.isInteger(parsedTopK) || parsedTopK < 1)
    throw new Error("semantic.topK must be a positive integer");
  return {
    enabled: true,
    model,
    baseUrl,
    chunkChars: parsedChunk,
    topK: parsedTopK,
    excludeLockfiles,
    includeDocs,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function serializeSemanticConfig(config: SemanticConfig): string {
  return `semantic:\n  enabled: ${config.enabled}\n  model: ${config.model}\n  baseUrl: ${config.baseUrl}\n  chunkChars: ${config.chunkChars}\n  topK: ${config.topK}\n  excludeLockfiles: ${config.excludeLockfiles}${config.includeDocs ? "\n  includeDocs: true" : ""}${config.apiKeyEnv ? `\n  apiKeyEnv: ${config.apiKeyEnv}` : ""}${config.timeoutMs !== undefined ? `\n  timeoutMs: ${config.timeoutMs}` : ""}\n`;
}

export function loadSemanticConfig(fs: FileSystem, aiwPath: string): SemanticConfig | undefined {
  const settings = loadSettings(fs, aiwPath);
  if (settings !== undefined && "semantic" in settings)
    return parseSemanticMapping(settings.semantic);
  const configPath = `${aiwPath}/${SEMANTIC_CONFIG_PATH}`;
  if (!fs.exists(configPath)) return undefined;
  return parseSemanticConfig(fs.read(configPath));
}

/** FRIC-001: semantic retrieval is usable when mapping is enabled and an index exists. */
export function semanticRetrievalAvailable(fs: FileSystem, aiwPath: string): boolean {
  const config = loadSemanticConfig(fs, aiwPath);
  return config?.enabled === true && fs.exists(join(aiwPath, SEMANTIC_INDEX_PATH));
}

function parseSemanticDocument(text: string): SemanticConfig {
  const document = parseDocument(text);
  const node = document.get("semantic");
  if (document.errors.length > 0 || !node || typeof node !== "object")
    throw new Error("Semantic configuration must be a YAML object with a `semantic` mapping");
  return parseSemanticMapping((node as { toJSON(): unknown }).toJSON());
}

export function parseSemanticConfig(text: string): SemanticConfig {
  return parseSemanticDocument(text);
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const EMBED_BATCH_SIZE = 64;

function hasOllamaModel(
  models: { name?: unknown; model?: unknown }[] | undefined,
  configured: string,
): boolean {
  const names = new Set(
    (models ?? []).flatMap((entry) =>
      [entry?.name, entry?.model].filter((value): value is string => typeof value === "string"),
    ),
  );
  if (names.has(configured)) return true;
  if (!configured.includes(":") && names.has(`${configured}:latest`)) return true;
  return false;
}

export function createOllamaEmbeddingProvider(
  config: SemanticConfig,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  env: Readonly<Record<string, string | undefined>> = process.env,
): EmbeddingProvider {
  const externalToken = config.apiKeyEnv ? env[config.apiKeyEnv] : undefined;
  const isExternal = config.apiKeyEnv !== undefined;
  const authHeaders = (extra: Record<string, string> = {}): Record<string, string> =>
    externalToken ? { ...extra, authorization: `Bearer ${externalToken}` } : extra;
  const embedTimeoutMs = config.timeoutMs ?? DEFAULT_SEMANTIC_EMBED_TIMEOUT_MS;
  const availabilityTimeoutMs = Math.min(embedTimeoutMs, DEFAULT_SEMANTIC_AVAILABILITY_TIMEOUT_MS);
  if (isExternal) {
    const embedExternalWithUsage = async (texts: string[]): Promise<EmbeddingUsageResult> => {
      const vectors: number[][] = [];
      let measuredTokens = 0;
      let allMeasured = texts.length > 0;
      for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
        const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE);
        const response = await fetchImpl(`${config.baseUrl}/v1/embeddings`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          signal: AbortSignal.timeout(embedTimeoutMs),
          body: JSON.stringify({ model: config.model, input: batch }),
        });
        if (!response.ok) throw new Error(`Embedding request failed for model ${config.model}`);
        const body = (await response.json()) as {
          data?: { embedding?: unknown }[];
          usage?: { prompt_tokens?: unknown; total_tokens?: unknown };
        };
        const rows = body.data ?? [];
        if (
          rows.length !== batch.length ||
          rows.some(
            (row) =>
              !Array.isArray(row.embedding) || row.embedding.some((v) => typeof v !== "number"),
          )
        )
          throw new Error(`Embedding model ${config.model} returned invalid vectors`);
        const batchTokens =
          typeof body.usage?.prompt_tokens === "number" && Number.isFinite(body.usage.prompt_tokens)
            ? body.usage.prompt_tokens
            : typeof body.usage?.total_tokens === "number" &&
                Number.isFinite(body.usage.total_tokens)
              ? body.usage.total_tokens
              : undefined;
        if (batchTokens !== undefined) {
          measuredTokens += Math.max(0, Math.round(batchTokens));
        } else {
          allMeasured = false;
        }
        vectors.push(...rows.map((row) => row.embedding as number[]));
      }
      const estimatedTokens = texts.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);
      return {
        vectors,
        promptTokens: allMeasured ? measuredTokens : estimatedTokens,
        label: allMeasured ? "measured" : "estimated",
      };
    };
    return {
      async available(): Promise<boolean> {
        try {
          const response = await fetchImpl(`${config.baseUrl}/v1/models`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(availabilityTimeoutMs),
          });
          return response.ok;
        } catch (error) {
          debugLog("models", `external embedding availability failed for ${config.model}`, error);
          return false;
        }
      },
      async embed(texts: string[]): Promise<number[][]> {
        return (await embedExternalWithUsage(texts)).vectors;
      },
      embedWithUsage: embedExternalWithUsage,
    };
  }
  const embedOllamaWithUsage = async (texts: string[]): Promise<EmbeddingUsageResult> => {
    const vectors: number[][] = [];
    let measuredTokens = 0;
    let allMeasured = texts.length > 0;
    for (let offset = 0; offset < texts.length; offset += EMBED_BATCH_SIZE) {
      const batch = texts.slice(offset, offset + EMBED_BATCH_SIZE);
      const response = await fetchImpl(`${config.baseUrl}/api/embed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(embedTimeoutMs),
        body: JSON.stringify({ model: config.model, input: batch }),
      });
      if (!response.ok) throw new Error(`Embedding request failed for model ${config.model}`);
      const body = (await response.json()) as {
        embeddings?: unknown;
        prompt_eval_count?: unknown;
      };
      if (
        !Array.isArray(body.embeddings) ||
        body.embeddings.length !== batch.length ||
        body.embeddings.some(
          (vector) => !Array.isArray(vector) || vector.some((v) => typeof v !== "number"),
        )
      )
        throw new Error(`Embedding model ${config.model} returned invalid vectors`);
      if (typeof body.prompt_eval_count === "number" && Number.isFinite(body.prompt_eval_count)) {
        measuredTokens += Math.max(0, Math.round(body.prompt_eval_count));
      } else {
        allMeasured = false;
      }
      vectors.push(...(body.embeddings as number[][]));
    }
    const estimatedTokens = texts.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);
    return {
      vectors,
      promptTokens: allMeasured ? measuredTokens : estimatedTokens,
      label: allMeasured ? "measured" : "estimated",
    };
  };
  return {
    async available(): Promise<boolean> {
      try {
        const response = await fetchImpl(`${config.baseUrl}/api/tags`, {
          signal: AbortSignal.timeout(availabilityTimeoutMs),
        });
        if (!response.ok) return false;
        const body = (await response.json()) as { models?: { name?: string; model?: string }[] };
        return hasOllamaModel(body.models, config.model);
      } catch (error) {
        debugLog("models", `ollama embedding availability failed for ${config.model}`, error);
        return false;
      }
    },
    async embed(texts: string[]): Promise<number[][]> {
      return (await embedOllamaWithUsage(texts)).vectors;
    },
    embedWithUsage: embedOllamaWithUsage,
  };
}
