import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadAllStackPackResources,
  loadBundledResources,
  loadStackPackResources,
} from "./bundled-resources.js";
import { validatePackageContract } from "./package-contract.js";
import { checksumPackage } from "./package-integrity.js";
import { recommendCapabilities } from "../intelligence/recommendations.js";
import {
  CURATED_REGISTRY,
  CURATED_REGISTRY_INDEX,
  DEFAULT_CURATED_REGISTRY_URL,
  STACK_PACK_IDS,
  fetchCuratedRemoteRegistry,
  findStackPack,
  listStackPacks,
  searchRegistry,
  serializeRegistry,
  validateRemoteRegistryUrl,
} from "./registry.js";
import { TARGETS } from "../core/types.js";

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

describe("curated package registry", () => {
  it("contains versioned entries with provider and permissions", () => {
    expect(CURATED_REGISTRY.every((pkg) => pkg.id && pkg.version && pkg.provider)).toBe(true);
    expect(searchRegistry("vercel")[0]?.permissions).toContain("network:external");
  });

  it("searches deterministically and serializes readable results", () => {
    expect(searchRegistry("react").map((pkg) => pkg.id)).toEqual(["vercel/react-best-practices"]);
    expect(serializeRegistry(searchRegistry("core"))).toContain(
      "multileaf/aiw-self-hosting@0.1.0 [local] permissions: none",
    );
  });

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
      runtime: { languages: ["typescript", "python", "go"] },
      frameworks: ["nestjs", "prisma", "vite"],
      packageManager: "npm",
      quality: {},
      ci: [],
      workspaces: [],
      facts: [],
    });
    const byId = new Map(recs.map((rec) => [rec.id, rec]));
    expect(byId.get("nestjs-backend")?.pack).toBe("multileaf/pack-nestjs");
    expect(byId.get("prisma-data-access")?.pack).toBe("multileaf/pack-prisma");
    expect(byId.get("vite-frontend")?.pack).toBe("multileaf/pack-vite");
    expect(byId.get("python-development")?.pack).toBe("multileaf/pack-python");
    expect(byId.get("go-development")?.pack).toBe("multileaf/pack-go");
  });

  it("enforces HTTPS remote registry URLs and parses remote index payloads", async () => {
    expect(() => validateRemoteRegistryUrl("http://insecure.example/index.json")).toThrow(/HTTPS/i);
    const fakeFetch = (async (): Promise<Response> =>
      new Response(JSON.stringify(CURATED_REGISTRY_INDEX), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const parsedRemote = await fetchCuratedRemoteRegistry(DEFAULT_CURATED_REGISTRY_URL, fakeFetch);
    expect(parsedRemote.schema).toBe(1);
    expect(parsedRemote.packages.length).toBe(CURATED_REGISTRY_INDEX.packages.length);
  });
});
