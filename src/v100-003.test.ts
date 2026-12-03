import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadAllStackPackResources,
  loadBundledResources,
  loadStackPackResources,
} from "./bundled-resources.js";
import { nodeFileSystem } from "./files.js";
import { validatePackageContract } from "./package-contract.js";
import { checksumPackage } from "./package-integrity.js";
import { recommendCapabilities } from "./recommendations.js";
import {
  CURATED_REGISTRY_INDEX,
  DEFAULT_CURATED_REGISTRY_URL,
  STACK_PACK_IDS,
  fetchCuratedRemoteRegistry,
  findStackPack,
  listStackPacks,
  validateRemoteRegistryUrl,
} from "./registry.js";
import { TARGETS } from "./types.js";
import { runCommand } from "./workflow.js";

const EXTRACTED_RESOURCE_KEYS = [
  "skills/nestjs-development",
  "agents/nestjs-engineer",
  "skills/prisma-data-access",
  "agents/prisma-engineer",
  "rules/data-access-policy",
  "skills/vite-frontend",
  "skills/python-development",
  "agents/python-engineer",
  "skills/go-development",
  "agents/go-engineer",
];

describe("V100-003 curated stack packs registry", () => {
  it("keeps core bundled resources stack-agnostic and separates all 5 optional stack packs", () => {
    const coreKeys = new Set(
      loadBundledResources("codex").map((resource) => `${resource.type}/${resource.id}`),
    );
    for (const extracted of EXTRACTED_RESOURCE_KEYS) expect(coreKeys.has(extracted)).toBe(false);

    const packs = listStackPacks();
    expect(packs.map((pack) => pack.id)).toEqual([...STACK_PACK_IDS]);

    for (const pack of packs) {
      expect(pack.packPath).toBeTruthy();
      expect(pack.remoteUrl).toMatch(/^https:\/\/raw\.githubusercontent\.com\/MultiLeaf\/aiw\//);
      expect(pack.permissions).toContain("network:external");

      const manifestPath = resolve(pack.packPath!);
      expect(existsSync(manifestPath)).toBe(true);
      const manifestContent = readFileSync(manifestPath, "utf8");
      expect(checksumPackage(manifestContent)).toBe(pack.checksum);

      const packDir = dirname(manifestPath);
      const contract = validatePackageContract(manifestContent, (relPath) =>
        existsSync(join(packDir, relPath)),
      );
      expect(contract.id).toBe(pack.id);
      expect(contract.version).toBe(pack.version);
    }
  });

  it.each(TARGETS)("renders all 5 curated stack packs cleanly for target %s", (target) => {
    const allPackResources = loadAllStackPackResources(target);
    const keys = allPackResources.map((r) => `${r.type}/${r.id}`);
    expect(keys).toEqual(expect.arrayContaining(EXTRACTED_RESOURCE_KEYS));
    for (const resource of allPackResources) {
      expect(resource.path.length).toBeGreaterThan(0);
      expect(resource.content.trim().length).toBeGreaterThan(0);
    }
    expect(loadStackPackResources("nestjs", target).map((r) => r.id)).toEqual([
      "nestjs-development",
      "nestjs-engineer",
    ]);
    expect(findStackPack("prisma")?.id).toBe("multileaf/pack-prisma");
  });

  it("annotates stack capability recommendations with their curated stack pack id", () => {
    const recs = recommendCapabilities({
      schema: 1,
      status: "scanned",
      runtime: { languages: ["typescript", "python", "go"] },
      frameworks: ["nestjs", "prisma", "vite"],
      packageManager: "npm",
      quality: {},
      ci: [],
      facts: [],
    });
    const byId = new Map(recs.map((rec) => [rec.id, rec]));
    expect(byId.get("nestjs-backend")?.pack).toBe("multileaf/pack-nestjs");
    expect(byId.get("prisma-data-access")?.pack).toBe("multileaf/pack-prisma");
    expect(byId.get("vite-frontend")?.pack).toBe("multileaf/pack-vite");
    expect(byId.get("python-development")?.pack).toBe("multileaf/pack-python");
    expect(byId.get("go-development")?.pack).toBe("multileaf/pack-go");
  });

  it("lists stack packs and fetches the curated remote registry over HTTPS via CLI", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "aiw-v100-003-"));
    const stacksRes = await runCommand(["registry", "--stacks"], cwd, nodeFileSystem);
    expect(stacksRes.exitCode).toBe(0);
    for (const id of STACK_PACK_IDS) expect(stacksRes.output).toContain(id);
    expect(stacksRes.output).not.toContain("multileaf/aiw-self-hosting");
    expect(stacksRes.output).not.toContain("vercel/react-best-practices");

    const prismaSearch = await runCommand(["registry", "--search=prisma"], cwd, nodeFileSystem);
    expect(prismaSearch.exitCode).toBe(0);
    expect(prismaSearch.output).toContain("multileaf/pack-prisma@1.0.0 [git] (stack:prisma)");

    let requestedUrl = "";
    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      requestedUrl = String(input);
      return new Response(JSON.stringify(CURATED_REGISTRY_INDEX), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const remoteRes = await runCommand(["registry", "--remote", "--stacks"], cwd, nodeFileSystem, {
      curatedRegistryFetch: fakeFetch,
    });
    expect(remoteRes.exitCode).toBe(0);
    expect(requestedUrl).toBe(DEFAULT_CURATED_REGISTRY_URL);
    expect(remoteRes.output).toContain("multileaf/pack-go@1.0.0 [git] (stack:go)");

    expect(() => validateRemoteRegistryUrl("http://insecure.example/index.json")).toThrow(/HTTPS/i);
    const parsedRemote = await fetchCuratedRemoteRegistry(DEFAULT_CURATED_REGISTRY_URL, fakeFetch);
    expect(parsedRemote.schema).toBe(1);
    expect(parsedRemote.packages.length).toBe(CURATED_REGISTRY_INDEX.packages.length);
  });

  it("syncs a selected curated stack pack cleanly into a target project", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "aiw-v100-003-sync-"));
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        name: "prisma-demo",
        dependencies: { "@prisma/client": "^5.0.0" },
        devDependencies: { prisma: "^5.0.0" },
      }),
    );
    expect((await runCommand(["install", "--target=claude"], cwd, nodeFileSystem)).exitCode).toBe(
      0,
    );
    expect((await runCommand(["scan"], cwd, nodeFileSystem)).exitCode).toBe(0);
    expect(
      (await runCommand(["recommend", "--select=prisma-data-access"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);
    const preview = await runCommand(["sync", "--preview"], cwd, nodeFileSystem);
    expect(preview.exitCode).toBe(0);
    const { fingerprint } = JSON.parse(preview.output!) as { fingerprint: string };
    const applied = await runCommand(
      ["sync", `--approve-plan=${fingerprint}`],
      cwd,
      nodeFileSystem,
    );
    expect(applied.exitCode).toBe(0);
    expect(existsSync(join(cwd, ".claude/skills/prisma-data-access/SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/agents/prisma-engineer.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/rules/data-access-policy.md"))).toBe(true);
  });
});
