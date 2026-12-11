import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { CommandResult } from "../core/types.js";
import { parseProjectProfile } from "../intelligence/profile.js";
import { resolveScopedVerificationCommands } from "../intelligence/workspaces.js";
import { nodeCommandExecutor } from "../packages/vercel-skills.js";
import { resolveStageArtifact } from "../sdd/artifact-paths.js";
import {
  detectRunner,
  persistRawCheckLog,
  trimCommandOutput,
  type TrimmedOutputReport,
  type TrimRunner,
} from "../sdd/output-trimmer.js";
import { collectWorkingTreeChanges, runRiskAssess } from "../sdd/risk-assess.js";
import { serializeSelfValidationEvidence, validateTicketId } from "../sdd/self-validation.js";
import { activeWorkflowId, assertStageReady } from "../sdd/workflow-state.js";
import { installationRequired } from "./shared.js";
import type { CommandContext } from "./types.js";

const VALID_TRIM_RUNNERS = new Set<string>([
  "vitest",
  "jest",
  "node-test",
  "pytest",
  "go-test",
  "eslint",
  "tsc",
  "generic",
]);

export function executeTrimmedCheck(
  root: string,
  aiw: string,
  fs: CommandContext["fs"],
  command: string,
  logLabel: string,
  options: { runner?: TrimRunner } = {},
): { exitCode: number; rawOutput: string; report: TrimmedOutputReport } {
  const isWin = process.platform === "win32";
  const result = spawnSync(isWin ? "cmd.exe" : "sh", [isWin ? "/c" : "-c", command], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const exitCode = typeof result.status === "number" ? result.status : 1;
  const rawOutput = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n");
  const inferredRunner = options.runner ?? detectRunner(command, rawOutput);
  let rawLogPath: string | undefined;
  try {
    rawLogPath = persistRawCheckLog(fs, aiw, `${logLabel}-${inferredRunner}`, rawOutput);
  } catch {
    // Best-effort log persistence when `.aiw/` is unavailable.
  }
  const report = trimCommandOutput(rawOutput, {
    command,
    runner: inferredRunner,
    exitCode,
    ...(rawLogPath ? { rawLogPath } : {}),
  });
  return { exitCode, rawOutput, report };
}

export function handleVerify({ args, root, aiw, fs }: CommandContext): CommandResult {
  const cmdArg = args
    .find((arg) => arg.startsWith("--cmd="))
    ?.slice(6)
    ?.trim();
  const runDetected = args.includes("--run");
  const allPackages = args.includes("--all-packages");
  const useRaw = args.includes("--raw");
  const json = args.includes("--json");
  const runnerRaw = args
    .find((arg) => arg.startsWith("--runner="))
    ?.slice(9)
    ?.trim();
  if (runnerRaw && !VALID_TRIM_RUNNERS.has(runnerRaw)) {
    return {
      exitCode: 1,
      error: `Unknown --runner value: ${runnerRaw} (expected ${[...VALID_TRIM_RUNNERS].join(", ")})`,
    };
  }
  const runner = runnerRaw as TrimRunner | undefined;

  if (cmdArg || runDetected) {
    type PlannedCheck = { command: string; cwd: string; label: string; packagePath?: string };
    const checks: PlannedCheck[] = [];
    if (cmdArg) {
      checks.push({ command: cmdArg, cwd: root, label: "verify" });
    } else {
      const profilePath = join(aiw, "profile.yml");
      if (fs.exists(profilePath)) {
        try {
          const profile = parseProjectProfile(fs.read(profilePath));
          const changed = collectWorkingTreeChanges(root) ?? [];
          const scoped = resolveScopedVerificationCommands(root, profile, changed, { allPackages });
          if (scoped && scoped.length > 0) {
            checks.push(...scoped);
          } else {
            if (profile.testing?.command) {
              checks.push({ command: profile.testing.command, cwd: root, label: "verify-test" });
            }
            if (profile.quality.linter?.command) {
              checks.push({
                command: profile.quality.linter.command,
                cwd: root,
                label: "verify-lint",
              });
            }
          }
        } catch {
          // Fall back to npm test below.
        }
      }
      if (checks.length === 0) checks.push({ command: "npm test", cwd: root, label: "verify" });
    }

    const reports: Array<TrimmedOutputReport & { packagePath?: string }> = [];
    const rawChunks: string[] = [];
    let failed = false;
    for (let i = 0; i < checks.length; i += 1) {
      const check = checks[i];
      const exec = executeTrimmedCheck(
        check.cwd,
        aiw,
        fs,
        check.command,
        checks.length === 1 ? "verify" : check.label || `verify-${i + 1}`,
        { ...(runner ? { runner } : {}) },
      );
      reports.push({
        ...exec.report,
        ...(check.packagePath ? { packagePath: check.packagePath } : {}),
      });
      rawChunks.push(exec.rawOutput);
      if (exec.exitCode !== 0) failed = true;
    }

    const scopedPackages = [
      ...new Set(reports.map((r) => r.packagePath).filter((p): p is string => Boolean(p))),
    ];
    if (json) {
      const payload =
        reports.length === 1 && scopedPackages.length === 0
          ? reports[0]
          : {
              passed: !failed,
              ...(scopedPackages.length > 0 ? { scopedPackages } : {}),
              checks: reports,
            };
      const serialized = JSON.stringify(payload, null, 2);
      return failed
        ? { exitCode: 1, output: serialized, error: `Verification command failed.` }
        : { exitCode: 0, output: serialized };
    }
    const output = useRaw
      ? rawChunks.join("\n---\n")
      : reports
          .map((r) => (r.packagePath ? `[pkg: ${r.packagePath}]\n${r.formatted}` : r.formatted))
          .join("\n\n");
    return failed
      ? { exitCode: 1, output, error: reports.find((r) => !r.passed)?.formatted ?? output }
      : { exitCode: 0, output };
  }

  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  assertStageReady(aiw, fs, "verification");
  const specPath = resolveStageArtifact(fs, aiw, "specification", activeWorkflowId(fs, aiw)).path;
  const planPath = resolveStageArtifact(fs, aiw, "plan", activeWorkflowId(fs, aiw)).path;
  const issues: string[] = [];
  let regressionNotice: string | undefined;
  let specification = "";
  if (!fs.exists(specPath)) issues.push("Specification artifact is missing.");
  else {
    specification = fs.read(specPath);
    if (!specification.toLowerCase().includes("acceptance criteria"))
      issues.push("Requirements have no acceptance criteria.");
  }
  if (!fs.exists(planPath)) issues.push("Implementation plan is missing.");
  else {
    const plan = fs.read(planPath);
    if (!plan.includes("Validation"))
      issues.push("Requirements have no linked validation commands.");
    const requirements = [...new Set([...specification.matchAll(/REQ-\d+/g)].map(String))];
    const uncovered = requirements.filter((requirement) => !plan.includes(requirement));
    if (uncovered.length > 0) issues.push(`Untested requirements: ${uncovered.join(", ")}.`);
    const validationCount = (plan.match(/Validation:/g) ?? []).length;
    const regressionCount = (plan.match(/Regression:/g) ?? []).length;
    regressionNotice =
      validationCount > regressionCount
        ? `${validationCount - regressionCount} of ${validationCount} plan tasks declare no regression coverage for touched existing behavior.`
        : undefined;
  }
  return issues.length
    ? { exitCode: 1, error: `Verification failed: ${issues.join(" ")}` }
    : {
        exitCode: 0,
        output:
          "Verification passed: requirements have acceptance criteria and validation coverage." +
          (regressionNotice ? ` Advisory: ${regressionNotice}` : ""),
      };
}

export async function handleRisk({
  args,
  root,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (args[1] !== "assess")
    return { exitCode: 1, error: "Usage: aiw risk assess [--base-ref=ref] [--json]" };
  return runRiskAssess(args.slice(2), root, fs, services.embeddingProvider);
}

export async function handleSelfValidate({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const ticket = args.find((arg) => arg.startsWith("--ticket="))?.slice(9);
  if (!ticket) return { exitCode: 1, error: "Usage: aiw self-validate --ticket=TYPE-000" };
  validateTicketId(ticket);
  const requiredState = ["manifest.yml", "profile.yml", "lock.yml"];
  const missing = requiredState.filter((path) => !fs.exists(join(aiw, path)));
  if (missing.length)
    return { exitCode: 1, error: `Self-validation state is missing: ${missing.join(", ")}` };
  const result = await (services.selfValidation ?? nodeCommandExecutor).execute([
    "npm",
    "--prefix",
    root,
    "run",
    "check",
  ]);
  const generatedRoot = join(aiw, "generated");
  const generatedArtifacts = (fs.listFiles?.(generatedRoot) ?? []).map(
    (path) => `.aiw/generated/${path}`,
  );
  const evidencePath = join(aiw, `checkpoints/self-validation-${ticket.toLowerCase()}.yml`);
  fs.write(
    evidencePath,
    serializeSelfValidationEvidence({
      ticket,
      command: "npm run check",
      exitCode: result.exitCode,
      requiredState: requiredState.map((path) => `.aiw/${path}`),
      generatedArtifacts,
    }),
  );
  return result.exitCode === 0
    ? { exitCode: 0, output: `Self-validation passed: ${evidencePath}` }
    : { exitCode: 1, error: `Self-validation failed: ${result.stdout}` };
}
