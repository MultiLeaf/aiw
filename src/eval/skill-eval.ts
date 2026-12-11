import { join } from "node:path";
import { parseDocument } from "yaml";
import { renderSkillForTarget, type SkillLane } from "../adapters/skill-compiler.js";
import { TARGETS, type FileSystem, type HumanApprovalStage } from "../core/types.js";
import { loadInstalledPackSkillTestSuites } from "../packages/pack-manager.js";
import {
  discoverCatalogSkills,
  evaluateSkillToolPermission,
  filterCatalogSkills,
  measureSkillIndexOverhead,
  type ActiveSkillGuard,
  type CatalogSkill,
  type SkillIndexOverhead,
} from "../sdd/skill-router.js";

/**
 * Skill Evaluation & Regression Harness (`aiw skills test`, V160-005).
 *
 * Treats skills as testable software by validating:
 * 1. Frontmatter contract & concise index metadata budget
 * 2. Body token footprint against `limits.maxTokens`
 * 3. Target adapter compilation parity across all 7 targets (zero raw AIW YAML leaks)
 * 4. Runtime permission contracts (`read-only`, `allowedTools`, `scope.paths`)
 * 5. Declarative trigger precision/recall cases (offline lexical + scope scorer)
 * 6. Startup index overhead regression guard (`>=70%` savings vs exposing all skills)
 */

export const MAX_SKILL_INDEX_TOKENS = 90;
export const DEFAULT_MAX_SKILL_BODY_TOKENS = 4000;
export const MIN_INDEX_SAVINGS_PCT = 70;

export type SkillTriggerProbe = {
  prompt: string;
  lane?: SkillLane;
  stage?: HumanApprovalStage;
  paths?: string[];
};

export type SkillTriggerSuite = {
  skill: string;
  shouldTrigger: SkillTriggerProbe[];
  shouldNotTrigger: SkillTriggerProbe[];
};

export type SkillTriggerOutcome = {
  skill: string;
  prompt: string;
  expected: boolean;
  actual: boolean;
  passed: boolean;
  score: number;
  reason: string;
};

export type SkillCheckFailure = {
  check:
    | "frontmatter_valid"
    | "token_budget"
    | "adapter_parity"
    | "permission_contract"
    | "trigger_regression"
    | "index_overhead";
  message: string;
};

export type SingleSkillEvalResult = {
  id: string;
  exposure: "core" | "on-demand";
  source: "installed" | "bundled";
  estimatedTokens: number;
  maxTokens: number;
  passed: boolean;
  failures: SkillCheckFailure[];
};

export type SkillEvalReport = {
  schema: 1;
  passed: boolean;
  skillsChecked: number;
  skillsPassed: number;
  skillsFailed: number;
  overhead: SkillIndexOverhead;
  triggers: {
    total: number;
    passed: number;
    failed: number;
    precision: number;
    recall: number;
    outcomes: SkillTriggerOutcome[];
  };
  globalFailures: SkillCheckFailure[];
  skills: SingleSkillEvalResult[];
};

