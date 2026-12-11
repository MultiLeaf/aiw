import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandResult } from "../core/types.js";
import { parseLock } from "../packages/lockfile.js";
import {
  POLICY_DECISIONS,
  parseOrganizationPolicy,
  serializeOrganizationPolicy,
  type PackagePolicySubject,
} from "../packages/organization-policy.js";
import { assertKnownPermissions } from "../packages/package-audit.js";
import { validatePackageContract } from "../packages/package-contract.js";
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
  parsePrivateRegistries,
  parseTeamPreset,
  serializeTeamPreset,
} from "../packages/team-configuration.js";
import {
  evaluateSkillToolPermission,
  loadScopedSkill,
  parseHookToolPayload,
  readActiveSkillGuard,
  type ActiveSkillGuard,
} from "../sdd/skill-router.js";
import { installationRequired } from "./shared.js";
import type { CommandContext } from "./types.js";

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

export function handlePolicy(ctx: CommandContext): CommandResult {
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

export function handlePreset({ args, root, aiw, fs }: CommandContext): CommandResult {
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
