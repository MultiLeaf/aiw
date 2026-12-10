import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runAdaptiveBenchV2 } from "./adaptive-bench-v2.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");

test("adaptive benchmark v2 runs only against a built CLI", { skip: existsSync(cli) }, () => {
  assert.ok(existsSync(cli), "dist/cli.js missing; run npm run build first");
});

test("Benchmark v2 validates adaptive escalation, compaction recovery savings, defect catches, and negative control", () => {
  const report = runAdaptiveBenchV2();
  const { s1, s2, s3, s4 } = report.scenarios;

  // S1: Adaptive starts light (2 stages) and escalates on multi-module evidence
  assert.equal(s1.adaptive.startedAdaptive, true);
  assert.equal(s1.adaptive.initialStages, 2);
  assert.equal(s1.adaptive.escalatedZone, "red");
  assert.equal(s1.adaptive.escalatedAction, "propose_escalation");
  assert.equal(s1.adaptive.acceptedOk, true);
  assert.ok(s1.adaptive.activeStagesAfterAccept > s1.adaptive.initialStages);
  assert.ok(s1.adaptive.compactSavingsPct > 35, `expected >35% compact savings, got ${s1.adaptive.compactSavingsPct}%`);

  // S2: Compaction recovery with digests + compact saves tokens while preserving 100% continuity
  assert.equal(s2.planHasAutoDigests, true);
  assert.equal(s2.planHasRepoMap, true);
  assert.equal(s2.orchHasDigests, true);
  assert.equal(s2.adaptiveCompact.stateContinuityPct, 100);
  assert.ok(
    s2.adaptiveCompact.savingsVsFullPct > 40,
    `expected >40% recovery savings vs full, got ${s2.adaptiveCompact.savingsVsFullPct}%`,
  );

  // S3: All 4 seeded bugs & security defects are caught by adaptive & full vs 0 by baseline
  assert.equal(s3.baseline.caught, 0);
  assert.equal(s3.adaptive.caught, 4);
  assert.equal(s3.full.caught, 4);

  // S4: Localized negative control stays green with zero unnecessary escalation
  assert.equal(s4.adaptive.zone, "green");
  assert.equal(s4.adaptive.action, "stay");
  assert.equal(s4.adaptive.reviewDepth, "none");
  assert.equal(s4.adaptive.activeStages, 2);
});
