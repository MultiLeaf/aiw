import { join } from "node:path";
import type { SkillExposure, SkillLane } from "../adapters/adapter.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import { parseManifest } from "../core/manifest.js";
import {
  evaluateSkills,
  formatSkillEvalReport,
  formatSkillEvalReportCompact,
  parseSkillTriggerSuitesYaml,
} from "../eval/skill-eval.js";
import { parseLock } from "../packages/lockfile.js";
import { assertKnownPermissions } from "../packages/package-audit.js";
import {
  executeVercelSkills,
  installVercelSkill,
  nodeCommandExecutor,
} from "../packages/vercel-skills.js";
import { APPROVAL_STAGES, effectiveLane, processStages } from "../sdd/human-approval.js";
import {
  clearActiveSkillGuard,
  discoverCatalogSkills,
  filterCatalogSkills,
  formatLoadedSkill,
  formatSkillList,
  loadScopedSkill,
  measureSkillIndexOverhead,
  writeActiveSkillGuard,
  type ActiveSkillGuard,
} from "../sdd/skill-router.js";
import { scaffoldTeamSkill } from "../sdd/skill-scaffolder.js";
import { readActiveWorkflow } from "../sdd/workflow-state.js";
import {
  enforceConfiguredOrganizationPolicy,
  installationRequired,
  parseApprovedPermissions,
  refreshVercelSkillLocks,
  writeVercelSkillLock,
} from "./shared.js";
import type { CommandContext } from "./types.js";

function activeWorkflowScopeContext(
  fs: CommandContext["fs"],
  aiw: string,
): { lane?: SkillLane; stage?: HumanApprovalStage } {
  try {
    const active = readActiveWorkflow(aiw, fs);
    const lane = effectiveLane(active.session);
    const stage = processStages(active.ledger).find(
      (candidate) =>
        active.ledger.stages[candidate]?.status !== "approved" &&
        active.ledger.stages[candidate]?.status !== "skipped",
    );
    return {
      lane: lane as SkillLane,
      ...(stage ? { stage } : {}),
    };
  } catch {
    return {};
  }
}

