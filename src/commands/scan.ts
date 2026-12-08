import { join } from "node:path";
import { applyOverrides } from "../intelligence/confirmation.js";
import { debugLog } from "../core/debug.js";
import { mergeFacts } from "../intelligence/intelligence.js";
import {
  buildInterpreterQuery,
  createInterpretationRequest,
  createOpenAiCompatibleProvider,
  createProjectInterpreter,
  loadAiProviderConfig,
  selectInterpreterKeyFiles,
  type AiProviderUsage,
} from "../models/interpreter.js";
import { profileProject } from "../intelligence/profile.js";
import { buildRepoMap, REPO_MAP_PATH, serializeRepoMap } from "../intelligence/repo-map.js";
import { scanProject } from "../intelligence/scanner.js";
import {
  buildSemanticIndex,
  createOllamaEmbeddingProvider,
  loadSemanticConfig,
  parseSemanticIndex,
  querySemanticIndex,
  SEMANTIC_INDEX_PATH,
  serializeSemanticIndex,
  type SemanticIndex,
  type SemanticIndexBuildStats,
} from "../models/semantic.js";
import { readFactOverrides } from "../core/settings.js";
import {
  parseTokenUsage,
  recordTokenUsage,
  serializeTokenUsage,
} from "../observability/token-usage.js";
import type { CommandResult } from "../core/types.js";
import {
  appendUsageSidecarEntry,
  parseUsageSidecar,
  serializeUsageSidecar,
  USAGE_SIDECAR_PATH,
} from "../observability/usage-sidecar.js";
import { installationRequired } from "./shared.js";
import type { CommandContext } from "./types.js";