/** Built-in regression trigger cases covering core and key on-demand bundled skills. */
export const BUNDLED_SKILL_TRIGGER_SUITES: readonly SkillTriggerSuite[] = [
  {
    skill: "ticket",
    shouldTrigger: [
      { prompt: "Start a feature from ticket PROJ-142 without brainstorming", lane: "adaptive" },
    ],
    shouldNotTrigger: [
      { prompt: "Audit SQL injection vulnerabilities in auth diff", stage: "review" },
    ],
  },
  {
    skill: "bugfix-diagnosis",
    shouldTrigger: [
      {
        prompt:
          "Reproduce the bug failure deterministically and isolate root cause before patching",
        stage: "diagnosis",
        lane: "adaptive",
      },
    ],
    shouldNotTrigger: [
      { prompt: "Prepare a SemVer npm release bump and changelog", stage: "pr", lane: "full" },
    ],
  },
  {
    skill: "research",
    shouldTrigger: [
      { prompt: "Run a bounded evidence-first investigation on an unexplained error log" },
    ],
    shouldNotTrigger: [
      { prompt: "Write unit tests and implement new checkout endpoint", stage: "implementation" },
    ],
  },
  {
    skill: "tdd-development",
    shouldTrigger: [
      {
        prompt: "Implement repository changes through test-first development red green refactor",
        stage: "implementation",
        lane: "adaptive",
      },
    ],
    shouldNotTrigger: [
      {
        prompt: "Brainstorm early product idea assumptions and open questions",
        stage: "brainstorming",
        lane: "full",
      },
    ],
  },
  {
    skill: "code-review",
    shouldTrigger: [
      {
        prompt:
          "Review code diff for correctness, maintainability, design quality, and regression risk",
        stage: "review",
        lane: "adaptive",
      },
    ],
    shouldNotTrigger: [
      { prompt: "Fix a typo in README.md on light lane", stage: "implementation", lane: "light" },
    ],
  },
  {
    skill: "security-review",
    shouldTrigger: [
      {
        prompt: "Review code, packages, hooks, and adapters for security and supply-chain risks",
        stage: "review",
        lane: "full",
      },
    ],
    shouldNotTrigger: [
      { prompt: "Fix CSS button alignment on light lane", lane: "light", stage: "implementation" },
    ],
  },
  {
    skill: "documentation-maintenance",
    shouldTrigger: [
      {
        prompt: "Keep product architecture and workflow documentation aligned with implementation",
        stage: "pr",
        lane: "adaptive",
        paths: ["docs/quickstart.md"],
      },
    ],
    shouldNotTrigger: [
      {
        prompt: "Refactor billing tax calculation in TypeScript",
        stage: "implementation",
        lane: "adaptive",
        paths: ["src/billing/tax.ts"],
      },
    ],
  },
  {
    skill: "adapter-development",
    shouldTrigger: [
      {
        prompt:
          "Build and validate adapter translations from neutral resources to a target harness",
        stage: "implementation",
        lane: "adaptive",
        paths: ["src/adapters/claude-layout.ts"],
      },
    ],
    shouldNotTrigger: [
      {
        prompt: "Update release changelog notes",
        stage: "pr",
        lane: "full",
        paths: ["CHANGELOG.md"],
      },
    ],
  },
  {
    skill: "verification",
    shouldTrigger: [
      {
        prompt: "Verify implementation against requirements and produce traceable evidence",
        stage: "verification",
        lane: "adaptive",
      },
    ],
    shouldNotTrigger: [
      {
        prompt: "Draft a product requirements document PRD before technical spec",
        stage: "product-requirements",
        lane: "full",
      },
    ],
  },
  {
    skill: "release-management",
    shouldTrigger: [
      {
        prompt: "Prepare validate and verify a reproducible SemVer release bump and changelog",
        stage: "pr",
        lane: "full",
        paths: ["package.json", "CHANGELOG.md"],
      },
    ],
    shouldNotTrigger: [
      {
        prompt: "Quick local bugfix on light lane",
        stage: "implementation",
        lane: "light",
        paths: ["src/app.ts"],
      },
    ],
  },
];

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, " ")
    .split(/\s+/)
    .flatMap((w) => (w.includes("-") ? [w, ...w.split("-")] : [w]))
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

/**
 * Deterministic offline trigger evaluator:
 * 1. Must satisfy declarative `scope` (`lanes`, `stages`, `paths`) via `filterCatalogSkills`.
 * 2. Computes lexical relevance between the probe prompt and the skill's `id`/`name`/`description`.
 */
