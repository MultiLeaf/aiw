import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";
import {
  advanceWorkflowTo,
  project,
  writeArtifact,
} from "../../../src/fixtures/cli-test-helpers.js";

describe("deterministic output trimming in aiw verify and aiw gate", () => {
  it("trims noisy failing verification output by >=70% and persists the full raw log under .aiw/logs/", async () => {
    const cwd = await project();
    await run(["install", "--target", "codex"], cwd);

    // Script simulating a noisy multi-suite vitest run with 120 passing files and 1 failing test
    const fakeRunner = join(cwd, "fake-vitest.mjs");
    await writeFile(
      fakeRunner,
      [
        'console.log(" RUN  v4.1.12 /repo");',
        "for (let i = 1; i <= 120; i += 1) console.log(` ✓ src/mod-${i}/service.test.ts (10 tests) 12ms`);",
        'console.log(" FAIL  src/auth/session.test.ts > Session > expires stale token");',
        'console.log("AssertionError: expected true to be false");',
        'console.log(" ❯ src/auth/session.test.ts:31:12");',
        'console.log(" Test Files  1 failed | 120 passed (121)");',
        "process.exit(1);",
      ].join("\n"),
    );

    const res = await run(["verify", `--cmd=node ${fakeRunner}`, "--runner=vitest", "--json"], cwd);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.output!) as {
      runner: string;
      passed: boolean;
      savedPct: number;
      rawLogPath: string;
      failures: { location?: string; assertion?: string }[];
    };
    expect(parsed.runner).toBe("vitest");
    expect(parsed.passed).toBe(false);
    expect(parsed.savedPct).toBeGreaterThanOrEqual(70);
    expect(parsed.failures).toHaveLength(1);
    expect(parsed.failures[0].location).toBe("src/auth/session.test.ts:31:12");
    expect(parsed.failures[0].assertion).toContain("expected true to be false");
    expect(parsed.rawLogPath).toBe(".aiw/logs/verify-vitest.log");
    expect(existsSync(join(cwd, parsed.rawLogPath))).toBe(true);
    const rawLog = await readFile(join(cwd, parsed.rawLogPath), "utf8");
    expect(rawLog).toContain("src/mod-120/service.test.ts");

    // Passing verification command produces concise pass summary
    const passRes = await run(["verify", "--cmd=node -e \"console.log('ok')\"", "--trim"], cwd);
    expect(passRes.exitCode).toBe(0);
    expect(passRes.output).toContain("PASS [generic]");
  });

  it("blocks aiw gate with trimmed failure output when --cmd fails and passes when --cmd succeeds", async () => {
    const cwd = await project();
    await run(["install", "--target", "codex"], cwd);
    await advanceWorkflowTo(cwd, "implementation");
    await mkdir(join(cwd, ".aiw/generated/reports/test-workflow"), { recursive: true });
    await writeArtifact(
      cwd,
      ".aiw/generated/reports/test-workflow/implementation-report.md",
      "## Changed Files\nsrc/main.ts\n## Tests\nsrc/main.test.ts\n## Validation\nnpm test\n## Deviations\nNone\n",
    );

    const failScript = join(cwd, "fake-tsc.mjs");
    await writeFile(
      failScript,
      [
        'console.log("src/main.ts(14,9): error TS2345: Type mismatch.");',
        'console.log("Found 1 error in 1 file.");',
        "process.exit(2);",
      ].join("\n"),
    );

    const blocked = await run(
      ["gate", "implementation", `--cmd=node ${failScript}`, "--trim"],
      cwd,
    );
    expect(blocked.exitCode).toBe(1);
    expect(blocked.error).toContain("TS2345");
    expect(blocked.error).toContain("src/main.ts:14:9");
    expect(existsSync(join(cwd, ".aiw/logs/gate-implementation-tsc.log"))).toBe(true);

    const passed = await run(
      ["gate", "implementation", "--cmd=node -e \"console.log('clean')\"", "--compact"],
      cwd,
    );
    expect(passed.exitCode).toBe(0);
    expect(passed.output).toContain("result=pass");
  });
});
