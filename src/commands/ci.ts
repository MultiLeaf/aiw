import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import {
  buildCiWorkflowPlan,
  DEFAULT_CI_WORKFLOW_PATH,
  parseNodeVersionsOption,
} from "../intelligence/ci-init.js";
import { assertSafeProjectPath } from "../core/files.js";
import { parseProjectProfile, profileProject } from "../intelligence/profile.js";
import type { CommandResult } from "../core/types.js";
import { installationRequired } from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";

const CI_USAGE =
  "Usage: aiw ci init [--out=.github/workflows/ai-workflow-ci.yml] [--node=20,22,24] [--with-policy|--no-policy] [--with-verify] [--with-skills-test|--no-skills-test] [--dry-run] [--force] [--json]";

function validateWorkflowOutputPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\u0000") || isAbsolute(trimmed)) return undefined;
  const normalized = normalize(trimmed).split(sep).join("/");
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    !/\.ya?ml$/i.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

async function handleCi(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const action = args[1];
  if (action !== "init") {
    return { exitCode: 1, error: CI_USAGE };
  }
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();

  let outPath = DEFAULT_CI_WORKFLOW_PATH;
  let nodeVersions: number[] | undefined;
  let includePolicy: boolean | undefined;
  let includeVerify = false;
  let includeSkillsTest: boolean | undefined;
  let dryRun = false;
  let force = false;
  let jsonOutput = false;

  for (const arg of args.slice(2)) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--with-policy") {
      if (includePolicy === false) return { exitCode: 1, error: CI_USAGE };
      includePolicy = true;
    } else if (arg === "--no-policy") {
      if (includePolicy === true) return { exitCode: 1, error: CI_USAGE };
      includePolicy = false;
    } else if (arg === "--with-verify") {
      includeVerify = true;
    } else if (arg === "--with-skills-test") {
      if (includeSkillsTest === false) return { exitCode: 1, error: CI_USAGE };
      includeSkillsTest = true;
    } else if (arg === "--no-skills-test") {
      if (includeSkillsTest === true) return { exitCode: 1, error: CI_USAGE };
      includeSkillsTest = false;
    } else if (arg.startsWith("--out=")) {
      const candidate = validateWorkflowOutputPath(arg.slice("--out=".length));
      if (!candidate) {
        return {
          exitCode: 1,
          error: "Output path must be a project-relative .yml or .yaml file.",
        };
      }
      outPath = candidate;
    } else if (arg.startsWith("--node=")) {
      const parsed = parseNodeVersionsOption(arg.slice("--node=".length));
      if (!parsed) {
        return {
          exitCode: 1,
          error:
            "Node versions must be comma-separated integers between 20 and 30 (for example --node=20,22,24).",
        };
      }
      nodeVersions = parsed;
    } else {
      return { exitCode: 1, error: CI_USAGE };
    }
  }

  const destination = join(root, outPath);
  assertSafeProjectPath(fs, root, destination);
  if (!dryRun && !force && fs.exists(destination)) {
    return {
      exitCode: 1,
      error: `CI workflow already exists at ${outPath}. Re-run with --force to overwrite or choose another path with --out=...`,
    };
  }

  const profilePath = join(aiw, "profile.yml");
  const persistedProfile = fs.exists(profilePath) ? fs.read(profilePath) : "";
  const profile = /^status:\s*scanned$/m.test(persistedProfile)
    ? parseProjectProfile(persistedProfile)
    : await (services.profiler?.profile(root) ?? profileProject(root));

  const plan = buildCiWorkflowPlan(root, aiw, fs, profile, {
    outPath,
    nodeVersions,
    includePolicy,
    includeVerify,
    includeSkillsTest,
  });

  if (!dryRun) {
    fs.mkdir(dirname(destination));
    fs.write(destination, plan.yaml);
  }

  if (jsonOutput) {
    return {
      exitCode: 0,
      output: JSON.stringify({ ...plan, written: !dryRun, dryRun }, null, 2),
    };
  }

  if (dryRun) {
    return {
      exitCode: 0,
      output: `Dry-run: would write ${plan.path} (${plan.commands.length} step(s)).\n\n${plan.yaml}`,
    };
  }

  return {
    exitCode: 0,
    output: [
      `Scaffolded GitHub Actions workflow: ${plan.path}`,
      `Node versions: ${plan.nodeVersions.join(", ")} · Package manager: ${plan.packageManager}`,
      `Steps: ${plan.commands.map((step) => step.name).join(", ")}`,
    ].join("\n"),
  };
}

export const ciCommands: Record<string, CommandHandler> = {
  ci: handleCi,
};
