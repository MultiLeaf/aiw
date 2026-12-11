import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isTarget, type SkillExposure, type SkillLane } from "../adapters/adapter.js";
import {
  APPROVAL_STAGES,
  authorizeRetry,
  effectiveLane,
  processStages,
  serializeApprovalLedger,
} from "../sdd/human-approval.js";
import {
  clearActiveSkillGuard,
  discoverCatalogSkills,
  evaluateSkillToolPermission,
  filterCatalogSkills,
  formatLoadedSkill,
  formatSkillList,
  loadScopedSkill,
  measureSkillIndexOverhead,
  parseHookToolPayload,
  readActiveSkillGuard,
  writeActiveSkillGuard,
  type ActiveSkillGuard,
} from "../sdd/skill-router.js";
import { scaffoldTeamSkill } from "../sdd/skill-scaffolder.js";
import {
  evaluateSkills,
  formatSkillEvalReport,
  formatSkillEvalReportCompact,
  parseSkillTriggerSuitesYaml,
} from "../eval/skill-eval.js";
import { parseLock, resolvePackage, serializeLock } from "../packages/lockfile.js";
import { parseManifest } from "../core/manifest.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import {
  POLICY_DECISIONS,
  parseOrganizationPolicy,
  serializeOrganizationPolicy,
  type PackagePolicySubject,
} from "../packages/organization-policy.js";
import {
  assertKnownPermissions,
  assertPackagePermissions,
  assertPermissions,
  serializePermissionReview,
} from "../packages/package-audit.js";
import { validatePackageContract } from "../packages/package-contract.js";
import {
  checksumPackage,
  checksumPackageSnapshot,
  verifyPackageProvenance,
} from "../packages/package-integrity.js";
import { planPackageUpdate } from "../packages/package-updates.js";
import {
  changeFingerprint,
  isPathApproved,
  parsePolicyApprovals,
  policyApprovalsPath,
  recordPolicyApproval,
} from "../packages/policy-approvals.js";
import {
  applyAutomatedResult,
  changedPaths,
  enforcePolicyGate,
  gitPolicyTracking,
  resolvePolicy,
  type PolicyDecision,
  type PolicyRule,
} from "../packages/policy-gate.js";
import {
  nodePackageSourceLoader,
  requiresExternalNetwork,
  resolveProvider,
} from "../packages/providers.js";
import {
  DEFAULT_CURATED_REGISTRY_URL,
  fetchCuratedRemoteRegistry,
  searchRegistry,
  serializeRegistry,
  validateRemoteRegistryUrl,
} from "../packages/registry.js";
import {
  fetchPrivateRegistryClient,
  parsePrivateRegistries,
  parseTeamPreset,
  serializePrivateRegistries,
  serializeTeamPreset,
} from "../packages/team-configuration.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import {
  executeVercelSkills,
  installVercelSkill,
  nodeCommandExecutor,
} from "../packages/vercel-skills.js";
import {
  containsCredential,
  enforceConfiguredOrganizationPolicy,
  installationRequired,
  parseApprovedPermissions,
  parsePrivateRegistryPackages,
  refreshVercelSkillLocks,
  writeVercelSkillLock,
} from "./shared.js";
import { runBundledUpdate } from "./sync-helpers.js";
import { handleUpdateCommand } from "./update-cmd.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { readActiveWorkflow } from "../sdd/workflow-state.js";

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

