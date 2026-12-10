#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain-JS bench helpers cannot declare TypeScript return types */
/**
 * Reproducible Benchmark v3 for AI Workflow v1.6.0:
 *   B1. Startup Static Context Tax (`v1.5.0 --all-skills` vs `v1.6.0 progressive core`)
 *   B2. Deterministic Output Trimming on Noisy Failing Verification (`raw` vs `aiw verify --trim`)
 *   B3. Bounded Adversarial Review Loop & Circuit Breakers (`dist/orchestration.js`)
 *   B4. Skill Evaluation & Regression Harness (`aiw skills test`)
 *
 * Usage:
 *   node scripts/context-hygiene-bench-v3.mjs [--json]
 */

import { execFileSync } from "node:child_process";
import { log } from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(REPO_ROOT, "dist", "cli.js");
const ORCH_PATH = join(REPO_ROOT, "dist", "orchestration.js");

function runAiw(cwd, args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      exitCode: typeof error.status === "number" ? error.status : 1,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
}

function createSampleRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-bench-v3-"));
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify(
      {
        name: "bench-v3-fixture",
        scripts: { test: "vitest run", lint: "eslint ." },
        devDependencies: { typescript: "latest", vitest: "latest", eslint: "latest" },
      },
      null,
      2,
    ),
  );
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "index.ts"), "export const ready = true;\n");
  return cwd;
}

function syncRepo(cwd, extraSyncFlags = []) {
  runAiw(cwd, ["install", "--target", "claude"]);
  runAiw(cwd, ["scan"]);
  runAiw(cwd, ["recommend", "--select=all"]);
  const preview = runAiw(cwd, ["sync", "--preview", ...extraSyncFlags]);
  const fp = preview.stdout.match(/"fingerprint": "(sha256-[a-f0-9]{64})"/)?.[1];
  if (!fp) throw new Error(`Failed to extract sync fingerprint: ${preview.stderr || preview.stdout}`);
  const applied = runAiw(cwd, ["sync", `--approve-plan=${fp}`, ...extraSyncFlags]);
  if (applied.exitCode !== 0) {
    throw new Error(`Sync failed: ${applied.stderr || applied.stdout}`);
  }
}

function runB1StartupContextTax() {
  const v150Dir = createSampleRepo();
  const v160Dir = createSampleRepo();
  try {
    syncRepo(v150Dir, ["--all-skills"]);
    syncRepo(v160Dir, []);

    const v150Audit = JSON.parse(runAiw(v150Dir, ["context", "audit", "--json"]).stdout);
    const v160Audit = JSON.parse(runAiw(v160Dir, ["context", "audit", "--json"]).stdout);

    const skillSavedPerTurn = Math.max(
      0,
      v150Audit.totals.skillIndexTokens - v160Audit.totals.skillIndexTokens,
    );
    const skillSavingsPct =
      v150Audit.totals.skillIndexTokens > 0
        ? Number(((skillSavedPerTurn / v150Audit.totals.skillIndexTokens) * 100).toFixed(1))
        : 0;
    const totalSavedPerTurn = Math.max(
      0,
      v150Audit.totals.fixedStartupTokens - v160Audit.totals.fixedStartupTokens,
    );
    const totalSavingsPct =
      v150Audit.totals.fixedStartupTokens > 0
        ? Number(((totalSavedPerTurn / v150Audit.totals.fixedStartupTokens) * 100).toFixed(1))
        : 0;

    return {
      v150AllSkills: {
        harnessSkillsCount: v150Audit.layers.harnessSkills.length,
        skillIndexTokens: v150Audit.totals.skillIndexTokens,
        fixedStartupTokens: v150Audit.totals.fixedStartupTokens,
        projected25TurnsTokens: v150Audit.totals.fixedStartupTokens * 25,
        findingsCount: v150Audit.findings.length,
        cacheStable: v150Audit.cacheStability.stable,
      },
      v160Progressive: {
        harnessSkillsCount: v160Audit.layers.harnessSkills.length,
        skillIndexTokens: v160Audit.totals.skillIndexTokens,
        fixedStartupTokens: v160Audit.totals.fixedStartupTokens,
        projected25TurnsTokens: v160Audit.totals.fixedStartupTokens * 25,
        findingsCount: v160Audit.findings.length,
        cacheStable: v160Audit.cacheStability.stable,
      },
      skillIndexSavedTokensPerTurn: skillSavedPerTurn,
      skillIndexSavingsPct: skillSavingsPct,
      totalStartupSavedTokensPerTurn: totalSavedPerTurn,
      totalStartupSavingsPct: totalSavingsPct,
      projected25TurnsSavedTokens: totalSavedPerTurn * 25,
    };
  } finally {
    rmSync(v150Dir, { recursive: true, force: true });
    rmSync(v160Dir, { recursive: true, force: true });
  }
}

