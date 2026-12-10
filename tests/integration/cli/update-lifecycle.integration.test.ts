import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../../../src/cli.js";

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "aiw-update-lifecycle-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      { name: "demo-app", version: "1.0.0", scripts: { test: "vitest run" } },
      null,
      2,
    ),
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/index.ts"), "export const answer = 42;\n");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("unified update lifecycle CLI", () => {
  it("supports aiw update check, config, prune migration, and status/doctor/next notices", async () => {
    const root = createTempProject();

    // 1. Setup with legacy --all-skills to simulate a v1.4/v1.5 installation
    const setup = await run(
      ["setup", "codex", "--yes", "--all-skills", "--no-mcp", "--no-hooks"],
      root,
    );
    expect(setup.exitCode).toBe(0);

    // 2. Switch skill exposure back to default core mode (simulating upgrade to v1.6+)
    const updateCfg = await run(
      ["update", "config", "--mode=auto-check", "--interval=12", "--channel=stable"],
      root,
    );
    expect(updateCfg.exitCode).toBe(0);
    expect(updateCfg.output).toContain("mode=auto-check, interval=12h, channel=stable");

    // 3. Offline update check detects legacy on-demand skills
    const offlineCheck = await run(["update", "check", "--offline", "--compact"], root);
    expect(offlineCheck.exitCode).toBe(0);
    expect(offlineCheck.output).toContain("updates=UPDATES");
    expect(offlineCheck.output).toMatch(/legacy_skills=[1-9]/);

    // 4. Remote update check with mocked npm fetch detects newer CLI version and caches it
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("registry.npmjs.org")) {
        return new Response(JSON.stringify({ version: "9.9.9" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    const remoteCheck = await run(["update", "check", "--remote", "--json"], root, {
      updateFetch: fetchMock,
      environment: {},
    });
    expect(remoteCheck.exitCode).toBe(0);
    const parsed = JSON.parse(remoteCheck.output ?? "{}");
    expect(parsed.cli.updateAvailable).toBe(true);
    expect(parsed.cli.latest).toBe("9.9.9");
    expect(parsed.workspace.orphanedOnDemandSkills.length).toBeGreaterThan(5);

    // 5. Status and doctor display discrete 1-line update notice; --no-update-check suppresses remote check
    const statusRes = await run(["status"], root, { updateFetch: fetchMock, environment: {} });
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.output).toContain("Update available:");
    expect(statusRes.output).toContain("9.9.9");

    const doctorRes = await run(["doctor", "--non-interactive"], root, {
      updateFetch: fetchMock,
      environment: {},
    });
    expect(doctorRes.exitCode).toBe(0);
    expect(doctorRes.output).toContain("Update available:");

    // 6. `aiw next` surfaces compact local drift hint (offline) and respects `--no-update-check`
    const nextWithDrift = await run(["next", "--compact"], root, { environment: {} });
    expect(nextWithDrift.exitCode).toBe(0);
    expect(nextWithDrift.output).toContain("workspace_drift:");

    const nextMuted = await run(["next", "--compact", "--no-update-check"], root, {
      environment: {},
    });
    expect(nextMuted.exitCode).toBe(0);
    expect(nextMuted.output).not.toContain("workspace_drift:");

    // 7. Dry-run preview does not remove files; real `aiw update apply --prune` cleans legacy skills
    const dryRun = await run(["update", "apply", "--prune", "--dry-run"], root);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.output).toContain("prune preview:");

    const applied = await run(["update", "apply", "--prune"], root);
    expect(applied.exitCode).toBe(0);
    expect(applied.output).toContain("pruned legacy on-demand skills:");

    // 8. After pruning, static context audit reports 0 unscoped_on_demand_skills and workspace is clean
    const auditAfter = await run(["context", "audit", "--json"], root);
    expect(auditAfter.exitCode).toBe(0);
    const auditJson = JSON.parse(auditAfter.output ?? "{}");
    expect(
      auditJson.findings.filter((f: { code: string }) => f.code === "unscoped_on_demand_skills"),
    ).toEqual([]);

    const checkAfter = await run(["update", "check", "--offline", "--json"], root);
    expect(checkAfter.exitCode).toBe(0);
    const afterJson = JSON.parse(checkAfter.output ?? "{}");
    expect(afterJson.workspace.hasDrift).toBe(false);
    expect(afterJson.workspace.orphanedOnDemandSkills).toEqual([]);
  });

  it("requires explicit network:external approval for mutating remote pack updates", async () => {
    const root = createTempProject();
    await run(["setup", "codex", "--yes", "--no-mcp", "--no-hooks"], root);

    const blocked = await run(["update", "apply", "--remote"], root);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.error).toContain("network:external");
  });
});
