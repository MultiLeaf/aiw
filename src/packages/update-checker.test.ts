import { describe, expect, it, vi } from "vitest";
import { memoryFileSystem } from "../fixtures/plugin-files.js";
import { loadUpdateSettings, saveUpdateSettings } from "../core/settings.js";
import {
  checkUpdates,
  compareSemver,
  ensureUpdateCacheIgnored,
  formatInlineUpdateNotice,
  formatNextDriftHint,
  formatUpdateReport,
  formatUpdateReportCompact,
  isUpdateCacheFresh,
  readUpdateCache,
  shouldRunRemoteUpdateCheck,
  UPDATE_CACHE_FILE,
  writeUpdateCache,
} from "./update-checker.js";

function makeInstalledFs(extra: Record<string, string> = {}): ReturnType<typeof memoryFileSystem> {
  return memoryFileSystem({
    "/repo/.aiw/manifest.yml":
      "schema: 1\nproject:\n  name: demo\ntarget:\n  active: codex\npolicies:\n  artifact_language: en\n",
    "/repo/.aiw/ownership.yml": "schema: 1\nfiles: []\n",
    "/repo/.aiw/lock.yml": "schema: 1\npackages:\n",
    ...extra,
  });
}

describe("update-checker", () => {
  it("compares SemVer versions including prerelease tags", () => {
    expect(compareSemver("1.6.0", "1.7.0")).toBe(-1);
    expect(compareSemver("1.6.0", "1.6.0")).toBe(0);
    expect(compareSemver("2.0.0", "1.9.9")).toBe(1);
    expect(compareSemver("1.7.0-beta.1", "1.7.0")).toBe(-1);
    expect(compareSemver("1.7.0-beta.1", "1.7.0-beta.2")).toBe(-1);
    expect(compareSemver("v1.6.0", "1.6.1")).toBe(-1);
  });

  it("persists and loads update settings with clamped intervals", () => {
    const fs = makeInstalledFs();
    const defaults = loadUpdateSettings(fs, "/repo/.aiw");
    expect(defaults.mode).toBe("auto-check");
    expect(defaults.checkIntervalHours).toBe(24);
    expect(defaults.channel).toBe("stable");

    saveUpdateSettings(fs, "/repo/.aiw", {
      mode: "notify",
      checkIntervalHours: 9999,
      channel: "prerelease",
      targets: { cli: true, workspace: true, packs: false, skills: false },
    });
    const reloaded = loadUpdateSettings(fs, "/repo/.aiw");
    expect(reloaded.mode).toBe("notify");
    expect(reloaded.checkIntervalHours).toBe(720);
    expect(reloaded.channel).toBe("prerelease");
    expect(reloaded.targets.packs).toBe(false);
  });

  it("respects CI, AIW_NO_UPDATE_CHECK, --no-update-check, and manual/off modes", () => {
    const fs = makeInstalledFs();
    const settings = loadUpdateSettings(fs, "/repo/.aiw");
    const base = {
      settings,
      explicit: false,
      forceRemote: false,
      noNetwork: false,
      args: [] as string[],
      env: {} as Record<string, string | undefined>,
      hasFetchOverride: true,
    };

    expect(shouldRunRemoteUpdateCheck(base)).toBe(true);
    expect(shouldRunRemoteUpdateCheck({ ...base, env: { CI: "true" } })).toBe(false);
    expect(shouldRunRemoteUpdateCheck({ ...base, env: { AIW_NO_UPDATE_CHECK: "1" } })).toBe(false);
    expect(shouldRunRemoteUpdateCheck({ ...base, args: ["--no-update-check"] })).toBe(false);
    expect(shouldRunRemoteUpdateCheck({ ...base, args: ["--json"] })).toBe(false);
    expect(shouldRunRemoteUpdateCheck({ ...base, settings: { ...settings, mode: "manual" } })).toBe(
      false,
    );
    expect(
      shouldRunRemoteUpdateCheck({
        ...base,
        explicit: true,
        settings: { ...settings, mode: "manual" },
      }),
    ).toBe(true);
    expect(
      shouldRunRemoteUpdateCheck({
        ...base,
        explicit: true,
        settings: { ...settings, mode: "off" },
      }),
    ).toBe(false);
    expect(
      shouldRunRemoteUpdateCheck({
        ...base,
        explicit: true,
        forceRemote: true,
        env: { CI: "true" },
      }),
    ).toBe(true);
  });

  it("caches remote CLI version in gitignored update-cache.yml and honors 24h TTL", async () => {
    const fs = makeInstalledFs();
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ version: "1.7.0" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const t0 = new Date("2026-12-10T12:00:00Z");
    const first = await checkUpdates({
      root: "/repo",
      aiw: "/repo/.aiw",
      fs,
      explicit: false,
      env: {},
      fetchImpl: fetchMock,
      now: t0,
      currentVersion: "1.6.0",
    });

    expect(first.cli.updateAvailable).toBe(true);
    expect(first.cli.latest).toBe("1.7.0");
    expect(first.cli.source).toBe("remote");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fs.read("/repo/.aiw/.gitignore")).toContain(UPDATE_CACHE_FILE);
    expect(readUpdateCache(fs, "/repo/.aiw")?.cliLatest).toBe("1.7.0");

    // 2 hours later: cache hit, zero extra fetch calls
    const t1 = new Date("2026-12-10T14:00:00Z");
    const cached = await checkUpdates({
      root: "/repo",
      aiw: "/repo/.aiw",
      fs,
      explicit: false,
      env: {},
      fetchImpl: fetchMock,
      now: t1,
      currentVersion: "1.6.0",
    });
    expect(cached.cacheUsed).toBe(true);
    expect(cached.remoteAttempted).toBe(false);
    expect(cached.cli.source).toBe("cache");
    expect(cached.cli.latest).toBe("1.7.0");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 25 hours later: TTL expired, fetches again
    const t2 = new Date("2026-12-11T13:00:00Z");
    await checkUpdates({
      root: "/repo",
      aiw: "/repo/.aiw",
      fs,
      explicit: false,
      env: {},
      fetchImpl: fetchMock,
      now: t2,
      currentVersion: "1.6.0",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("degrades silently when offline or remote fetch rejects", async () => {
    const fs = makeInstalledFs();
    const failingFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("network unreachable");
    });

    const report = await checkUpdates({
      root: "/repo",
      aiw: "/repo/.aiw",
      fs,
      explicit: true,
      env: {},
      fetchImpl: failingFetch,
      currentVersion: "1.6.0",
    });

    expect(report.cli.updateAvailable).toBe(false);
    expect(report.cli.source).toBe("offline");
    expect(report.hasAnyUpdates).toBe(false);
  });

  it("detects orphaned legacy on-demand skills offline and formats notices cleanly", async () => {
    const fs = makeInstalledFs({
      "/repo/.agents/skills/code-review/SKILL.md": "# Code Review\nlegacy skill body\n",
      "/repo/.aiw/resources/skills/code-review/SKILL.md": "# Code Review\ncatalog body\n",
    });

    const report = await checkUpdates({
      root: "/repo",
      aiw: "/repo/.aiw",
      fs,
      explicit: false,
      noNetwork: true,
      env: {},
      currentVersion: "1.6.0",
    });

    expect(report.workspace.hasDrift).toBe(true);
    expect(report.workspace.orphanedOnDemandSkills).toHaveLength(1);
    expect(report.workspace.orphanedOnDemandSkills[0]?.id).toBe("code-review");
    expect(report.hasAnyUpdates).toBe(true);

    expect(formatInlineUpdateNotice(report)).toContain("1 legacy on-demand skill(s)");
    expect(formatNextDriftHint(report)).toContain("workspace_drift: 1 legacy skill(s)");
    expect(formatUpdateReport(report)).toContain("legacy-on-demand");
    expect(formatUpdateReportCompact(report)).toContain("legacy_skills=1");
  });

  it("keeps ensureUpdateCacheIgnored idempotent and checks cache freshness accurately", () => {
    const fs = makeInstalledFs({ "/repo/.aiw/.gitignore": "semantic/\n" });
    ensureUpdateCacheIgnored(fs, "/repo/.aiw");
    ensureUpdateCacheIgnored(fs, "/repo/.aiw");
    expect(fs.read("/repo/.aiw/.gitignore")).toBe("semantic/\nupdate-cache.yml\n");

    writeUpdateCache(fs, "/repo/.aiw", {
      schema: 1,
      checkedAt: "2026-12-10T10:00:00.000Z",
      channel: "stable",
      cliLatest: "1.6.1",
    });
    const cache = readUpdateCache(fs, "/repo/.aiw");
    expect(isUpdateCacheFresh(cache, Date.parse("2026-12-10T18:00:00.000Z"), 24, "stable")).toBe(
      true,
    );
    expect(
      isUpdateCacheFresh(cache, Date.parse("2026-12-10T18:00:00.000Z"), 24, "prerelease"),
    ).toBe(false);
    expect(isUpdateCacheFresh(cache, Date.parse("2026-12-12T10:00:00.000Z"), 24, "stable")).toBe(
      false,
    );
  });
});