async function handleSkills({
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

function handleValidate({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml")))
    return { exitCode: 1, error: "AI Workflow is not installed." };
  parseManifest(fs.read(join(aiw, "manifest.yml")));
  const packageArg = args.find((arg) => arg.startsWith("--package="));
  if (packageArg)
    validatePackageContract(
      fs.read(join(root, packageArg.slice(10))),
      (path) =>
        !fs.exists(join(root, "resources")) ||
        fs.exists(join(root, path)) ||
        fs.exists(join(root, "resources", path)),
    );
  return {
    exitCode: 0,
    output: "Configuration is valid.",
  };
}

function handleResolve({ args, root, aiw, fs, services }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const packageArg = args.find((arg) => arg.startsWith("--package="));
  const sourceArg = args.find((arg) => arg.startsWith("--source="));
  const stageArg = args.find((arg) => arg.startsWith("--stage="));
  if (stageArg) {
    const stage = stageArg.slice(8);
    if (!APPROVAL_STAGES.includes(stage as HumanApprovalStage))
      return {
        exitCode: 1,
        error: `Usage: aiw resolve --stage=<${APPROVAL_STAGES.join("|")}>`,
      };
    const workflowStage = stage as HumanApprovalStage;
    const { ledger: resolveLedger } = readActiveWorkflow(aiw, fs);
    if (!resolveLedger.stages[workflowStage]?.escalated)
      return {
        exitCode: 1,
        error: `Stage ${workflowStage} is not escalated; nothing to resolve.`,
      };
    const resolved = authorizeRetry(resolveLedger, workflowStage, new Date().toISOString());
    fs.write(resolveWorkflowFiles(aiw, fs).ledgerPath, serializeApprovalLedger(resolved));
    return {
      exitCode: 0,
      output: `Human retry authorization recorded for ${workflowStage}: escalation cleared and the rejection count reset. Revise the artifact, then run aiw gate ${workflowStage}.`,
    };
  }
  if (!packageArg && !sourceArg)
    return {
      exitCode: 1,
      error: "Usage: aiw resolve --package=path | --source=source | --stage=workflow-stage",
    };
  const approvedPermissions = parseApprovedPermissions(args);
  if (sourceArg) {
    const source = resolveProvider(sourceArg.slice(9), root);
    const networkPermissions = requiresExternalNetwork(source) ? ["network:external"] : [];
    enforceConfiguredOrganizationPolicy(fs, aiw, {
      ...source,
      permissions: networkPermissions,
    });
    assertPermissions(networkPermissions, approvedPermissions);
  }
  const loaded = sourceArg
    ? (services.packageSources ?? nodePackageSourceLoader).load(sourceArg.slice(9), root)
    : undefined;
  try {
    const manifestPath = packageArg ? resolve(root, packageArg.slice(10)) : undefined;
    const directManifestBytes = loaded ? undefined : fs.readBytes?.(manifestPath!);
    const manifestContent =
      loaded?.manifest ??
      (directManifestBytes
        ? Buffer.from(directManifestBytes).toString("utf8")
        : fs.read(manifestPath!));
    const pkg = validatePackageContract(
      manifestContent,
      loaded ? (path): boolean => fs.exists(join(loaded.root, path)) : undefined,
    );
    const resolved = loaded
      ? {
          ...pkg,
          provider: loaded.provider,
          source: loaded.source,
          provenance: { ...pkg.provenance, source: loaded.source },
        }
      : pkg;
    enforceConfiguredOrganizationPolicy(fs, aiw, resolved);
    assertPackagePermissions(resolved, approvedPermissions);
    const packageRoot = loaded?.root ?? dirname(manifestPath!);
    const manifestBytes = loaded
      ? (loaded.manifestBytes ?? Buffer.from(loaded.manifest, "utf8"))
      : (directManifestBytes ?? Buffer.from(manifestContent, "utf8"));
    const integrity = checksumPackageSnapshot(
      manifestBytes,
      resolved,
      packageRoot,
      fs,
      loaded ? "package.yaml" : basename(manifestPath!),
    );
    const lockPath = join(aiw, "lock.yml");
    const locked = fs.exists(lockPath) ? parseLock(fs.read(lockPath)) : [];
    fs.write(
      lockPath,
      serializeLock([
        ...locked.filter(({ id }) => id !== resolved.id),
        resolvePackage(resolved, integrity),
      ]),
    );
    return { exitCode: 0, output: `Package resolved: ${resolved.id}@${resolved.version}` };
  } finally {
    loaded?.release();
  }
}

function handleAuditPackage({ args, root, fs }: CommandContext): CommandResult {
  const packageArg = args.find((arg) => arg.startsWith("--package="));
  if (!packageArg) return { exitCode: 1, error: "Usage: aiw audit-package --package=path" };
  const pkg = validatePackageContract(fs.read(join(root, packageArg.slice(10))));
  return { exitCode: 0, output: serializePermissionReview(pkg) };
}

function handleOrganizationPolicy({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const fileArg = args.find((arg) => arg.startsWith("--file="));
  if (!fileArg)
    return { exitCode: 1, error: "Usage: aiw organization-policy --file=path [--replace]" };
  const destination = join(aiw, "organization.yml");
  if (fs.exists(destination) && !args.includes("--replace"))
    return {
      exitCode: 1,
      error: "Organization policy already exists. Use --replace to update it explicitly.",
    };
  const policy = parseOrganizationPolicy(fs.read(join(root, fileArg.slice(7))));
  fs.write(destination, serializeOrganizationPolicy(policy));
  return { exitCode: 0, output: `Organization policy configured: ${policy.name}` };
}

function handlePolicyCheck({ args, root, aiw, fs, services }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const policyPath = join(aiw, "organization.yml");
  if (!fs.exists(policyPath))
    return { exitCode: 1, error: "Organization policy is required for the CI policy gate." };
  if (!(services.policyTracking ?? gitPolicyTracking).isTracked(root, policyPath))
    return { exitCode: 1, error: "Organization policy must be tracked by Git." };
  const packageArgs = args.filter((arg) => arg.startsWith("--package="));
  if (!packageArgs.length)
    return { exitCode: 1, error: "Usage: aiw policy-check --package=path [--package=path]" };
  const packages = packageArgs.map((argument) =>
    validatePackageContract(fs.read(join(root, argument.slice(10)))),
  );
  const subjects: PackagePolicySubject[] = packages.map((pkg) => ({
    provider: pkg.provider,
    source: pkg.source,
    permissions: pkg.permissions,
  }));
  const lock = fs.read(join(aiw, "lock.yml"));
  subjects.push(
    ...parseLock(lock).map((locked) => ({
      provider: locked.provider,
      source: locked.source,
      permissions: locked.permissions ?? [],
    })),
  );
  const registriesPath = join(aiw, "registries.yml");
  if (fs.exists(registriesPath))
    subjects.push(
      ...parsePrivateRegistries(fs.read(registriesPath)).registries.map((registry) => ({
        provider: "private-registry",
        source: registry.url,
        permissions: ["network:external"],
      })),
    );
  const policy = parseOrganizationPolicy(fs.read(policyPath));
  subjects.forEach((subject) => assertKnownPermissions(subject.permissions));
  enforcePolicyGate(policy, subjects);
  // REQ-002/004 (workflow abbfcf16): path-rule enforcement and advisory.
  if (policy.rules?.length) {
    const advisoryArg = args.find((arg) => arg.startsWith("--advisory="))?.slice(11);
    if (advisoryArg !== undefined && !POLICY_DECISIONS.includes(advisoryArg as PolicyDecision))
      return {
        exitCode: 1,
        error: `--advisory must be one of: ${POLICY_DECISIONS.join(", ")}`,
      };
    let paths = changedPaths(root);
    if (paths === undefined) {
      // D1 fallback: non-git repositories evaluate the package manifests' declared paths.
      paths = [
        ...new Set(
          packages.flatMap((pkg) =>
            Object.values(pkg.resources).flatMap((resources) =>
              resources.map((resource) => resource.path),
            ),
          ),
        ),
      ].sort();
    }
    if (paths.length === 0) {
      return {
        exitCode: 0,
        output: `Organization policy gate passed: ${policy.name} (${subjects.length} subjects). Advisory: no changed paths were evaluated (no git change and no package file lists).`,
      };
    }
    const fingerprint = changeFingerprint(paths);
    const approvals = fs.exists(policyApprovalsPath(aiw))
      ? parsePolicyApprovals(fs.read(policyApprovalsPath(aiw)))
      : [];
    const rules: PolicyRule[] = policy.rules.map((rule) => ({
      id: rule.id,
      paths: rule.paths,
      decision: rule.decision,
      ...(rule.alwaysRequireHuman ? { alwaysRequireHuman: true } : {}),
    }));
    const denied: string[] = [];
    const unapproved: string[] = [];
    const counts = { allow: 0, "require-approval": 0, "always-require-human": 0, deny: 0 };
    const advisoryDelta: string[] = [];
    for (const path of paths) {
      const resolved = resolvePolicy(rules, path);
      if (!resolved) {
        counts.allow += 1;
        continue;
      }
      counts[resolved.decision] += 1;
      if (resolved.decision === "deny") {
        denied.push(`${path} (rules: ${resolved.matchedRules.join(", ")})`);
      } else if (
        (resolved.decision === "require-approval" ||
          resolved.decision === "always-require-human") &&
        !isPathApproved(approvals, fingerprint, path)
      ) {
        unapproved.push(
          `${path} (${resolved.decision}; rules: ${resolved.matchedRules.join(", ")}; approve with: aiw policy approve --paths=${path})`,
        );
      }
      if (advisoryArg !== undefined) {
        const after = applyAutomatedResult(resolved, advisoryArg as PolicyDecision);
        if (after.decision !== resolved.decision)
          advisoryDelta.push(
            `${path}: ${resolved.decision} → ${after.decision} (advisory only; verdict unchanged)`,
          );
      }
    }
    const summary = `paths: ${paths.length} changed · allow ${counts.allow} · require-approval ${counts["require-approval"]} · always-require-human ${counts["always-require-human"]} · deny ${counts.deny}`;
    if (denied.length || unapproved.length) {
      const lines = [
        ...(denied.length
          ? [
              `Denied paths (deny is not satisfiable by approval):\n${denied.map((p) => `- ${p}`).join("\n")}`,
            ]
          : []),
        ...(unapproved.length
          ? [
              `Paths requiring recorded human approval:\n${unapproved.map((p) => `- ${p}`).join("\n")}`,
            ]
          : []),
      ];
      return {
        exitCode: 1,
        error: `Organization policy gate blocked by path rules (${policy.name}):\n${lines.join("\n")}\n${summary}`,
      };
    }
    return {
      exitCode: 0,
      output: `Organization policy gate passed: ${policy.name} (${subjects.length} subjects). ${summary}.${advisoryDelta.length ? `\nAdvisory (${advisoryArg}):\n${advisoryDelta.map((line) => `- ${line}`).join("\n")}\nDeny and always-require-human decisions are never changed by advisory results.` : ""}`,
    };
  }
  return {
    exitCode: 0,
    output: `Organization policy gate passed: ${policy.name} (${subjects.length} subjects).`,
  };
}

function handlePolicy(ctx: CommandContext): CommandResult {
  const { args, root, aiw, fs } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const action = args[1];
  if (action === "init") {
    return handleOrganizationPolicy({
      ...ctx,
      args: ["organization-policy", ...args.slice(2)],
    });
  }
  if (action === "check") {
    return handlePolicyCheck({ ...ctx, args: ["policy-check", ...args.slice(2)] });
  }
  if (action === "check-tool") {
    const fromHook = args.includes("--from-hook");
    const json = args.includes("--json");
    const skillName = args.find((arg) => arg.startsWith("--skill="))?.slice(8);
    const modeRaw = args.find((arg) => arg.startsWith("--mode="))?.slice(7);
    if (modeRaw && modeRaw !== "read" && modeRaw !== "write") {
      return { exitCode: 1, error: `Invalid --mode value: ${modeRaw} (expected read or write)` };
    }
    let toolName = args.find((arg) => arg.startsWith("--tool="))?.slice(7);
    let targetPath = args.find((arg) => arg.startsWith("--path="))?.slice(7);

    if (fromHook && !toolName) {
      try {
        const stdinText = readFileSync(0, "utf8");
        const parsed = parseHookToolPayload(stdinText);
        if (!parsed) {
          return {
            exitCode: 0,
            output: json
              ? JSON.stringify({ decision: "allow", reason: "No tool payload on stdin." })
              : "allow: no tool payload",
          };
        }
        toolName = parsed.tool;
        targetPath = targetPath ?? parsed.path;
      } catch {
        return {
          exitCode: 0,
          output: json
            ? JSON.stringify({ decision: "allow", reason: "Unable to read hook stdin payload." })
            : "allow: stdin unavailable",
        };
      }
    }

    if (!toolName) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw policy check-tool --tool=<name> [--mode=read|write] [--path=<file>] [--skill=<name>] [--from-hook] [--json]",
      };
    }

    let guard: ActiveSkillGuard | undefined;
    if (skillName) {
      const loaded = loadScopedSkill(fs, aiw, skillName);
      if (!loaded) return { exitCode: 1, error: `Skill not found: ${skillName}` };
      guard = {
        schema: 1,
        skill: loaded.skill.id,
        mode: loaded.skill.permissions?.mode ?? "write",
        ...(loaded.skill.permissions?.allowedTools
          ? { allowedTools: loaded.skill.permissions.allowedTools }
          : {}),
        ...(loaded.skill.permissions?.allowedMcp
          ? { allowedMcp: loaded.skill.permissions.allowedMcp }
          : {}),
        ...(loaded.skill.scope?.paths ? { paths: loaded.skill.scope.paths } : {}),
        loadedAt: "",
      };
    } else {
      guard = readActiveSkillGuard(fs, aiw);
    }

    const result = evaluateSkillToolPermission(guard, {
      tool: toolName,
      ...(modeRaw ? { mode: modeRaw as "read" | "write" } : {}),
      ...(targetPath ? { path: targetPath } : {}),
    });

    if (result.decision === "deny") {
      if (fromHook) {
        return {
          exitCode: 2,
          error: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: result.reason,
            },
          }),
        };
      }
      return {
        exitCode: 1,
        error: json ? JSON.stringify(result, null, 2) : `DENY: ${result.reason}`,
      };
    }
    return {
      exitCode: 0,
      output: json ? JSON.stringify(result, null, 2) : `ALLOW: ${result.reason}`,
    };
  }
  if (action !== "approve")
    return {
      exitCode: 1,
      error:
        "Usage: aiw policy <init|check|approve|check-tool> [--file=path] [--package=path] [--paths=<pattern>]",
    };
  const pathsArg = args.find((arg) => arg.startsWith("--paths="))?.slice(8);
  if (!pathsArg)
    return { exitCode: 1, error: "Usage: aiw policy approve --paths=<pattern>[,<pattern>...]" };
  const patterns = pathsArg
    .split(",")
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  if (!patterns.length)
    return { exitCode: 1, error: "--paths requires at least one non-empty pattern." };
  const paths = changedPaths(root);
  if (paths === undefined || paths.length === 0)
    return {
      exitCode: 1,
      error: "No changed paths to approve: run this in the repository whose change needs approval.",
    };
  const fingerprint = changeFingerprint(paths);
  const path = recordPolicyApproval(fs, aiw, {
    paths: patterns,
    fingerprint,
    approvedAt: new Date().toISOString(),
  });
  return {
    exitCode: 0,
    output: `Human approval recorded for ${patterns.join(", ")} scoped to the current change (${paths.length} path(s), fingerprint ${fingerprint.slice(0, 16)}…). Recorded in ${path}; rerun aiw policy-check to verify.`,
  };
}