export async function handleScan(ctx: CommandContext): Promise<CommandResult> {
  const { root, aiw, fs, services } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const profile = await (services.profiler?.profile(root) ?? profileProject(root));
  let interpreter = services.interpreter;
  let interpreterModel: string | undefined;
  let interpreterUsage: AiProviderUsage | undefined;
  if (!interpreter) {
    const aiConfig = loadAiProviderConfig(fs, aiw);
    if (aiConfig?.enabled) {
      interpreter = createProjectInterpreter(
        root,
        services.aiProvider ?? createOpenAiCompatibleProvider(aiConfig),
        undefined,
        {
          onUsage: (usage) => {
            interpreterUsage = usage;
          },
        },
      );
      interpreterModel = aiConfig.model;
    }
  } else interpreterModel = "host-injected";
  const modelUsage: { label: string; tokens: number; detail: string; model: string }[] = [];
  let cachedScan: Awaited<ReturnType<typeof scanProject>> | undefined;
  const getScan = async (): Promise<Awaited<ReturnType<typeof scanProject>>> => {
    cachedScan ??= await (services.scanner?.scan(root) ?? scanProject(root));
    return cachedScan;
  };
  if (interpreter) {
    const scan = await getScan();
    let scopedFiles = scan.files;
    let priorityFiles: string[] | undefined;
    const contextConfig = loadSemanticConfig(fs, aiw);
    const contextIndexPath = join(aiw, SEMANTIC_INDEX_PATH);
    if (contextConfig?.enabled && fs.exists(contextIndexPath)) {
      try {
        const index = parseSemanticIndex(fs.read(contextIndexPath));
        if (index.model === contextConfig.model && index.chunks.length > 0) {
          const embedding =
            services.embeddingProvider ?? createOllamaEmbeddingProvider(contextConfig);
          if (await embedding.available()) {
            const matches = await querySemanticIndex(
              index,
              buildInterpreterQuery(profile),
              embedding,
              contextConfig,
            );
            priorityFiles = [
              ...selectInterpreterKeyFiles(scan.files),
              ...matches.map((match) => match.file),
            ];
            const allowed = new Set(priorityFiles);
            scopedFiles = scan.files.filter((file) => allowed.has(file));
            modelUsage.push({
              label: "embedding",
              tokens: Math.ceil(buildInterpreterQuery(profile).length / 4),
              detail: `${contextConfig.model} — scoped interpreter context to ${matches.length} semantic matches`,
              model: contextConfig.model,
            });
          }
        }
      } catch {
        // An unreadable index keeps the scan deterministic with alphabetical scoping.
      }
    }
    const interpretationRequest = createInterpretationRequest(
      profile,
      scopedFiles,
      4000,
      priorityFiles,
    );
    const inferred = await interpreter.interpret(interpretationRequest);
    profile.facts = mergeFacts(profile.facts, inferred);
    const actualTokens = interpreterUsage
      ? interpreterUsage.promptTokens + interpreterUsage.completionTokens
      : undefined;
    modelUsage.push({
      label: "interpreter",
      tokens: actualTokens ?? interpretationRequest.estimatedTokens,
      detail: `${interpreterModel} — ${inferred.length} facts from ${interpretationRequest.files.length} files${actualTokens !== undefined ? " (measured)" : ""}`,
      model: interpreterModel ?? "unknown",
    });
  }
  const overrides = readFactOverrides(fs, aiw);
  const rejectedKeys = new Set(
    overrides.filter((override) => override.action === "reject").map((override) => override.key),
  );
  profile.facts = profile.facts.filter((fact) => !rejectedKeys.has(fact.key));
  profile.facts = mergeFacts(profile.facts, applyOverrides(profile.facts, overrides));
  profile.facts = profile.facts.filter((fact) => !rejectedKeys.has(fact.key));
  const evidence = profile.facts
    .map(
      (fact) =>
        `  - key: ${fact.key}\n    value: ${fact.value}\n    state: ${fact.state}\n    method: ${fact.method}\n    confidence: ${fact.confidence}${fact.requiresConfirmation === undefined ? "" : `\n    requires_confirmation: ${fact.requiresConfirmation}`}\n    evidence: [${fact.evidence.map((item) => `"${item.source}"`).join(", ")}]`,
    )
    .join("\n");
  fs.write(
    join(aiw, "profile.yml"),
    `schema: 1\nstatus: scanned\nfacts:\n${evidence}\nruntime:\n  languages: [${profile.runtime.languages.join(", ")}]\nframeworks: [${profile.frameworks.join(", ")}]\npackage_manager: ${profile.packageManager}\nquality:\n  linter: ${profile.quality.linter?.name ?? "unknown"}\n  linter_command: ${profile.quality.linter?.command ?? "unknown"}\n  formatter: ${profile.quality.formatter?.name ?? "unknown"}\n  formatter_command: ${profile.quality.formatter?.command ?? "unknown"}\n  typecheck: ${profile.quality.typecheck?.name ?? "unknown"}\n  typecheck_command: ${profile.quality.typecheck?.command ?? "unknown"}\ntesting: ${profile.testing?.name ?? "unknown"}\ntesting_command: ${profile.testing?.command ?? "unknown"}\nci: [${profile.ci.join(", ")}]\nworkspaces: [${profile.workspaces.join(", ")}]\nproject_modules: ${JSON.stringify(profile.modules ?? [])}\npolicies:\n  artifact_language: en\n`,
  );
  try {
    const mapScan = await getScan();
    const repoMap = await buildRepoMap(mapScan.files, async (file) => {
      const absolute = join(root, file);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(
          fs.readBytes?.(absolute) ?? Buffer.from(fs.read(absolute), "utf8"),
        );
      } catch {
        return undefined;
      }
    });
    fs.write(join(aiw, REPO_MAP_PATH), serializeRepoMap(repoMap));
  } catch (error) {
    debugLog("intelligence", "repo map generation skipped during scan", error);
  }
  const advisories: string[] = [];
  const semanticConfig = loadSemanticConfig(fs, aiw);
  if (semanticConfig?.enabled) {
    const provider = services.embeddingProvider ?? createOllamaEmbeddingProvider(semanticConfig);
    try {
      if (!(await provider.available())) {
        advisories.push(
          `Advisory: semantic model ${semanticConfig.model} is not available at ${semanticConfig.baseUrl}; skipped semantic index update and kept deterministic profile.`,
        );
      } else {
        const indexPath = join(aiw, SEMANTIC_INDEX_PATH);
        let existingIndex: SemanticIndex | undefined;
        if (fs.exists(indexPath)) {
          try {
            existingIndex = parseSemanticIndex(fs.read(indexPath));
          } catch (error) {
            debugLog(
              "models",
              "existing semantic index unreadable; rebuilding from scratch",
              error,
            );
          }
        }
        let buildStats: SemanticIndexBuildStats | undefined;
        const scanFiles = await getScan();
        const index = await buildSemanticIndex(
          scanFiles.files,
          async (file) => {
            const absolute = join(root, file);
            try {
              return new TextDecoder("utf-8", { fatal: true }).decode(
                fs.readBytes?.(absolute) ?? Buffer.from(fs.read(absolute), "utf8"),
              );
            } catch {
              return undefined;
            }
          },
          provider,
          semanticConfig,
          {
            existingIndex,
            onStats: (stats) => {
              buildStats = stats;
            },
          },
        );
        fs.mkdir(join(aiw, "semantic"));
        fs.write(join(aiw, SEMANTIC_INDEX_PATH), serializeSemanticIndex(index));
        const embeddedChars =
          buildStats?.embeddedChars ??
          index.chunks.reduce((total, chunk) => total + chunk.text.length, 0);
        const embeddedChunks = buildStats?.embeddedChunks ?? index.chunks.length;
        const reusedChunks = buildStats?.reusedChunks ?? 0;
        const batches = Math.ceil(embeddedChunks / 64);
        const detail =
          reusedChunks > 0
            ? `${semanticConfig.model} — indexed ${index.chunks.length} chunks (${reusedChunks} reused, ${embeddedChunks} embedded in ${batches} batch request${batches === 1 ? "" : "s"})`
            : `${semanticConfig.model} — indexed ${index.chunks.length} chunks in ${batches} batch requests`;
        modelUsage.push({
          label: "embedding",
          tokens: Math.ceil(embeddedChars / 4),
          detail,
          model: semanticConfig.model,
        });
      }
    } catch (error) {
      debugLog("models", "semantic indexing failed during scan; degraded gracefully", error);
      advisories.push(
        `Advisory: semantic indexing failed (${error instanceof Error ? error.message : String(error)}); deterministic profile was still written.`,
      );
    }
  }
  if (modelUsage.length > 0) {
    const usagePath = join(aiw, "usage.yml");
    const entries = fs.exists(usagePath) ? parseTokenUsage(fs.read(usagePath)) : [];
    let next = entries;
    for (const usage of modelUsage)
      next = recordTokenUsage(next, {
        stage: `scan.${usage.label}`,
        budget: usage.tokens,
        used: usage.tokens,
        model: usage.model,
      });
    fs.write(usagePath, serializeTokenUsage(next));
    const sidecarPath = join(aiw, USAGE_SIDECAR_PATH);
    const ledger = fs.exists(sidecarPath) ? parseUsageSidecar(fs.read(sidecarPath)) : [];
    let sidecar = ledger;
    let sidecarUpdated = false;
    for (const usage of modelUsage) {
      const measured = usage.detail.includes("(measured)");
      const isInterpreter = usage.label === "interpreter" && measured && interpreterUsage;
      const tiers = isInterpreter
        ? {
            "cache-read": 0,
            "fresh-input": interpreterUsage!.promptTokens,
            "cache-write": 0,
            output: interpreterUsage!.completionTokens,
          }
        : { "cache-read": 0, "fresh-input": usage.tokens, "cache-write": 0, output: 0 };
      if (Object.values(tiers).every((value) => value === 0)) continue;
      sidecar = appendUsageSidecarEntry(sidecar, {
        command: `scan.${usage.label}`,
        label: measured ? "measured" : "estimated",
        tiers,
        model: usage.model,
        harness: "aiw-cli",
      });
      sidecarUpdated = true;
    }
    if (sidecarUpdated) fs.write(sidecarPath, serializeUsageSidecar(sidecar));
  }
  return {
    exitCode: 0,
    output:
      "Project profile generated." +
      (modelUsage.length > 0
        ? `\nModels used:\n${modelUsage
            .map(
              (usage) =>
                `- ${usage.label}: ${usage.detail} (~${usage.tokens.toLocaleString("en-US")} tokens)`,
            )
            .join("\n")}`
        : "\nModels used: none (deterministic scan).") +
      (advisories.length > 0 ? `\n${advisories.join("\n")}` : ""),
  };
}