export function evaluateSkillTrigger(
  skill: CatalogSkill,
  probe: SkillTriggerProbe,
): { triggered: boolean; score: number; reason: string } {
  const scopeMatches = filterCatalogSkills([skill], {
    ...(probe.lane ? { lane: probe.lane } : {}),
    ...(probe.stage ? { stage: probe.stage } : {}),
    ...(probe.paths ? { paths: probe.paths } : {}),
  });
  if (scopeMatches.length === 0) {
    return {
      triggered: false,
      score: 0,
      reason: "Excluded by declarative skill scope (lane/stage/paths).",
    };
  }

  const promptTokens = tokenize(probe.prompt);
  const skillTokens = tokenize(`${skill.id} ${skill.name} ${skill.description}`);
  if (promptTokens.size === 0 || skillTokens.size === 0) {
    return { triggered: false, score: 0, reason: "Empty prompt or skill metadata." };
  }

  let overlap = 0;
  for (const token of promptTokens) {
    if (skillTokens.has(token)) overlap += 1;
  }
  const normalizedOverlap = overlap / Math.min(promptTokens.size, 6);
  const directMention =
    probe.prompt.toLowerCase().includes(skill.id.toLowerCase()) ||
    probe.prompt.toLowerCase().includes(skill.name.toLowerCase());
  const score = Number(
    Math.min(1, directMention ? Math.max(0.8, normalizedOverlap) : normalizedOverlap).toFixed(2),
  );
  const triggered = score >= 0.34;
  return {
    triggered,
    score,
    reason: triggered
      ? `Scope matched and lexical overlap score=${score} (>=0.34).`
      : `Scope matched but lexical overlap score=${score} (<0.34).`,
  };
}

function samplePathForGlob(pattern: string): string {
  return pattern
    .replace(/\*\*\//g, "sub/")
    .replace(/\*\*/g, "sample.md")
    .replace(/\*/g, "sample")
    .replace(/\?/g, "a");
}

function readRawSkillContent(fs: FileSystem, aiw: string, skill: CatalogSkill): string {
  if (skill.source === "installed") {
    const candidate = join(aiw, "..", skill.path);
    if (fs.exists(candidate)) return fs.read(candidate);
  }
  const frontmatterLines = [
    "---",
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    `exposure: ${skill.exposure}`,
  ];
  if (skill.scope) {
    frontmatterLines.push("scope:");
    if (skill.scope.lanes) frontmatterLines.push(`  lanes: [${skill.scope.lanes.join(", ")}]`);
    if (skill.scope.stages) frontmatterLines.push(`  stages: [${skill.scope.stages.join(", ")}]`);
    if (skill.scope.paths)
      frontmatterLines.push(
        `  paths: [${skill.scope.paths.map((p) => JSON.stringify(p)).join(", ")}]`,
      );
  }
  if (skill.permissions) {
    frontmatterLines.push("permissions:");
    if (skill.permissions.mode) frontmatterLines.push(`  mode: ${skill.permissions.mode}`);
    if (skill.permissions.allowedTools) {
      frontmatterLines.push(`  allowedTools: [${skill.permissions.allowedTools.join(", ")}]`);
    }
    if (skill.permissions.allowedMcp) {
      frontmatterLines.push(`  allowedMcp: [${skill.permissions.allowedMcp.join(", ")}]`);
    }
  }
  if (skill.limits?.maxTokens) {
    frontmatterLines.push("limits:", `  maxTokens: ${skill.limits.maxTokens}`);
  }
  frontmatterLines.push("---", "");
  return `${frontmatterLines.join("\n")}\n${skill.body}\n`;
}

/** Parse custom declarative YAML skill test cases from `.aiw/eval/skill-tests.yml`. */
export function parseSkillTriggerSuitesYaml(content: string): SkillTriggerSuite[] {
  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    throw new Error(`Invalid skill test suite YAML: ${doc.errors[0].message}`);
  }
  const raw = doc.toJS() as unknown;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).suites)
      ? ((raw as Record<string, unknown>).suites as unknown[])
      : [];

  const suites: SkillTriggerSuite[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.skill !== "string" || !rec.skill.trim()) continue;
    const parseProbes = (value: unknown): SkillTriggerProbe[] => {
      if (!Array.isArray(value)) return [];
      const probes: SkillTriggerProbe[] = [];
      for (const item of value) {
        if (typeof item === "string" && item.trim()) {
          probes.push({ prompt: item.trim() });
          continue;
        }
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const p = item as Record<string, unknown>;
        if (typeof p.prompt !== "string" || !p.prompt.trim()) continue;
        probes.push({
          prompt: p.prompt.trim(),
          ...(typeof p.lane === "string" ? { lane: p.lane as SkillLane } : {}),
          ...(typeof p.stage === "string" ? { stage: p.stage as HumanApprovalStage } : {}),
          ...(Array.isArray(p.paths)
            ? { paths: p.paths.filter((x): x is string => typeof x === "string") }
            : {}),
        });
      }
      return probes;
    };
    suites.push({
      skill: rec.skill.trim(),
      shouldTrigger: parseProbes(rec.shouldTrigger ?? rec.should_trigger),
      shouldNotTrigger: parseProbes(rec.shouldNotTrigger ?? rec.should_not_trigger),
    });
  }
  return suites;
}

