import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runContextHygieneBenchV3 } from "./context-hygiene-bench-v3.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");

test("context hygiene benchmark v3 runs only against a built CLI", { skip: existsSync(cli) }, () => {
  assert.ok(existsSync(cli), "dist/cli.js missing; run npm run build first");
});

test("Benchmark v3 validates startup static context savings, output trimming, bounded review loop, and skill eval", async () => {
  const report = await runContextHygieneBenchV3();
  const { b1, b2, b3, b4 } = report.scenarios;

  // B1: Progressive skill exposure cuts startup skill index tokens by >=70% with stable prompt cache
  assert.equal(b1.v160Progressive.harnessSkillsCount, 4);
  assert.ok(b1.v150AllSkills.harnessSkillsCount >= 18);
  assert.ok(
    b1.skillIndexSavingsPct >= 70,
    `expected >=70% skill index savings, got ${b1.skillIndexSavingsPct}%`,
  );
  assert.equal(b1.v160Progressive.cacheStable, true);
  assert.equal(b1.v160Progressive.findingsCount, 0);

  // B2: Deterministic output trimming reduces failing multi-suite logs by >=70% and persists raw logs
  assert.ok(b2.vitest.savedPct >= 70, `expected >=70% vitest trim savings, got ${b2.vitest.savedPct}%`);
  assert.equal(b2.vitest.failuresPreserved, 2);
  assert.equal(b2.vitest.rawLogPersisted, true);
  assert.ok(b2.eslint.savedPct >= 70, `expected >=70% eslint trim savings, got ${b2.eslint.savedPct}%`);
  assert.equal(b2.eslint.failuresPreserved, 1);
  assert.equal(b2.eslint.rawLogPersisted, true);

  // B3: Bounded review loop isolates context, short-circuits mechanical failures, escalates cleanly, and trips circuit breakers
  assert.equal(b3.mechanicalShortCircuit.status, "passed");
  assert.equal(b3.mechanicalShortCircuit.reviewerCalls, 1);
  assert.equal(b3.mechanicalShortCircuit.leakedImplReasoning, false);
  assert.equal(b3.boundedEscalation.status, "blocked");
  assert.equal(b3.boundedEscalation.circuitBreaker, "review_iterations_exhausted");
  assert.equal(b3.boundedEscalation.escalatedToHuman, true);
  assert.equal(b3.repetitiveFailureBreaker.circuitBreaker, "repetitive_failure_loop");
  assert.equal(b3.repetitiveFailureBreaker.reviewerCalls, 0);

  // B4: All bundled skills pass contract, trigger precision/recall, and index savings checks
  assert.equal(b4.passed, true);
  assert.equal(b4.skillsPassed, b4.skillsChecked);
  assert.equal(b4.precision, 1);
  assert.equal(b4.recall, 1);
  assert.ok(b4.indexSavingsPct >= 70);
});