function runB2OutputTrimming() {
  const cwd = createSampleRepo();
  try {
    runAiw(cwd, ["install", "--target", "codex"]);

    const vitestScript = join(cwd, "sim-vitest.mjs");
    writeFileSync(
      vitestScript,
      [
        'console.log(" RUN  v4.1.12 /repo");',
        'for (let i = 1; i <= 140; i += 1) console.log(` ✓ src/modules/mod-${i}/service.test.ts (12 tests) 14ms`);',
        'console.log(" FAIL  src/auth/token.test.ts > TokenService > rejects expired refresh token");',
        'console.log("AssertionError: expected 200 to be 401");',
        'console.log(" ❯ src/auth/token.test.ts:42:18");',
        'console.log(" FAIL  src/billing/tax.test.ts > TaxCalc > rounds VAT half-up");',
        'console.log("AssertionError: expected 19.99 to be 20.00");',
        'console.log(" ❯ src/billing/tax.test.ts:19:14");',
        'console.log(" Test Files  2 failed | 140 passed (142)");',
        "process.exit(1);",
      ].join("\n"),
    );

    const eslintScript = join(cwd, "sim-eslint.mjs");
    writeFileSync(
      eslintScript,
      [
        'for (let i = 1; i <= 40; i += 1) console.log(`/repo/src/mod-${i}.ts\\n  ${i}:5  warning  Unexpected console statement  no-console`);',
        'console.log("/repo/src/auth/login.ts");',
        'console.log("  18:7  error  token is defined but never used  @typescript-eslint/no-unused-vars");',
        'console.log("✖ 41 problems (1 error, 40 warnings)");',
        "process.exit(1);",
      ].join("\n"),
    );

    const vitestRes = runAiw(cwd, [
      "verify",
      `--cmd=node ${vitestScript}`,
      "--runner=vitest",
      "--json",
    ]);
    const vitestParsed = JSON.parse(vitestRes.stdout);

    const eslintRes = runAiw(cwd, [
      "verify",
      `--cmd=node ${eslintScript}`,
      "--runner=eslint",
      "--json",
    ]);
    const eslintParsed = JSON.parse(eslintRes.stdout);

    return {
      vitest: {
        rawLines: vitestParsed.totalLines,
        rawEstimatedTokens: vitestParsed.rawEstimatedTokens,
        trimmedEstimatedTokens: vitestParsed.trimmedEstimatedTokens,
        savedPct: vitestParsed.savedPct,
        failuresPreserved: vitestParsed.failures.length,
        rawLogPersisted: existsSync(join(cwd, vitestParsed.rawLogPath)),
      },
      eslint: {
        rawLines: eslintParsed.totalLines,
        rawEstimatedTokens: eslintParsed.rawEstimatedTokens,
        trimmedEstimatedTokens: eslintParsed.trimmedEstimatedTokens,
        savedPct: eslintParsed.savedPct,
        failuresPreserved: eslintParsed.failures.length,
        rawLogPersisted: existsSync(join(cwd, eslintParsed.rawLogPath)),
      },
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function runB3BoundedReviewLoop() {
  const orch = await import(pathToFileURL(ORCH_PATH).href);
  const { executeTaskWithReviewLoop } = orch;

  // B3a: Mechanical pre-filter short-circuits broken build before reviewer, then clean reviewer passes
  let gatePassAttempt = 0;
  let b3aReviewerCalls = 0;
  let b3aLeakedImplReasoning = false;
  const b3a = await executeTaskWithReviewLoop(
    {
      id: "TASK-101",
      agent: "claude",
      role: "typescript-engineer",
      prompt: "Implement REQ-101 signature check.",
      dependsOn: [],
    },
    {
      async run(task) {
        if (task.id.includes("-review-")) {
          b3aReviewerCalls += 1;
          if (task.prompt.includes("PRIVATE_IMPL_THOUGHT")) b3aLeakedImplReasoning = true;
          return { success: true, detail: JSON.stringify({ verdict: "PASS", findings: [] }) };
        }
        return { success: true, detail: "PRIVATE_IMPL_THOUGHT edited token.ts" };
      },
    },
    REPO_ROOT,
    {
      maxIterations: 2,
      specContext: "REQ-101: Verify JWT signature.",
      collectDiff: () => "+ verifyJwt(token);",
      runMechanicalGate: async () => {
        gatePassAttempt += 1;
        return gatePassAttempt === 1
          ? { passed: false, summary: "FAIL [vitest] token.test.ts:12" }
          : { passed: true, summary: "PASS [vitest] 12 passed" };
      },
    },
  );

  // B3b: Persistent blocker halts deterministically at maxIterations=2 and escalates to human
  const b3b = await executeTaskWithReviewLoop(
    {
      id: "TASK-102",
      agent: "claude",
      role: "typescript-engineer",
      prompt: "Implement REQ-102 redirect allowlist.",
      dependsOn: [],
    },
    {
      async run(task) {
        if (task.id.includes("-review-")) {
          return {
            success: true,
            detail: JSON.stringify({
              verdict: "BLOCK",
              findings: [
                {
                  file: "src/redirect.ts",
                  line: 14,
                  specCriterion: "REQ-102",
                  severity: "blocker",
                  message: "Open redirect bypass via protocol-relative URL",
                },
              ],
            }),
          };
        }
        return { success: true, detail: "attempted fix" };
      },
    },
    REPO_ROOT,
    {
      maxIterations: 2,
      collectDiff: () => "+ allowRedirect(url);",
    },
  );

  // B3c: 3 identical mechanical failures trip repetitive_failure_loop with 0 reviewer calls
  let b3cReviewerCalls = 0;
  const b3c = await executeTaskWithReviewLoop(
    {
      id: "TASK-103",
      agent: "claude",
      role: "typescript-engineer",
      prompt: "Fix broken type.",
      dependsOn: [],
    },
    {
      async run(task) {
        if (task.id.includes("-review-")) b3cReviewerCalls += 1;
        return { success: true, detail: "retried edit" };
      },
    },
    REPO_ROOT,
    {
      maxIterations: 2,
      maxRepeatedFailures: 3,
      runMechanicalGate: async () => ({
        passed: false,
        summary: "FAIL [tsc] src/app.ts:8 TS2345 type mismatch",
      }),
    },
  );

  return {
    mechanicalShortCircuit: {
      status: b3a.status,
      iterations: b3a.iterations,
      reviewerCalls: b3aReviewerCalls,
      reviewerAgent: b3a.reviewerAgent,
      leakedImplReasoning: b3aLeakedImplReasoning,
    },
    boundedEscalation: {
      status: b3b.status,
      iterations: b3b.iterations,
      blockerCount: b3b.blockerCount,
      circuitBreaker: b3b.circuitBreaker,
      escalatedToHuman: Boolean(b3b.escalatedToHuman),
    },
    repetitiveFailureBreaker: {
      status: b3c.status,
      circuitBreaker: b3c.circuitBreaker,
      reviewerCalls: b3cReviewerCalls,
    },
  };
}

function runB4SkillEval() {
  const cwd = createSampleRepo();
  try {
    runAiw(cwd, ["install", "--target", "claude"]);
    const res = runAiw(cwd, ["skills", "test", "--json"]);
    const parsed = JSON.parse(res.stdout);
    return {
      passed: parsed.passed,
      skillsChecked: parsed.skillsChecked,
      skillsPassed: parsed.skillsPassed,
      triggersTotal: parsed.triggers.total,
      triggersPassed: parsed.triggers.passed,
      precision: parsed.triggers.precision,
      recall: parsed.triggers.recall,
      indexSavingsPct: parsed.overhead.savingsPct,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function runContextHygieneBenchV3() {
  if (!existsSync(CLI_PATH)) {
    throw new Error("dist/cli.js is missing; run `npm run build` first.");
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  return {
    version: pkg.version,
    scenarios: {
      b1: runB1StartupContextTax(),
      b2: runB2OutputTrimming(),
      b3: await runB3BoundedReviewLoop(),
      b4: runB4SkillEval(),
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const report = await runContextHygieneBenchV3();
  if (process.argv.includes("--json")) {
    log(JSON.stringify(report, null, 2));
  } else {
    const { b1, b2, b3, b4 } = report.scenarios;
    log("=== AI Workflow Context Hygiene & Skill Router Benchmark v3 ===");
    log(
      `B1 Startup Tax: v1.5(--all-skills) ${b1.v150AllSkills.fixedStartupTokens} tok/turn (${b1.v150AllSkills.harnessSkillsCount} skills, ${b1.v150AllSkills.skillIndexTokens} skill tok) -> v1.6(progressive) ${b1.v160Progressive.fixedStartupTokens} tok/turn (${b1.v160Progressive.harnessSkillsCount} skills, ${b1.v160Progressive.skillIndexTokens} skill tok) | skill index -${b1.skillIndexSavingsPct}% | total startup -${b1.totalStartupSavingsPct}% | 25-turn save: ${b1.projected25TurnsSavedTokens} tok | cacheStable=${b1.v160Progressive.cacheStable}`,
    );
    log(
      `B2 Output Trimming: vitest ${b2.vitest.rawEstimatedTokens} -> ${b2.vitest.trimmedEstimatedTokens} tok (-${b2.vitest.savedPct}%, ${b2.vitest.failuresPreserved} failures, rawLog=${b2.vitest.rawLogPersisted}) | eslint ${b2.eslint.rawEstimatedTokens} -> ${b2.eslint.trimmedEstimatedTokens} tok (-${b2.eslint.savedPct}%, ${b2.eslint.failuresPreserved} error, rawLog=${b2.eslint.rawLogPersisted})`,
    );
    log(
      `B3 Bounded Review Loop: shortCircuit=${b3.mechanicalShortCircuit.status}(reviewerCalls=${b3.mechanicalShortCircuit.reviewerCalls}, leak=${b3.mechanicalShortCircuit.leakedImplReasoning}) | escalation=${b3.boundedEscalation.circuitBreaker}(iter=${b3.boundedEscalation.iterations}, human=${b3.boundedEscalation.escalatedToHuman}) | breaker=${b3.repetitiveFailureBreaker.circuitBreaker}(reviewerCalls=${b3.repetitiveFailureBreaker.reviewerCalls})`,
    );
    log(
      `B4 Skill Eval: passed=${b4.passed} | skills=${b4.skillsPassed}/${b4.skillsChecked} | triggers=${b4.triggersPassed}/${b4.triggersTotal} (P=${b4.precision} R=${b4.recall}) | index_savings=-${b4.indexSavingsPct}%`,
    );
  }
}