function handlePreset({ args, root, aiw, fs }: CommandContext): CommandResult {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const fileArg = args.find((arg) => arg.startsWith("--file="));
  if (!fileArg) return { exitCode: 1, error: "Usage: aiw preset --file=path [--replace]" };
  const destination = join(aiw, "team-preset.yml");
  if (fs.exists(destination) && !args.includes("--replace"))
    return {
      exitCode: 1,
      error: "Team preset already exists. Use --replace to update it explicitly.",
    };
  const preset = parseTeamPreset(fs.read(join(root, fileArg.slice(7))));
  fs.write(destination, serializeTeamPreset(preset));
  return { exitCode: 0, output: `Team preset configured: ${preset.name}` };
}

async function handleLegacyPackageUpdate({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const packageArg = args.find((arg) => arg.startsWith("--package="));
  if (!packageArg) return await runBundledUpdate(args, root, fs, aiw, services);
  const manifestPath = resolve(root, packageArg.slice(10));
  const manifestBytes = fs.readBytes?.(manifestPath);
  const manifestContent = manifestBytes
    ? Buffer.from(manifestBytes).toString("utf8")
    : fs.read(manifestPath);
  const pkg = validatePackageContract(manifestContent);
  enforceConfiguredOrganizationPolicy(fs, aiw, pkg);
  assertPackagePermissions(pkg, parseApprovedPermissions(args));
  const target = args.find((arg) => arg.startsWith("--target="))?.slice(9) ?? "universal";
  if (!isTarget(target)) return { exitCode: 1, error: `Unsupported target: ${target}` };
  const lock = fs.exists(join(aiw, "lock.yml")) ? fs.read(join(aiw, "lock.yml")) : "";
  const lockedPackages = lock ? parseLock(lock) : [];
  const current = lockedPackages.find(({ id }) => id === pkg.id);
  const integrity = checksumPackageSnapshot(
    manifestBytes ?? Buffer.from(manifestContent, "utf8"),
    pkg,
    dirname(manifestPath),
    fs,
    basename(manifestPath),
  );
  if (current?.version === pkg.version && current.integrity !== integrity)
    throw new Error(
      `Package integrity mismatch for ${pkg.id}@${pkg.version}; package bytes changed.`,
    );
  const plan = planPackageUpdate(
    current ? { id: pkg.id, version: current.version } : undefined,
    pkg,
    target,
    new Map(
      lockedPackages.filter(({ id }) => id !== pkg.id).map(({ id, version }) => [id, version]),
    ),
  );
  if (plan.status !== "update")
    return { exitCode: 1, error: plan.reason ?? `Update blocked: ${plan.status}.` };
  const existingPackages = lockedPackages.filter(({ id }) => id !== pkg.id);
  fs.write(
    join(aiw, "lock.yml"),
    serializeLock([...existingPackages, resolvePackage(pkg, integrity)]),
  );
  return { exitCode: 0, output: `Package updated: ${pkg.id}@${pkg.version}` };
}

async function handleUpdate(ctx: CommandContext): Promise<CommandResult> {
  return await handleUpdateCommand(ctx, handleLegacyPackageUpdate);
}

async function handleRegistry({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (args[1] === "configure") {
    if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
    const fileArg = args.find((arg) => arg.startsWith("--file="));
    if (!fileArg)
      return {
        exitCode: 1,
        error: "Usage: aiw registry configure --file=path [--replace]",
      };
    const destination = join(aiw, "registries.yml");
    if (fs.exists(destination) && !args.includes("--replace"))
      return {
        exitCode: 1,
        error:
          "Private registry configuration already exists. Use --replace to update it explicitly.",
      };
    const registries = parsePrivateRegistries(fs.read(join(root, fileArg.slice(7))));
    fs.write(destination, serializePrivateRegistries(registries));
    return {
      exitCode: 0,
      output: `Private registries configured: ${registries.registries.map(({ name }) => name).join(", ")}`,
    };
  }
  const query = args.find((arg) => arg.startsWith("--search="))?.slice(9) ?? "";
  const stacksOnly = args.includes("--stacks");
  const remoteFlag = args.find((arg) => arg === "--remote" || arg.startsWith("--remote="));
  const privateName = args.find((arg) => arg.startsWith("--private="))?.slice(10);
  if (privateName) {
    const configurationPath = join(aiw, "registries.yml");
    if (!fs.exists(configurationPath))
      return { exitCode: 1, error: "Configure private registries first." };
    const configuration = parsePrivateRegistries(fs.read(configurationPath));
    const registry = configuration.registries.find(({ name }) => name === privateName);
    if (!registry) return { exitCode: 1, error: "Unknown private registry." };
    enforceConfiguredOrganizationPolicy(fs, aiw, {
      provider: "private-registry",
      source: registry.url,
      permissions: ["network:external"],
    });
    const token = (services.environment ?? process.env)[registry.tokenEnv];
    if (!token)
      return {
        exitCode: 1,
        error: `Private registry credential is missing from environment variable: ${registry.tokenEnv}`,
      };
    let payload: unknown;
    try {
      payload = await (services.privateRegistries ?? fetchPrivateRegistryClient).search(
        registry,
        query,
        token,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "Private registry request failed.";
      throw new Error(message.split(token).join("[REDACTED]"), { cause: error });
    }
    if (containsCredential(payload, token))
      throw new Error("Private registry response contains sensitive credential data.");
    const packages = parsePrivateRegistryPackages(payload, registry.url).sort((a, b) =>
      `${a.id}@${a.version}`.localeCompare(`${b.id}@${b.version}`),
    );
    packages.forEach((pkg) => assertKnownPermissions(pkg.permissions));
    return { exitCode: 0, output: serializeRegistry(packages) };
  }
  if (remoteFlag) {
    const remoteUrl = remoteFlag.startsWith("--remote=")
      ? remoteFlag.slice(9)
      : DEFAULT_CURATED_REGISTRY_URL;
    validateRemoteRegistryUrl(remoteUrl);
    if (fs.exists(join(aiw, "organization.yml")))
      enforceConfiguredOrganizationPolicy(fs, aiw, {
        provider: "git",
        source: remoteUrl,
        permissions: ["network:external"],
      });
    const index = await fetchCuratedRemoteRegistry(remoteUrl, services.curatedRegistryFetch);
    index.packages.forEach((pkg) => assertKnownPermissions(pkg.permissions));
    return {
      exitCode: 0,
      output: serializeRegistry(searchRegistry(query, { stacksOnly, packages: index.packages })),
    };
  }
  return { exitCode: 0, output: serializeRegistry(searchRegistry(query, { stacksOnly })) };
}

function handleVerifyPackage({ args, root, fs }: CommandContext): CommandResult {
  const packageArg = args.find((arg) => arg.startsWith("--package="));
  const checksumArg = args.find((arg) => arg.startsWith("--checksum="));
  if (!packageArg || !checksumArg)
    return { exitCode: 1, error: "Usage: aiw verify-package --package=path --checksum=sha256" };
  const content = fs.read(join(root, packageArg.slice(10)));
  verifyPackageProvenance(content, { checksum: checksumArg.slice(11) });
  return { exitCode: 0, output: `Package provenance verified: ${checksumPackage(content)}` };
}

async function handlePackage(ctx: CommandContext): Promise<CommandResult> {
  const action = ctx.args[1];
  if (action === "validate") {
    return handleValidate({ ...ctx, args: ["validate", ...ctx.args.slice(2)] });
  }
  if (action === "resolve") {
    return handleResolve({ ...ctx, args: ["resolve", ...ctx.args.slice(2)] });
  }
  if (action === "audit") {
    return handleAuditPackage({ ...ctx, args: ["audit-package", ...ctx.args.slice(2)] });
  }
  if (action === "verify") {
    return handleVerifyPackage({ ...ctx, args: ["verify-package", ...ctx.args.slice(2)] });
  }
  return {
    exitCode: 1,
    error: "Usage: aiw package <validate|resolve|audit|verify> [options]",
  };
}

export const packagesPolicyCommands: Record<string, CommandHandler> = {
  skills: handleSkills,
  package: handlePackage,
  validate: handleValidate,
  resolve: handleResolve,
  policy: handlePolicy,
  preset: handlePreset,
  update: handleUpdate,
  registry: handleRegistry,
};
