import { join } from "node:path";
import { debugLog } from "../core/debug.js";
import { scanProject } from "../intelligence/scanner.js";
import {
  formatEmbeddingBenchmarkReport,
  runEmbeddingBenchmark,
} from "../models/model-benchmark.js";
import {
  buildCoveringTestQuery,
  createOllamaEmbeddingProvider,
  inspectSemanticIndexFreshness,
  loadSemanticConfig,
  parseSemanticIndex,
  parseSemanticQueryArgs,
  querySemanticIndex,
  renderJudgeContext,
  SEMANTIC_INDEX_PATH,
} from "../models/semantic.js";
import type { CommandResult } from "../core/types.js";
import {
  buildAndSaveSemanticIndex,
  executeSemanticQuery,
  readIndexableFile,
} from "./semantic-query.js";
import { parseNamedOptions } from "./shared.js";
import type { CommandContext } from "./types.js";

export { executeSemanticQuery, type SemanticQueryExecutionResult } from "./semantic-query.js";

export async function handleSemantic(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const usage =
    "Usage: aiw semantic index [--full] [--include-docs] | aiw semantic query <query> [--text=<query>] [--mode=hybrid|vector|lexical] [--top-k=N] [--path=prefix|glob] [--exclude-tests] [--rerank] [--refresh] [--json] | aiw semantic bench [--live] [--top-k=N] [--json] | aiw semantic judge-context --paths=a.ts,b.ts [--budget=N] | aiw semantic status";
  const action = args[1];
  const semanticConfig = loadSemanticConfig(fs, aiw);
  if (action === "bench") {
    const rest = args.slice(2);
    const live = rest.includes("--live");
    const json = rest.includes("--json");
    const named = parseNamedOptions(
      rest.filter((arg) => arg !== "--live" && arg !== "--json"),
      ["top-k"],
    );
    if (!named) return { exitCode: 1, error: usage };
    const topK = named["top-k"] !== undefined ? Number(named["top-k"]) : 3;
    if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
      return { exitCode: 1, error: "--top-k must be an integer between 1 and 20." };
    }
    let liveProvider = services.embeddingProvider;
    if (live && !liveProvider) {
      if (!semanticConfig?.enabled) {
        return {
          exitCode: 1,
          error:
            "Semantic mapping is disabled. Enable semantic in .aiw/settings.yml to run `--live` benchmark, or omit `--live` for offline baseline.",
        };
      }
      liveProvider = createOllamaEmbeddingProvider(semanticConfig);
      if (!(await liveProvider.available())) {
        return {
          exitCode: 1,
          error: `Semantic model ${semanticConfig.model} is not available at ${semanticConfig.baseUrl}.`,
        };
      }
    }
    const report = await runEmbeddingBenchmark({
      provider: liveProvider,
      config: semanticConfig ?? undefined,
      topK,
      live: live || Boolean(services.embeddingProvider),
    });
    return {
      exitCode: 0,
      output: json ? JSON.stringify(report, null, 2) : formatEmbeddingBenchmarkReport(report),
    };
  }
  if (action === "index") {
    if (!semanticConfig?.enabled)
      return {
        exitCode: 1,
        error:
          "Semantic mapping is disabled. Set semantic.enabled=true in .aiw/settings.yml to build an index.",
      };
    const indexArgs = args.slice(2);
    const allowedIndexFlags = new Set(["--full", "--include-docs"]);
    if (indexArgs.some((arg) => !allowedIndexFlags.has(arg))) {
      return { exitCode: 1, error: usage };
    }
    const full = indexArgs.includes("--full");
    const includeDocs = indexArgs.includes("--include-docs");
    const effectiveConfig = includeDocs ? { ...semanticConfig, includeDocs: true } : semanticConfig;
    const provider = services.embeddingProvider ?? createOllamaEmbeddingProvider(effectiveConfig);
    if (!(await provider.available()))
      return {
        exitCode: 1,
        error: `Semantic model ${effectiveConfig.model} is not available at ${effectiveConfig.baseUrl}.`,
      };
    const { index, stats } = await buildAndSaveSemanticIndex(ctx, effectiveConfig, provider, full);
    const reused = stats?.reusedChunks ?? 0;
    const embedded = stats?.embeddedChunks ?? index.chunks.length;
    const scope = effectiveConfig.includeDocs ? "code+docs" : "code-only";
    return {
      exitCode: 0,
      output: `Semantic index updated (${effectiveConfig.model}, ${scope}): ${index.chunks.length} total chunks (${reused} reused, ${embedded} embedded).`,
    };
  }
  if (action === "status") {
    const config = semanticConfig;
    if (!config)
      return {
        exitCode: 0,
        output: `Semantic mapping is not configured. Add a semantic section to .aiw/settings.yml to enable it.`,
      };
    const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
    let built = "index: not built (run aiw scan or aiw semantic index)";
    if (fs.exists(indexPath)) {
      const index = parseSemanticIndex(fs.read(indexPath));
      const lines = [
        `indexed chunks: ${index.chunks.length} (schema v${index.schema}${index.schema === 2 ? ", Float32 base64" : ", legacy JSON"})`,
      ];
      try {
        const scanFiles = await (services.scanner?.scan(root) ?? scanProject(root));
        const freshness = await inspectSemanticIndexFreshness(
          index,
          scanFiles.files,
          async (file) => readIndexableFile(fs, root, file),
          config,
        );
        if (!freshness.incremental) {
          lines.push(
            "index freshness: legacy (no file hashes; run `aiw semantic index` to upgrade)",
          );
        } else if (freshness.totalStale === 0) {
          lines.push("index freshness: up to date");
        } else {
          lines.push(
            `index freshness: ${freshness.totalStale} stale file(s) (${freshness.addedFiles} added, ${freshness.changedFiles} changed, ${freshness.removedFiles} removed) — run \`aiw semantic index\` or \`aiw semantic query --refresh\``,
          );
        }
      } catch (error) {
        debugLog("models", "semantic freshness inspection skipped during status", error);
      }
      built = lines.join("\n");
    }
    const scope = config.includeDocs ? "code+docs" : "code-only (default)";
    return {
      exitCode: 0,
      output: `Semantic mapping ${config.enabled ? "enabled" : "disabled"}: model ${config.model} at ${config.baseUrl} (scope: ${scope})\n${built}`,
    };
  }
  if (action === "judge-context") {
    const parsed = parseNamedOptions(args.slice(2), ["paths", "budget"]);
    if (!parsed?.paths)
      return {
        exitCode: 1,
        error: "Usage: aiw semantic judge-context --paths=a.ts,b.ts [--budget=N]",
      };
    if (!semanticConfig?.enabled)
      return {
        exitCode: 1,
        error:
          "Semantic mapping is disabled. Set semantic.enabled=true in .aiw/settings.yml to use judge context.",
      };
    const config = semanticConfig;
    const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
    if (!fs.exists(indexPath))
      return {
        exitCode: 1,
        error:
          "Semantic index is missing. Run aiw scan to build it before requesting judge context.",
      };
    const provider = services.embeddingProvider ?? createOllamaEmbeddingProvider(config);
    if (!(await provider.available()))
      return {
        exitCode: 1,
        error: `Semantic model ${config.model} is not available at ${config.baseUrl}. Judges fall back to the raw diff (fail-safe).`,
      };
    const paths = parsed.paths
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const budget = Number(parsed.budget ?? 4000);
    if (!Number.isFinite(budget) || budget <= 0)
      return { exitCode: 1, error: "--budget must be a positive number." };
    const chunks: { file: string; excerpt: string }[] = [];
    const parsedIndex = parseSemanticIndex(fs.read(indexPath));
    for (const path of paths) {
      const matches = await querySemanticIndex(
        parsedIndex,
        buildCoveringTestQuery(path),
        provider,
        config,
      );
      for (const match of matches) chunks.push({ file: match.file, excerpt: match.excerpt });
    }
    return {
      exitCode: 0,
      output:
        renderJudgeContext("## Changed paths\n" + paths.join("\n"), chunks, budget) +
        "\n(context aids only — retrieval results are never confirmed facts)",
    };
  }
  if (action === "query") {
    const parsed = parseSemanticQueryArgs(args.slice(2));
    if (!parsed) return { exitCode: 1, error: usage };
    const result = await executeSemanticQuery(ctx, parsed);
    if (result.error) return { exitCode: 1, error: result.error };
    if (parsed.json) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            query: result.query,
            mode: result.mode,
            degraded: result.degraded,
            advisories: result.advisories,
            matches: result.matches,
          },
          null,
          2,
        ),
      };
    }
    const body =
      result.matches.length === 0
        ? "No semantic matches."
        : result.matches
            .map((match) => {
              const details = [
                `score ${match.score.toFixed(3)}`,
                ...(result.mode === "hybrid" && match.vectorScore !== undefined
                  ? [`vec ${match.vectorScore.toFixed(3)}`]
                  : []),
                ...(result.mode === "hybrid" && match.lexicalScore !== undefined
                  ? [`bm25 ${match.lexicalScore.toFixed(2)}`]
                  : []),
                ...(match.rerankScore !== undefined
                  ? [`rerank ${match.rerankScore.toFixed(3)}`]
                  : []),
              ].join(", ");
              const range =
                match.startLine !== undefined && match.endLine !== undefined
                  ? `:${match.startLine}-${match.endLine}`
                  : "";
              return `- ${match.file}${range} (${details})\n  ${match.excerpt}`;
            })
            .join("\n");
    const trailer = result.advisories.join("\n");
    return {
      exitCode: 0,
      output: trailer ? `${body}\n${trailer}` : body,
    };
  }
  return { exitCode: 1, error: usage };
}
