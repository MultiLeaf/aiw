import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import { parseLock } from "../../../src/packages/lockfile.js";
import { checksumPackage } from "../../../src/packages/package-integrity.js";
import { DEFAULT_CURATED_REGISTRY_URL } from "../../../src/packages/registry.js";
import { runCommand } from "../../../src/workflow.js";

function createProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), "aiw-v120-001-"));
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "pack-demo" }));
  return cwd;
}

describe("aiw pack <install|list|update|remove>", () => {
  it("installs, lists, updates, and removes a curated local stack pack with lockfile integrity", async () => {
    const cwd = createProject();
    expect(
      (await runCommand(["install", "--target=claude", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);

    // Initially empty
    const emptyList = await runCommand(["pack", "list", "--json"], cwd, nodeFileSystem);
    expect(emptyList.exitCode).toBe(0);
    expect(JSON.parse(emptyList.output!)).toEqual([]);

    // Install curated prisma stack pack
    const installed = await runCommand(
      ["pack", "install", "prisma", "--json"],
      cwd,
      nodeFileSystem,
    );
    expect(installed.exitCode, installed.error).toBe(0);
    const installData = JSON.parse(installed.output!) as {
      id: string;
      slug: string;
      version: string;
      remote: boolean;
      integrity: string;
      filesWritten: number;
    };
    expect(installData.id).toBe("multileaf/pack-prisma");
    expect(installData.slug).toBe("prisma");
    expect(installData.remote).toBe(false);
    expect(installData.integrity).toMatch(/^sha256-[a-f0-9]{64}$/);
    expect(installData.filesWritten).toBe(4); // package.yaml + 1 skill + 1 agent + 1 rule
    expect(existsSync(join(cwd, ".aiw/packs/prisma/package.yaml"))).toBe(true);
    expect(existsSync(join(cwd, ".aiw/packs/prisma/rules/data-access-policy.md"))).toBe(true);

    // Pinned in .aiw/lock.yml
    const locked = parseLock(readFileSync(join(cwd, ".aiw/lock.yml"), "utf8"));
    expect(locked.find((p) => p.id === "multileaf/pack-prisma")?.integrity).toBe(
      installData.integrity,
    );

    // List reports installed pack
    const listed = await runCommand(["pack", "list", "--json"], cwd, nodeFileSystem);
    expect(listed.exitCode).toBe(0);
    const listData = JSON.parse(listed.output!) as { id: string; slug: string }[];
    expect(listData.map((p) => p.id)).toEqual(["multileaf/pack-prisma"]);

    // Update reports up-to-date
    const updated = await runCommand(["pack", "update", "--json"], cwd, nodeFileSystem);
    expect(updated.exitCode, updated.error).toBe(0);
    expect(JSON.parse(updated.output!)[0]?.status).toBe("up-to-date");

    // Remove deletes cache directory and lock entry
    const removed = await runCommand(["pack", "remove", "prisma"], cwd, nodeFileSystem);
    expect(removed.exitCode, removed.error).toBe(0);
    expect(existsSync(join(cwd, ".aiw/packs/prisma"))).toBe(false);
    expect(parseLock(readFileSync(join(cwd, ".aiw/lock.yml"), "utf8"))).toEqual([]);
  });

  it("downloads, SHA-256 verifies, updates, and renders a brand-new remote stack pack not bundled in npm", async () => {
    const cwd = createProject();
    expect(
      (await runCommand(["install", "--target=claude", "--non-interactive"], cwd, nodeFileSystem))
        .exitCode,
    ).toBe(0);

    let remoteVersion = "1.0.0";
    let tamperManifest = false;
    const buildRustManifest = (version: string): string =>
      [
        "schema: 1",
        "id: multileaf/pack-rust",
        `version: ${version}`,
        "description: Optional Rust workflow pack (Cargo, clippy, and ownership guidance).",
        "language: en",
        "provider: git",
        "source: https://github.com/MultiLeaf/aiw.git",
        "dependencies: []",
        "permissions: []",
        "provenance:",
        "  source: https://github.com/MultiLeaf/aiw.git#registry/packs/rust",
        "targets: [codex, claude, cursor, gemini, antigravity, copilot, universal]",
        "resources:",
        "  skills:",
        `    - { id: rust-development, version: ${version}, path: skills/rust-development.md }`,
        "  rules: []",
        "  agents: []",
        "  hooks: []",
        "  templates: []",
        "",
      ].join("\n");

    const rustSkillV1 =
      "---\nname: rust-development\ndescription: Cargo and clippy workflow guidance.\n---\n\n# Rust Development v1\n";
    const rustSkillV2 =
      "---\nname: rust-development\ndescription: Cargo and clippy workflow guidance.\n---\n\n# Rust Development v2\n";

    const fakeFetch = (async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      const manifest = buildRustManifest(remoteVersion);
      const expectedChecksum = checksumPackage(manifest);
      if (url === DEFAULT_CURATED_REGISTRY_URL) {
        return new Response(
          JSON.stringify({
            schema: 1,
            registryUrl: DEFAULT_CURATED_REGISTRY_URL,
            packages: [
              {
                id: "multileaf/pack-rust",
                version: remoteVersion,
                stack: "rust",
                description: "Optional Rust workflow pack.",
                provider: "git",
                source: "https://github.com/MultiLeaf/aiw.git",
                remoteUrl:
                  "https://raw.githubusercontent.com/MultiLeaf/aiw/main/registry/packs/rust/package.yaml",
                checksum: expectedChecksum,
                permissions: ["network:external"],
                provides: { skills: ["rust-development"] },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/registry/packs/rust/package.yaml")) {
        return new Response(tamperManifest ? `${manifest}\n# tampered` : manifest, { status: 200 });
      }
      if (url.endsWith("/registry/packs/rust/skills/rust-development.md")) {
        return new Response(remoteVersion === "1.0.0" ? rustSkillV1 : rustSkillV2, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    // 1. Remote install requires explicit --allow=network:external
    const denied = await runCommand(["pack", "install", "rust", "--remote"], cwd, nodeFileSystem, {
      curatedRegistryFetch: fakeFetch,
    });
    expect(denied.exitCode).toBe(1);
    expect(denied.error).toContain("network:external");

    // 2. Tampered manifest fails SHA-256 verification closed
    tamperManifest = true;
    const tampered = await runCommand(
      ["pack", "install", "rust", "--remote", "--allow=network:external"],
      cwd,
      nodeFileSystem,
      { curatedRegistryFetch: fakeFetch },
    );
    expect(tampered.exitCode).toBe(1);
    expect(tampered.error).toContain("checksum mismatch");
    expect(existsSync(join(cwd, ".aiw/packs/rust"))).toBe(false);

    // 3. Valid remote install caches pack, locks integrity, and integrates with `aiw update --add`
    tamperManifest = false;
    const installed = await runCommand(
      ["pack", "install", "rust", "--remote", "--allow=network:external", "--json"],
      cwd,
      nodeFileSystem,
      { curatedRegistryFetch: fakeFetch },
    );
    expect(installed.exitCode, installed.error).toBe(0);
    const installJson = JSON.parse(installed.output!) as { remote: boolean; version: string };
    expect(installJson.remote).toBe(true);
    expect(installJson.version).toBe("1.0.0");

    // `aiw update --add=skills/rust-development` renders the remote pack skill into .claude/skills/
    const added = await runCommand(
      ["update", "--add=skills/rust-development"],
      cwd,
      nodeFileSystem,
    );
    expect(added.exitCode, added.error).toBe(0);
    expect(readFileSync(join(cwd, ".claude/skills/rust-development/SKILL.md"), "utf8")).toContain(
      "Rust Development v1",
    );

    // 4. Remote pack version bump -> `aiw pack update rust --remote` updates cache + lockfile
    remoteVersion = "1.1.0";
    const bumped = await runCommand(
      ["pack", "update", "rust", "--remote", "--allow=network:external", "--json"],
      cwd,
      nodeFileSystem,
      { curatedRegistryFetch: fakeFetch },
    );
    expect(bumped.exitCode, bumped.error).toBe(0);
    const bumpJson = JSON.parse(bumped.output!) as { status: string; version: string }[];
    expect(bumpJson[0]?.status).toBe("updated");
    expect(bumpJson[0]?.version).toBe("1.1.0");
    expect(readFileSync(join(cwd, ".aiw/packs/rust/skills/rust-development.md"), "utf8")).toContain(
      "Rust Development v2",
    );
  });
});
