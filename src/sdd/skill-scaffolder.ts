import { join } from "node:path";
import { parseDocument, stringify } from "yaml";
import { type SkillAccessMode, type SkillExposure, type SkillLane } from "../adapters/adapter.js";
import type { FileSystem, HumanApprovalStage } from "../core/types.js";
import { APPROVAL_STAGES } from "./human-approval.js";

const SKILL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/;
const VALID_LANES = new Set<SkillLane>(["light", "adaptive", "full"]);

export const PROJECT_SKILL_TESTS_REL = "eval/skill-tests.yml";

export type ScaffoldSkillOptions = {
  id: string;
  description?: string;
  exposure?: SkillExposure;
  mode?: SkillAccessMode;
  lanes?: SkillLane[];
  stages?: HumanApprovalStage[];
  paths?: string[];
  allowedTools?: string[];
  maxTokens?: number;
  force?: boolean;
};

export type ScaffoldSkillResult = {
  id: string;
  skillPath: string;
  testSuitePath: string;
  exposure: SkillExposure;
  mode: SkillAccessMode;
  skillContent: string;
};

function titleCaseFromId(id: string): string {
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export function validateSkillScaffoldOptions(options: ScaffoldSkillOptions): {
  id: string;
  description: string;
  exposure: SkillExposure;
  mode: SkillAccessMode;
  lanes: SkillLane[];
  stages: HumanApprovalStage[];
  paths: string[];
  allowedTools: string[];
  maxTokens: number;
} {
  const id = options.id.trim().toLowerCase();
  if (!SKILL_ID_PATTERN.test(id)) {
    throw new Error(
      `Invalid skill id '${options.id}'. Use lowercase kebab-case (2-63 chars: a-z, 0-9, '-').`,
    );
  }
  const exposure: SkillExposure = options.exposure ?? "on-demand";
  if (exposure !== "core" && exposure !== "on-demand") {
    throw new Error(`Invalid exposure '${exposure}'. Expected 'core' or 'on-demand'.`);
  }
  const mode: SkillAccessMode = options.mode ?? "write";
  if (mode !== "read-only" && mode !== "write") {
    throw new Error(`Invalid mode '${mode}'. Expected 'read-only' or 'write'.`);
  }
  const lanes: SkillLane[] =
    options.lanes && options.lanes.length > 0 ? options.lanes : ["adaptive", "full"];
  for (const lane of lanes) {
    if (!VALID_LANES.has(lane)) {
      throw new Error(`Invalid lane '${lane}'. Expected light, adaptive, or full.`);
    }
  }
  const stages: HumanApprovalStage[] = options.stages ?? [];
  for (const stage of stages) {
    if (!(APPROVAL_STAGES as readonly string[]).includes(stage)) {
      throw new Error(`Invalid stage '${stage}'. Expected one of: ${APPROVAL_STAGES.join(", ")}.`);
    }
  }
  const paths = (options.paths ?? []).map((p) => p.trim()).filter(Boolean);
  const allowedTools =
    options.allowedTools && options.allowedTools.length > 0
      ? options.allowedTools.map((t) => t.trim()).filter(Boolean)
      : mode === "read-only"
        ? ["Read", "Grep", "Glob"]
        : ["Read", "Grep", "Glob", "Edit", "Write", "Bash"];
  const maxTokens = options.maxTokens ?? 1200;
  if (!Number.isInteger(maxTokens) || maxTokens < 200 || maxTokens > 8000) {
    throw new Error("--max-tokens must be an integer between 200 and 8000.");
  }

  const humanTitle = titleCaseFromId(id);
  const defaultDesc = `Team workflow skill for ${humanTitle.toLowerCase()} tasks and standards verification.`;
  const description = (options.description?.trim() || defaultDesc).replace(/\r?\n/g, " ");
  if (description.length > 260) {
    throw new Error(
      `Skill description is too long (${description.length} chars; keep <= 260 chars to stay under the 90-token startup index ceiling).`,
    );
  }

  return { id, description, exposure, mode, lanes, stages, paths, allowedTools, maxTokens };
}

/** Render a v1.6-compliant neutral SKILL.md document. */
export function renderScaffoldSkillMarkdown(options: ScaffoldSkillOptions): string {
  const cfg = validateSkillScaffoldOptions(options);
  const title = titleCaseFromId(cfg.id);
  const frontmatter: Record<string, unknown> = {
    name: cfg.id,
    description: cfg.description,
    exposure: cfg.exposure,
    scope: {
      lanes: cfg.lanes,
      ...(cfg.stages.length > 0 ? { stages: cfg.stages } : {}),
      ...(cfg.paths.length > 0 ? { paths: cfg.paths } : {}),
    },
    permissions: {
      mode: cfg.mode,
      allowedTools: cfg.allowedTools,
    },
    limits: {
      maxTokens: cfg.maxTokens,
    },
  };
  const yamlBlock = stringify(frontmatter, { lineWidth: 0 }).trimEnd();
  const modeNote =
    cfg.mode === "read-only"
      ? "Inspect files and report findings only; do not modify repository files."
      : "Apply focused, well-tested edits within the declared scope.";

  return [
    "---",
    yamlBlock,
    "---",
    "",
    `# ${title}`,
    "",
    cfg.description,
    "",
    "## When to use",
    "",
    `- Trigger when working on ${title.toLowerCase()} deliverables${cfg.stages.length ? ` during ${cfg.stages.join(", ")}` : ""}${cfg.paths.length ? ` touching ${cfg.paths.join(", ")}` : ""}.`,
    "",
    "## Workflow",
    "",
    `1. ${modeNote}`,
    "2. Verify acceptance criteria and project conventions before finishing.",
    "3. Summarize changed files or findings concisely with concrete evidence.",
    "",
  ].join("\n");
}

function deriveConcretePathFromGlob(glob: string): string {
  return glob
    .replace(/\*\*\//g, "")
    .replace(/\*\*/g, "sample")
    .replace(/\*/g, "example")
    .replace(/\/$/, "/index.ts");
}

function buildTriggerSuiteEntry(
  cfg: ReturnType<typeof validateSkillScaffoldOptions>,
): Record<string, unknown> {
  const humanWords = cfg.id.replaceAll("-", " ");
  const samplePath = cfg.paths.length > 0 ? deriveConcretePathFromGlob(cfg.paths[0]) : undefined;
  const triggerProbe: Record<string, unknown> = {
    prompt: `Apply ${humanWords} workflow and verify standards`,
    lane: cfg.lanes[0],
    ...(cfg.stages.length > 0 ? { stage: cfg.stages[0] } : {}),
    ...(samplePath ? { paths: [samplePath] } : {}),
  };

  const unrelatedStage = APPROVAL_STAGES.find((stage) => !cfg.stages.includes(stage));
  const negativeProbe: Record<string, unknown> = {
    prompt: "Fix an unrelated typo in quarterly marketing slide deck",
    ...(cfg.stages.length > 0 && unrelatedStage ? { stage: unrelatedStage } : {}),
    ...(cfg.paths.length > 0 ? { paths: ["unrelated-assets/deck.txt"] } : {}),
  };

  return {
    skill: cfg.id,
    shouldTrigger: [triggerProbe],
    shouldNotTrigger: [negativeProbe],
  };
}

/**
 * Scaffold a v1.6-compliant neutral skill at `.aiw/resources/skills/<id>/SKILL.md`
 * and register matching trigger test cases in `.aiw/eval/skill-tests.yml`.
 */
export function scaffoldTeamSkill(
  fs: FileSystem,
  aiw: string,
  options: ScaffoldSkillOptions,
): ScaffoldSkillResult {
  const cfg = validateSkillScaffoldOptions(options);
  const skillRel = `.aiw/resources/skills/${cfg.id}/SKILL.md`;
  const skillFull = join(aiw, "resources", "skills", cfg.id, "SKILL.md");
  if (fs.exists(skillFull) && !options.force) {
    throw new Error(`Skill already exists at ${skillRel}. Pass --force to overwrite it.`);
  }

  const skillContent = renderScaffoldSkillMarkdown(options);
  fs.mkdir(join(aiw, "resources", "skills", cfg.id));
  fs.write(skillFull, skillContent);

  const testSuiteFull = join(aiw, PROJECT_SKILL_TESTS_REL);
  let suites: Record<string, unknown>[] = [];
  if (fs.exists(testSuiteFull)) {
    const doc = parseDocument(fs.read(testSuiteFull));
    if (doc.errors.length === 0) {
      const raw = doc.toJS() as unknown;
      const existing = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).suites)
          ? ((raw as Record<string, unknown>).suites as unknown[])
          : [];
      suites = existing.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          (item as Record<string, unknown>).skill !== cfg.id,
      );
    }
  }
  suites.push(buildTriggerSuiteEntry(cfg));
  fs.mkdir(join(aiw, "eval"));
  fs.write(testSuiteFull, stringify({ schema: 1, suites }, { lineWidth: 0 }));

  return {
    id: cfg.id,
    skillPath: skillRel,
    testSuitePath: `.aiw/${PROJECT_SKILL_TESTS_REL}`,
    exposure: cfg.exposure,
    mode: cfg.mode,
    skillContent,
  };
}
