import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { nodeFileSystem } from "../../../src/core/files.js";
import {
  CURATED_REGISTRY_INDEX,
  DEFAULT_CURATED_REGISTRY_URL,
  STACK_PACK_IDS,
} from "../../../src/packages/registry.js";
import { runCommand } from "../../../src/workflow.js";

describe("curated stack packs registry CLI integration", () => {
  it("lists stack packs and fetches the curated remote registry over HTTPS via CLI", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "aiw-reg-cli-"));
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
  });

  it("syncs a selected curated stack pack cleanly into a target project", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "aiw-reg-sync-"));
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
    expect(existsSync(join(cwd, ".aiw/resources/skills/prisma-data-access/SKILL.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/skills/prisma-data-access/SKILL.md"))).toBe(false);
    expect(existsSync(join(cwd, ".claude/agents/prisma-engineer.md"))).toBe(true);
    expect(existsSync(join(cwd, ".claude/rules/data-access-policy.md"))).toBe(true);
  });
});
