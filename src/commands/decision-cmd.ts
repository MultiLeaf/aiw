import { debugLog } from "../core/debug.js";
import { formatDecisionBenchmarkReport, runDecisionBenchmark } from "../models/model-benchmark.js";
import {
  buildEvidenceTriageRequest,
  buildFindingsTriageRequest,
  checkFindingShapes,
  createOllamaDecisionProvider,
  loadDecisionConfig,
  parseReviewFindings,
  resolveDecisionTransport,
} from "../models/decision.js";
import type { CommandResult } from "../core/types.js";
import { formatConfidence, formatNoul, parseNamedOptions, safeProjectFile } from "./shared.js";
import type { CommandContext } from "./types.js";

export async function handleDecision(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const usage =
    "Usage: aiw decision triage --artifact=<path> | aiw decision findings-triage --findings=<path> | aiw decision bench [--live] [--json] | aiw decision status";
  const action = args[1];
  const config = loadDecisionConfig(fs, aiw);
  if (action === "bench") {
    const rest = args.slice(2);
    const live = rest.includes("--live");
    const json = rest.includes("--json");
    if (rest.some((arg) => arg !== "--live" && arg !== "--json")) {
      return { exitCode: 1, error: usage };
    }
    let liveProvider = services.decisionProvider;
    if (live && !liveProvider) {
      if (!config?.enabled) {
        return {
          exitCode: 1,
          error:
            "Decision model is disabled. Enable decision in .aiw/settings.yml to run `--live` benchmark, or omit `--live` for offline dry-run.",
        };
      }
      liveProvider = createOllamaDecisionProvider(config);
      if (!(await liveProvider.available())) {
        return {
          exitCode: 1,
          error: `Decision model ${config.model} is not available at ${config.baseUrl}.`,
        };
      }
    }
    const report = await runDecisionBenchmark({
      provider: liveProvider,
      model: config?.model,
      live: live || Boolean(services.decisionProvider),
    });
    return {
      exitCode: 0,
      output: json ? JSON.stringify(report, null, 2) : formatDecisionBenchmarkReport(report),
    };
  }
  if (action === "status") {
    if (!config)
      return {
        exitCode: 0,
        output: `Decision model is not configured. Add a decision section to .aiw/settings.yml to enable it.`,
      };
    const transport = resolveDecisionTransport(config);
    return {
      exitCode: 0,
      output: `Decision model ${config.enabled ? "enabled" : "disabled"}: ${config.model} at ${config.baseUrl} (transport: ${transport})`,
    };
  }
  if (action === "triage") {
    const parsed = parseNamedOptions(args.slice(2), ["artifact"]);
    if (!parsed?.artifact) return { exitCode: 1, error: usage };
    if (!config?.enabled)
      return {
        exitCode: 1,
        error: "Decision model is disabled. Set decision.enabled=true in .aiw/decision.yml.",
      };
    const artifactPath = safeProjectFile(root, parsed.artifact, fs);
    if (!fs.exists(artifactPath))
      return { exitCode: 1, error: `Artifact not found: ${parsed.artifact}` };
    const provider = services.decisionProvider ?? createOllamaDecisionProvider(config);
    if (!(await provider.available()))
      return {
        exitCode: 1,
        error: `Decision model ${config.model} is not available at ${config.baseUrl}.`,
      };
    const decision = await provider.decide(buildEvidenceTriageRequest(fs.read(artifactPath)));
    const gate = decision.answers.gate;
    const evidence = decision.answers.evidence_complete;
    return {
      exitCode: 0,
      output: [
        "Advisory decision (never replaces human approval):",
        `  gate: ${gate?.choice ?? "unknown"} (confidence ${formatConfidence(gate?.confidence)})`,
        `  evidence_complete: ${formatNoul(evidence?.noul)}`,
      ].join("\n"),
    };
  }
  if (action === "findings-triage") {
    const parsed = parseNamedOptions(args.slice(2), ["findings"]);
    if (!parsed?.findings) return { exitCode: 1, error: usage };
    const findingsPath = safeProjectFile(root, parsed.findings, fs);
    if (!fs.exists(findingsPath))
      return { exitCode: 1, error: `Findings file not found: ${parsed.findings}` };
    const findings = parseReviewFindings(fs.read(findingsPath));
    const lines: string[] = [];
    const shapeIssues = checkFindingShapes(findings);
    lines.push(
      shapeIssues.length === 0
        ? "Shape check: all findings are well-formed."
        : `Shape check failures (deterministic):\n${shapeIssues.map((i) => `  - ${i}`).join("\n")}`,
    );
    if (config?.enabled) {
      const provider = services.decisionProvider ?? createOllamaDecisionProvider(config);
      try {
        if (await provider.available()) {
          const decision = await provider.decide(buildFindingsTriageRequest(findings));
          lines.push("Advisory evidence triage (refuter still owns corroboration):");
          for (const finding of findings)
            if (finding.severity.toLowerCase() === "severe")
              lines.push(
                `  - ${finding.id}: evidence_supported: ${decision.answers[finding.id]?.choice ?? "unclear"}`,
              );
        }
      } catch (error) {
        // Advisory flow: provider failures degrade to shape-check-only output.
        debugLog("models", "findings-triage decision call degraded", error);
      }
    }
    return { exitCode: 0, output: lines.join("\n") };
  }
  return { exitCode: 1, error: usage };
}
