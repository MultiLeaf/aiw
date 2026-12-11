import { basename, dirname, join, resolve } from "node:path";
import { isTarget } from "../adapters/adapter.js";
import { parseManifest } from "../core/manifest.js";
import type { CommandResult, HumanApprovalStage } from "../core/types.js";
import { parseLock, resolvePackage, serializeLock } from "../packages/lockfile.js";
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
  serializePrivateRegistries,
} from "../packages/team-configuration.js";
import { APPROVAL_STAGES, authorizeRetry, serializeApprovalLedger } from "../sdd/human-approval.js";
import { resolveWorkflowFiles } from "../sdd/workflow-scope.js";
import { readActiveWorkflow } from "../sdd/workflow-state.js";
import { handlePolicy, handlePreset } from "./policy-cmd.js";
import {
  containsCredential,
  enforceConfiguredOrganizationPolicy,
  installationRequired,
  parseApprovedPermissions,
  parsePrivateRegistryPackages,
} from "./shared.js";
import { handleSkills } from "./skills-cmd.js";
import { runBundledUpdate } from "./sync-helpers.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { handleUpdateCommand } from "./update-cmd.js";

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