export function evaluateSkills(
  fs: FileSystem,
  aiw: string,
  options: {
    skillFilter?: string;
    includeBundled?: boolean;
    customSuites?: readonly SkillTriggerSuite[];
  } = {},
): SkillEvalReport {
  const fullCatalog = discoverCatalogSkills(fs, aiw, {
    includeBundled: options.includeBundled !== false,
  });
  const overhead = measureSkillIndexOverhead(fullCatalog);
  const filterNorm = options.skillFilter
    ?.trim()
    .toLowerCase()
    .replace(/^skills\//, "");
  const targetSkills = filterNorm
    ? fullCatalog.filter(
        (s) => s.id.toLowerCase() === filterNorm || s.name.toLowerCase() === filterNorm,
      )
    : fullCatalog;

  const globalFailures: SkillCheckFailure[] = [];
  if (!filterNorm && fullCatalog.length >= 6 && overhead.savingsPct < MIN_INDEX_SAVINGS_PCT) {
    globalFailures.push({
      check: "index_overhead",
      message: `Startup skill index savings (${overhead.savingsPct}%) fell below ${MIN_INDEX_SAVINGS_PCT}% (${overhead.coreCount} core / ${overhead.totalSkills} total skills).`,
    });
  }

  const skillResults: SingleSkillEvalResult[] = [];
  for (const skill of targetSkills) {
    const failures: SkillCheckFailure[] = [];
    const maxTokens = skill.limits?.maxTokens ?? DEFAULT_MAX_SKILL_BODY_TOKENS;

    // 1. Frontmatter contract & concise index metadata
    if (!skill.name.trim() || !skill.description.trim()) {
      failures.push({
        check: "frontmatter_valid",
        message: "Skill must declare non-empty name and description.",
      });
    }
    const indexTokens = Math.ceil(`- ${skill.name}: ${skill.description}`.length / 4);
    if (indexTokens > MAX_SKILL_INDEX_TOKENS) {
      failures.push({
        check: "token_budget",
        message: `Skill index description (~${indexTokens} tok) exceeds ${MAX_SKILL_INDEX_TOKENS}-token ceiling.`,
      });
    }
    if (!skill.body.trim()) {
      failures.push({
        check: "frontmatter_valid",
        message: "Skill body is empty.",
      });
    }

    // 2. Body token budget
    if (skill.estimatedTokens > maxTokens) {
      failures.push({
        check: "token_budget",
        message: `Skill body (~${skill.estimatedTokens} tok) exceeds limits.maxTokens (${maxTokens} tok).`,
      });
    }

    // 3. Adapter compilation parity across all 7 targets
    const rawContent = readRawSkillContent(fs, aiw, skill);
    for (const target of TARGETS) {
      const compiledA = renderSkillForTarget(target, skill.id, rawContent);
      const compiledB = renderSkillForTarget(target, skill.id, rawContent);
      if (compiledA !== compiledB) {
        failures.push({
          check: "adapter_parity",
          message: `Non-deterministic compilation output for target '${target}'.`,
        });
      }
      if (target !== "universal") {
        if (/^(?:exposure|scope|limits|allowedMcp):/m.test(compiledA)) {
          failures.push({
            check: "adapter_parity",
            message: `Target '${target}' leaked unsupported AIW frontmatter keys.`,
          });
        }
        if (
          target === "claude" &&
          (skill.permissions?.mode === "read-only" ||
            (skill.permissions?.allowedTools && skill.permissions.allowedTools.length > 0)) &&
          !/^allowed-tools:/m.test(compiledA)
        ) {
          failures.push({
            check: "adapter_parity",
            message:
              "Target 'claude' did not compile declared permissions to native allowed-tools.",
          });
        }
      }
    }

    // 4. Runtime permission contract assertions
    const guard: ActiveSkillGuard = {
      schema: 1,
      skill: skill.id,
      mode: skill.permissions?.mode ?? "write",
      ...(skill.permissions?.allowedTools ? { allowedTools: skill.permissions.allowedTools } : {}),
      ...(skill.permissions?.allowedMcp ? { allowedMcp: skill.permissions.allowedMcp } : {}),
      ...(skill.scope?.paths ? { paths: skill.scope.paths } : {}),
      loadedAt: "",
    };
    if (guard.mode === "read-only") {
      const editCheck = evaluateSkillToolPermission(guard, { tool: "Edit", path: "src/index.ts" });
      if (editCheck.decision !== "deny") {
        failures.push({
          check: "permission_contract",
          message: "Read-only skill failed to deny Edit tool.",
        });
      }
      const readCheck = evaluateSkillToolPermission(guard, { tool: "Read" });
      if (readCheck.decision !== "allow") {
        failures.push({
          check: "permission_contract",
          message: "Read-only skill unexpectedly denied Read tool.",
        });
      }
    }
    if (guard.mode === "write" && guard.paths && guard.paths.length > 0) {
      const outside = evaluateSkillToolPermission(guard, {
        tool: "Edit",
        path: "__aiw_outside_scope__/unrelated.bin",
      });
      if (outside.decision !== "deny") {
        failures.push({
          check: "permission_contract",
          message: "Path-scoped skill failed to deny write outside declared scope.paths.",
        });
      }
      const insideSample = samplePathForGlob(guard.paths[0]);
      const inside = evaluateSkillToolPermission(guard, { tool: "Edit", path: insideSample });
      if (inside.decision !== "allow") {
        failures.push({
          check: "permission_contract",
          message: `Path-scoped skill unexpectedly denied matching in-scope path '${insideSample}'.`,
        });
      }
    }

    skillResults.push({
      id: skill.id,
      exposure: skill.exposure,
      source: skill.source,
      estimatedTokens: skill.estimatedTokens,
      maxTokens,
      passed: failures.length === 0,
      failures,
    });
  }

  // 5. Declarative trigger precision & recall evaluation
  const defaultProjectSuitePath = join(aiw, "eval/skill-tests.yml");
  const packSuites = loadInstalledPackSkillTestSuites(fs, aiw).flatMap((content) => {
    try {
      return parseSkillTriggerSuitesYaml(content);
    } catch {
      return [];
    }
  });
  const projectSuites =
    options.customSuites ??
    (fs.exists(defaultProjectSuitePath)
      ? parseSkillTriggerSuitesYaml(fs.read(defaultProjectSuitePath))
      : []);
  const allSuites = [...BUNDLED_SKILL_TRIGGER_SUITES, ...packSuites, ...projectSuites];
  const catalogById = new Map(targetSkills.map((s) => [s.id, s]));
  const triggerOutcomes: SkillTriggerOutcome[] = [];
  let tp = 0;
  let fp = 0;
  let fn = 0;

  for (const suite of allSuites) {
    const skill = catalogById.get(suite.skill);
    if (!skill) continue;
    const skillResult = skillResults.find((r) => r.id === skill.id);

    for (const probe of suite.shouldTrigger) {
      const res = evaluateSkillTrigger(skill, probe);
      const passed = res.triggered === true;
      if (res.triggered) tp += 1;
      else fn += 1;
      triggerOutcomes.push({
        skill: skill.id,
        prompt: probe.prompt,
        expected: true,
        actual: res.triggered,
        passed,
        score: res.score,
        reason: res.reason,
      });
      if (!passed && skillResult) {
        skillResult.passed = false;
        skillResult.failures.push({
          check: "trigger_regression",
          message: `Expected trigger missed for "${probe.prompt.slice(0, 60)}" (${res.reason})`,
        });
      }
    }

    for (const probe of suite.shouldNotTrigger) {
      const res = evaluateSkillTrigger(skill, probe);
      const passed = res.triggered === false;
      if (res.triggered) fp += 1;
      triggerOutcomes.push({
        skill: skill.id,
        prompt: probe.prompt,
        expected: false,
        actual: res.triggered,
        passed,
        score: res.score,
        reason: res.reason,
      });
      if (!passed && skillResult) {
        skillResult.passed = false;
        skillResult.failures.push({
          check: "trigger_regression",
          message: `False positive trigger for "${probe.prompt.slice(0, 60)}" (${res.reason})`,
        });
      }
    }
  }

  const precision = tp + fp > 0 ? Number((tp / (tp + fp)).toFixed(2)) : 1;
  const recall = tp + fn > 0 ? Number((tp / (tp + fn)).toFixed(2)) : 1;
  const skillsPassed = skillResults.filter((r) => r.passed).length;
  const skillsFailed = skillResults.length - skillsPassed;
  const triggersPassed = triggerOutcomes.filter((o) => o.passed).length;
  const triggersFailed = triggerOutcomes.length - triggersPassed;

  return {
    schema: 1,
    passed: globalFailures.length === 0 && skillsFailed === 0 && triggersFailed === 0,
    skillsChecked: skillResults.length,
    skillsPassed,
    skillsFailed,
    overhead,
    triggers: {
      total: triggerOutcomes.length,
      passed: triggersPassed,
      failed: triggersFailed,
      precision,
      recall,
      outcomes: triggerOutcomes,
    },
    globalFailures,
    skills: skillResults,
  };
}

export function formatSkillEvalReport(report: SkillEvalReport): string {
  const lines = [
    `AI Workflow Skills Evaluation — ${report.passed ? "PASS" : "FAIL"}`,
    `Skills: ${report.skillsPassed}/${report.skillsChecked} passed (${report.skillsFailed} failed)`,
    `Triggers: ${report.triggers.passed}/${report.triggers.total} passed (precision=${report.triggers.precision.toFixed(2)}, recall=${report.triggers.recall.toFixed(2)})`,
    `Startup index overhead: ${report.overhead.coreCount} core / ${report.overhead.totalSkills} total (~${report.overhead.coreIndexTokens} vs ~${report.overhead.allIndexTokens} tok/turn, -${report.overhead.savingsPct}%)`,
  ];
  if (report.globalFailures.length > 0) {
    lines.push("", "Global failures:");
    for (const f of report.globalFailures) lines.push(`- [${f.check}] ${f.message}`);
  }
  const failedSkills = report.skills.filter((s) => !s.passed);
  if (failedSkills.length > 0) {
    lines.push("", "Skill failures:");
    for (const s of failedSkills) {
      for (const f of s.failures) {
        lines.push(`- ${s.id} [${f.check}]: ${f.message}`);
      }
    }
  }
  return lines.join("\n");
}

export function formatSkillEvalReportCompact(report: SkillEvalReport): string {
  const status = report.passed ? "PASS" : "FAIL";
  const line1 = `skills_test=${status} | skills=${report.skillsPassed}/${report.skillsChecked} | triggers=${report.triggers.passed}/${report.triggers.total} (P=${report.triggers.precision.toFixed(2)} R=${report.triggers.recall.toFixed(2)}) | index_savings=-${report.overhead.savingsPct}%`;
  const firstFailure =
    report.globalFailures[0]?.message ??
    report.skills
      .filter((s) => !s.passed)
      .flatMap((s) => s.failures.map((f) => `${s.id}: ${f.message}`))[0];
  return firstFailure ? `${line1}\nfail: ${firstFailure}` : line1;
}
