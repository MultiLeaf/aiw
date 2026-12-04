import { join } from "node:path";
import { assertKnownPermissions, assertPermissions } from "../packages/package-audit.js";
import {
  DEFAULT_CURATED_REGISTRY_URL,
  installCuratedPack,
  listInstalledPacks,
  removeInstalledPack,
  resolvePackDescriptor,
  updateInstalledPacks,
  type InstalledPackInfo,
} from "../packages/pack-manager.js";
import { validateRemoteRegistryUrl } from "../packages/registry.js";
import type { CommandResult } from "../core/types.js";
import {
  enforceConfiguredOrganizationPolicy,
  installationRequired,
  parseApprovedPermissions,
} from "./shared.js";
import type { CommandContext, CommandHandler } from "./types.js";

const PACK_USAGE =
  "Usage: aiw pack <list|install|update|remove> [stack|pack-id] [--remote[=url]] [--allow=network:external] [--json]";

function parseRemoteOption(args: string[]): string | undefined {
  const flag = args.find((arg) => arg === "--remote" || arg.startsWith("--remote="));
  if (!flag) return undefined;
  return flag.startsWith("--remote=")
    ? flag.slice("--remote=".length)
    : DEFAULT_CURATED_REGISTRY_URL;
}

function positionalArg(args: string[]): string | undefined {
  return args.slice(2).find((arg) => !arg.startsWith("-"));
}

function formatPackList(packs: readonly InstalledPackInfo[]): string {
  if (packs.length === 0) {
    return "No stack packs installed in .aiw/packs/. Run `aiw registry --stacks` to browse curated packs, then `aiw pack install <stack>`.";
  }
  return packs
    .map((pack) => {
      const resourceCounts = Object.entries(pack.resources)
        .filter(([, ids]) => ids.length > 0)
        .map(([type, ids]) => `${type}: ${ids.join(", ")}`)
        .join(" · ");
      return `${pack.id}@${pack.version} (slug: ${pack.slug}) [${pack.provider}] ${pack.integrity ? `${pack.integrity.slice(0, 19)}…` : "unlocked"}\n  ${resourceCounts}`;
    })
    .join("\n");
}

async function handlePack(ctx: CommandContext): Promise<CommandResult> {
  const { args, aiw, fs, services } = ctx;
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();

  const action = args[1];
  const jsonOutput = args.includes("--json");
  const remoteUrl = parseRemoteOption(args);
  const approvedPermissions = parseApprovedPermissions(args);
  assertKnownPermissions(approvedPermissions);

  if (action === "list") {
    const installed = listInstalledPacks(fs, aiw);
    return {
      exitCode: 0,
      output: jsonOutput ? JSON.stringify(installed, null, 2) : formatPackList(installed),
    };
  }

  if (action === "install") {
    const target = positionalArg(args);
    if (!target) {
      return {
        exitCode: 1,
        error:
          "Usage: aiw pack install <stack|pack-id> [--remote[=url]] [--allow=network:external]",
      };
    }
    if (remoteUrl) {
      validateRemoteRegistryUrl(remoteUrl);
      assertPermissions(["network:external"], approvedPermissions);
      if (fs.exists(join(aiw, "organization.yml"))) {
        enforceConfiguredOrganizationPolicy(fs, aiw, {
          provider: "git",
          source: remoteUrl,
          permissions: ["network:external"],
        });
      }
    }
    const { pack } = await resolvePackDescriptor(target, {
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(services.curatedRegistryFetch ? { fetchImpl: services.curatedRegistryFetch } : {}),
    });
    const useRemote = Boolean(remoteUrl || !pack.packPath);
    if (useRemote) {
      assertPermissions(["network:external"], approvedPermissions);
      if (fs.exists(join(aiw, "organization.yml"))) {
        enforceConfiguredOrganizationPolicy(fs, aiw, {
          provider: pack.provider,
          source: pack.remoteUrl ?? pack.source,
          permissions: ["network:external"],
        });
      }
    }
    const installed = await installCuratedPack(fs, aiw, pack, {
      useRemote,
      ...(services.curatedRegistryFetch ? { fetchImpl: services.curatedRegistryFetch } : {}),
    });
    return {
      exitCode: 0,
      output: jsonOutput
        ? JSON.stringify(installed, null, 2)
        : `Installed stack pack ${installed.id}@${installed.version} into .aiw/packs/${installed.slug}/ (${installed.filesWritten} file(s), ${installed.remote ? "remote verified" : "curated local"}, integrity ${installed.integrity.slice(0, 19)}…).`,
    };
  }

  if (action === "update") {
    const target = positionalArg(args);
    if (remoteUrl) {
      validateRemoteRegistryUrl(remoteUrl);
      assertPermissions(["network:external"], approvedPermissions);
      if (fs.exists(join(aiw, "organization.yml"))) {
        enforceConfiguredOrganizationPolicy(fs, aiw, {
          provider: "git",
          source: remoteUrl,
          permissions: ["network:external"],
        });
      }
    }
    const updates = await updateInstalledPacks(fs, aiw, {
      ...(target ? { targetPack: target } : {}),
      ...(remoteUrl ? { remoteUrl } : {}),
      ...(services.curatedRegistryFetch ? { fetchImpl: services.curatedRegistryFetch } : {}),
    });
    if (jsonOutput) return { exitCode: 0, output: JSON.stringify(updates, null, 2) };
    if (updates.length === 0) return { exitCode: 0, output: "No stack packs installed to update." };
    return {
      exitCode: 0,
      output: updates
        .map(
          (entry) =>
            `${entry.id}@${entry.version} (${entry.status}, integrity ${entry.integrity.slice(0, 19)}…)`,
        )
        .join("\n"),
    };
  }

  if (action === "remove") {
    const target = positionalArg(args);
    if (!target) return { exitCode: 1, error: "Usage: aiw pack remove <stack|pack-id>" };
    const removed = removeInstalledPack(fs, aiw, target);
    return {
      exitCode: 0,
      output: jsonOutput
        ? JSON.stringify(removed, null, 2)
        : `Removed stack pack ${removed.id}@${removed.version} from .aiw/packs/${removed.slug}/ and updated .aiw/lock.yml.`,
    };
  }

  return { exitCode: 1, error: PACK_USAGE };
}

export const packCommands: Record<string, CommandHandler> = {
  pack: handlePack,
};