export async function handleSkills({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  const action = args[1];
  if (action === "init") {
    const name = args.slice(2).find((arg) => !arg.startsWith("-"));
    if (!name) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw skills init <name> [--exposure=core|on-demand] [--mode=read-only|write] [--lanes=adaptive,full] [--stages=stage1,stage2] [--paths=glob1,glob2] [--description=text] [--max-tokens=1200] [--force] [--json]",
      };
    }
    const readOpt = (prefix: string): string | undefined =>
      args
        .slice(2)
        .find((arg) => arg.startsWith(prefix))
        ?.slice(prefix.length);
    const csv = (raw: string | undefined): string[] | undefined =>
      raw
        ? raw
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean)
        : undefined;
    const maxTokensRaw = readOpt("--max-tokens=");
    const maxTokens = maxTokensRaw !== undefined ? Number(maxTokensRaw) : undefined;
    try {
      const result = scaffoldTeamSkill(fs, aiw, {
        id: name,
        description: readOpt("--description="),
        exposure: readOpt("--exposure=") as "core" | "on-demand" | undefined,
        mode: readOpt("--mode=") as "read-only" | "write" | undefined,
        lanes: csv(readOpt("--lanes=")) as SkillLane[] | undefined,
        stages: csv(readOpt("--stages=")) as HumanApprovalStage[] | undefined,
        paths: csv(readOpt("--paths=")),
        allowedTools: csv(readOpt("--tools=")),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        force: args.includes("--force"),
      });
      if (args.includes("--json")) {
        return { exitCode: 0, output: JSON.stringify(result, null, 2) };
      }
      return {
        exitCode: 0,
        output: [
          `Scaffolded v1.6 skill '${result.id}' (${result.exposure}, mode=${result.mode}):`,
          `- Skill: ${result.skillPath}`,
          `- Trigger tests: ${result.testSuitePath}`,
          `Verify with: aiw skills test --skill=${result.id} --compact`,
        ].join("\n"),
      };
    } catch (error) {
      return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (action === "list") {
    const stageRaw = args.find((arg) => arg.startsWith("--stage="))?.slice(8);
    if (stageRaw && !(APPROVAL_STAGES as readonly string[]).includes(stageRaw)) {
      return { exitCode: 1, error: `Unknown workflow stage: ${stageRaw}` };
    }
    const laneRaw = args.find((arg) => arg.startsWith("--lane="))?.slice(7);
    if (laneRaw && laneRaw !== "light" && laneRaw !== "adaptive" && laneRaw !== "full") {
      return { exitCode: 1, error: `Unknown lane: ${laneRaw} (expected light, adaptive, or full)` };
    }
    const exposureRaw = args.find((arg) => arg.startsWith("--exposure="))?.slice(11);
    if (
      exposureRaw &&
      exposureRaw !== "core" &&
      exposureRaw !== "on-demand" &&
      exposureRaw !== "all"
    ) {
      return {
        exitCode: 1,
        error: `Unknown exposure: ${exposureRaw} (expected core, on-demand, or all)`,
      };
    }
    const pathArg =
      args.find((arg) => arg.startsWith("--path="))?.slice(7) ??
      args.find((arg) => arg.startsWith("--paths="))?.slice(8);
    const paths = pathArg
      ? pathArg
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const query = args.find((arg) => arg.startsWith("--query="))?.slice(8);
    const installedOnly = args.includes("--installed");
    const compact = args.includes("--compact");
    const json = args.includes("--json");

    const catalog = discoverCatalogSkills(fs, aiw, { includeBundled: !installedOnly });
    const filtered = filterCatalogSkills(catalog, {
      ...(stageRaw ? { stage: stageRaw as HumanApprovalStage } : {}),
      ...(laneRaw ? { lane: laneRaw as SkillLane } : {}),
      ...(paths ? { paths } : {}),
      ...(exposureRaw ? { exposure: exposureRaw as SkillExposure | "all" } : {}),
      ...(query ? { query } : {}),
    });
    const overhead = measureSkillIndexOverhead(catalog);
    if (json) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            overhead,
            skills: filtered.map((item) => ({
              id: item.id,
              name: item.name,
              description: item.description,
              exposure: item.exposure,
              ...(item.scope ? { scope: item.scope } : {}),
              ...(item.permissions ? { permissions: item.permissions } : {}),
              ...(item.limits ? { limits: item.limits } : {}),
              source: item.source,
              path: item.path,
              estimatedTokens: item.estimatedTokens,
            })),
          },
          null,
          2,
        ),
      };
    }
    return {
      exitCode: 0,
      output: formatSkillList(filtered, overhead, compact),
    };
  }

  if (action === "load") {
    const skillFlag = args.find((arg) => arg.startsWith("--skill="))?.slice(8);
    const positional = args.slice(2).find((arg) => !arg.startsWith("-"));
    const skillName = skillFlag ?? positional;
    if (!skillName) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw skills load <name> [--stage=<stage>] [--lane=<lane>] [--path=<file>] [--compact] [--json] [--no-activate]",
      };
    }
    const stageRaw = args.find((arg) => arg.startsWith("--stage="))?.slice(8);
    if (stageRaw && !(APPROVAL_STAGES as readonly string[]).includes(stageRaw)) {
      return { exitCode: 1, error: `Unknown workflow stage: ${stageRaw}` };
    }
    const laneRaw = args.find((arg) => arg.startsWith("--lane="))?.slice(7);
    if (laneRaw && laneRaw !== "light" && laneRaw !== "adaptive" && laneRaw !== "full") {
      return { exitCode: 1, error: `Unknown lane: ${laneRaw} (expected light, adaptive, or full)` };
    }
    const pathArg =
      args.find((arg) => arg.startsWith("--path="))?.slice(7) ??
      args.find((arg) => arg.startsWith("--paths="))?.slice(8);
    const paths = pathArg
      ? pathArg
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined;
    const compact = args.includes("--compact");
    const json = args.includes("--json");
    const noActivate = args.includes("--no-activate");

    const activeCtx = activeWorkflowScopeContext(fs, aiw);
    const loaded = loadScopedSkill(fs, aiw, skillName, {
      lane: (laneRaw as SkillLane | undefined) ?? activeCtx.lane,
      stage: (stageRaw as HumanApprovalStage | undefined) ?? activeCtx.stage,
      ...(paths ? { paths } : {}),
    });
    if (!loaded) {
      const available = discoverCatalogSkills(fs, aiw, { includeBundled: true })
        .map((s) => s.id)
        .join(", ");
      return {
        exitCode: 1,
        error: `Skill not found: ${skillName}. Available skills: ${available}`,
      };
    }

    let guard: ActiveSkillGuard | undefined;
    if (!noActivate && fs.exists(join(aiw, "manifest.yml"))) {
      guard = writeActiveSkillGuard(fs, aiw, loaded.skill);
    }
    if (json) {
      return {
        exitCode: 0,
        output: JSON.stringify(
          {
            skill: {
              id: loaded.skill.id,
              name: loaded.skill.name,
              description: loaded.skill.description,
              exposure: loaded.skill.exposure,
              source: loaded.skill.source,
              path: loaded.skill.path,
              scope: loaded.skill.scope,
              permissions: loaded.skill.permissions,
              limits: loaded.skill.limits,
              estimatedTokens: loaded.skill.estimatedTokens,
            },
            withinBudget: loaded.withinBudget,
            scopeWarnings: loaded.scopeWarnings,
            permissionSummary: loaded.permissionSummary,
            activatedGuard: Boolean(guard),
            body: loaded.skill.body,
          },
          null,
          2,
        ),
      };
    }
    return { exitCode: 0, output: formatLoadedSkill(loaded, compact) };
  }

  if (action === "clear") {
    const cleared = clearActiveSkillGuard(fs, aiw);
    return {
      exitCode: 0,
      output: cleared
        ? "Cleared active scoped skill guardrail."
        : "No active scoped skill guardrail was set.",
    };
  }

  if (action === "test") {
    const positional = args.slice(2).find((arg) => !arg.startsWith("-"));
    const skillFlag = args.find((arg) => arg.startsWith("--skill="))?.slice(8);
    const skillFilter = skillFlag ?? positional;
    const casesPath = args.find((arg) => arg.startsWith("--cases="))?.slice(8);
    const installedOnly = args.includes("--installed");
    const compact = args.includes("--compact");
    const json = args.includes("--json");

    let customSuites;
    if (casesPath) {
      const resolvedCases = join(root, casesPath);
      if (!fs.exists(resolvedCases)) {
        return { exitCode: 1, error: `Skill test cases file not found: ${casesPath}` };
      }
      try {
        customSuites = parseSkillTriggerSuitesYaml(fs.read(resolvedCases));
      } catch (error) {
        return { exitCode: 1, error: error instanceof Error ? error.message : String(error) };
      }
    }

    const report = evaluateSkills(fs, aiw, {
      ...(skillFilter ? { skillFilter } : {}),
      includeBundled: !installedOnly,
      ...(customSuites ? { customSuites } : {}),
    });

    if (skillFilter && report.skillsChecked === 0) {
      return { exitCode: 1, error: `Skill not found for testing: ${skillFilter}` };
    }

    const output = json
      ? JSON.stringify(report, null, 2)
      : compact
        ? formatSkillEvalReportCompact(report)
        : formatSkillEvalReport(report);

    return report.passed
      ? { exitCode: 0, output }
      : {
          exitCode: 1,
          output,
          error: `Skills evaluation failed (${report.skillsFailed} skill(s), ${report.triggers.failed} trigger(s)).`,
        };
  }

  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const executor = services.externalSkills ?? nodeCommandExecutor;
  const approvedPermissions = parseApprovedPermissions(args);
  assertKnownPermissions(approvedPermissions);
  if (action === "search") {
    const query = args.find((arg) => arg.startsWith("--query="))?.slice(8) ?? "";
    return {
      exitCode: 0,
      output: await executeVercelSkills(executor, { command: "find", skill: query }),
    };
  }
  const source = args.find((arg) => arg.startsWith("--source="))?.slice(9);
  const skill = args.find((arg) => arg.startsWith("--skill="))?.slice(8);
  if (action === "inspect") {
    if (!source)
      return { exitCode: 1, error: "Usage: aiw skills inspect --source=owner/repository" };
    return {
      exitCode: 0,
      output: await executeVercelSkills(executor, { command: "inspect", source }),
    };
  }
  if (action === "install") {
    if (!source || !skill)
      return {
        exitCode: 1,
        error:
          "Usage: aiw skills install --source=owner/repository --skill=name --allow=network:external",
      };
    if (!approvedPermissions.includes("network:external"))
      return { exitCode: 1, error: "Package permissions require approval: network:external" };
    enforceConfiguredOrganizationPolicy(fs, aiw, {
      provider: "vercel-skills",
      source,
      permissions: ["network:external"],
    });
    const target = parseManifest(fs.read(join(aiw, "manifest.yml"))).target.active;
    const output = await installVercelSkill(executor, source, skill, target);
    writeVercelSkillLock(fs, root, aiw, source, skill);
    return { exitCode: 0, output };
  }
  if (action === "check" || action === "update") {
    if (!approvedPermissions.includes("network:external"))
      return { exitCode: 1, error: "Package permissions require approval: network:external" };
    const lockPath = join(aiw, "lock.yml");
    if (fs.exists(lockPath)) {
      parseLock(fs.read(lockPath))
        .filter(({ provider }) => provider === "vercel-skills")
        .forEach((locked) =>
          enforceConfiguredOrganizationPolicy(fs, aiw, {
            ...locked,
            permissions: [...new Set([...(locked.permissions ?? []), "network:external"])],
          }),
        );
    }
    const output = await executeVercelSkills(executor, { command: action });
    if (action === "update") refreshVercelSkillLocks(fs, root, aiw);
    return { exitCode: 0, output };
  }
  return {
    exitCode: 1,
    error:
      "Usage: aiw skills <init|list|load|clear|test|search|inspect|install|check|update> [options]",
  };
}
