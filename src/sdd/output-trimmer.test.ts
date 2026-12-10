import { describe, expect, it } from "vitest";
import { detectRunner, stripAnsi, trimCommandOutput } from "./output-trimmer.js";

function passingNoise(count: number, format: "vitest" | "jest" | "pytest" | "go" | "node"): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    if (format === "vitest") lines.push(` ✓ src/modules/mod-${i}/service.test.ts (12 tests) 14ms`);
    else if (format === "jest") lines.push(`PASS src/modules/mod-${i}/service.test.ts (1.23 s)`);
    else if (format === "pytest")
      lines.push(`tests/test_mod_${i}.py::test_behavior_${i} PASSED [${i}%]`);
    else if (format === "go") lines.push(`ok  \tgithub.com/acme/app/pkg/mod${i}\t0.012s`);
    else lines.push(`ok ${i} - module ${i} passes validation`);
  }
  return lines.join("\n");
}

describe("deterministic output trimmer for quality gates and verification", () => {
  it("auto-detects all supported runners from command or output signatures", () => {
    expect(detectRunner("npx vitest run")).toBe("vitest");
    expect(detectRunner("npx jest --ci")).toBe("jest");
    expect(detectRunner("node --test scripts/*.mjs")).toBe("node-test");
    expect(detectRunner("pytest -q")).toBe("pytest");
    expect(detectRunner("go test ./...")).toBe("go-test");
    expect(detectRunner("npx eslint .")).toBe("eslint");
    expect(detectRunner("npx tsc --noEmit")).toBe("tsc");
    expect(detectRunner(undefined, "src/app.ts(12,5): error TS2345: Argument mismatch")).toBe(
      "tsc",
    );
    expect(detectRunner(undefined, "--- FAIL: TestLogin (0.01s)\nFAIL\tapp/auth\t0.1s")).toBe(
      "go-test",
    );
  });

  it("trims noisy multi-suite Vitest failures by >=70% while preserving file:line and assertion diff", () => {
    const raw = [
      "\u001b[32m RUN  v4.1.12 /repo\u001b[0m",
      passingNoise(140, "vitest"),
      "",
      "⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯",
      " FAIL  src/auth/token.test.ts > TokenService > rejects expired refresh token",
      "AssertionError: expected 200 to be 401",
      "- Expected",
      "+ Received",
      "- 401",
      "+ 200",
      " ❯ src/auth/token.test.ts:42:18",
      "    at Object.<anonymous> (node_modules/vitest/dist/chunk-runner.js:123:9)",
      "    at verifyToken (src/auth/token.ts:88:12)",
      "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯",
      " FAIL  src/billing/tax.test.ts > TaxCalc > rounds VAT half-up",
      "AssertionError: expected 19.99 to be 20.00",
      " ❯ src/billing/tax.test.ts:19:14",
      "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯",
      " Test Files  2 failed | 140 passed (142)",
      "      Tests  2 failed | 1680 passed (1682)",
    ].join("\n");

    expect(stripAnsi("\u001b[31mFAIL\u001b[0m")).toBe("FAIL");
    const report = trimCommandOutput(raw, {
      command: "vitest run",
      exitCode: 1,
      rawLogPath: ".aiw/logs/verify-vitest.log",
    });

    expect(report.runner).toBe("vitest");
    expect(report.passed).toBe(false);
    expect(report.failures).toHaveLength(2);
    expect(report.failures[0].location).toBe("src/auth/token.test.ts:42:18");
    expect(report.failures[0].assertion).toContain("expected 200 to be 401");
    expect(report.failures[0].stack).toEqual(["at verifyToken (src/auth/token.ts:88:12)"]);
    expect(report.failures[1].location).toBe("src/billing/tax.test.ts:19:14");
    expect(report.savedPct).toBeGreaterThanOrEqual(70);
    expect(report.formatted).toContain(".aiw/logs/verify-vitest.log");
    expect(report.formatted).not.toContain("node_modules/vitest");
  });

  it("extracts structured failures for Jest, node --test, pytest, go test, ESLint, and tsc", () => {
    const jestRaw = [
      passingNoise(60, "jest"),
      "FAIL src/cart.test.ts",
      "  ● Cart > applies coupon",
      "    expect(received).toBe(expected)",
      "    Expected: 90",
      "    Received: 100",
      "      at Object.<anonymous> (src/cart.test.ts:27:19)",
      "Test Suites: 1 failed, 60 passed, 61 total",
    ].join("\n");
    const jestReport = trimCommandOutput(jestRaw, { command: "jest", exitCode: 1 });
    expect(jestReport.failures).toHaveLength(1);
    expect(jestReport.failures[0].location).toBe("src/cart.test.ts:27:19");
    expect(jestReport.savedPct).toBeGreaterThanOrEqual(70);

    const nodeRaw = [
      passingNoise(50, "node"),
      "not ok 51 - rejects invalid manifest",
      "  location: 'scripts/gate.node-test.mjs:18:3'",
      "  error: 'expected exit code 1'",
      "# tests 51",
      "# pass 50",
      "# fail 1",
    ].join("\n");
    const nodeReport = trimCommandOutput(nodeRaw, { command: "node --test", exitCode: 1 });
    expect(nodeReport.failures).toHaveLength(1);
    expect(nodeReport.failures[0].location).toBe("scripts/gate.node-test.mjs:18:3");
    expect(nodeReport.savedPct).toBeGreaterThanOrEqual(70);

    const pytestRaw = [
      passingNoise(60, "pytest"),
      "=== FAILURES ===",
      "___ test_checkout_total ___",
      "src/checkout.py:55: AssertionError",
      "E   assert 120 == 100",
      "FAILED tests/test_checkout.py::test_checkout_total - AssertionError: assert 120 == 100",
      "=== 1 failed, 60 passed in 2.41s ===",
    ].join("\n");
    const pytestReport = trimCommandOutput(pytestRaw, { command: "pytest", exitCode: 1 });
    expect(pytestReport.failures.length).toBeGreaterThanOrEqual(1);
    expect(pytestReport.failures[0].location).toBe("src/checkout.py:55");
    expect(pytestReport.savedPct).toBeGreaterThanOrEqual(70);

    const goRaw = [
      passingNoise(50, "go"),
      "--- FAIL: TestCalculateFee (0.00s)",
      "    fee_test.go:34: got 15, want 10",
      "FAIL\tgithub.com/acme/app/pkg/billing\t0.042s",
    ].join("\n");
    const goReport = trimCommandOutput(goRaw, { command: "go test ./...", exitCode: 1 });
    expect(goReport.failures).toHaveLength(1);
    expect(goReport.failures[0].location).toBe("fee_test.go:34");
    expect(goReport.savedPct).toBeGreaterThanOrEqual(70);

    const eslintRaw = [
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `/repo/src/warn${i}.ts\n  ${i + 1}:5  warning  Unexpected console statement  no-console\n`,
      ),
      "/repo/src/auth/login.ts",
      "  18:7  error  'token' is defined but never used  @typescript-eslint/no-unused-vars",
      "",
      "✖ 41 problems (1 error, 40 warnings)",
    ].join("\n");
    const eslintReport = trimCommandOutput(eslintRaw, { command: "eslint .", exitCode: 1 });
    expect(eslintReport.failures).toHaveLength(1);
    expect(eslintReport.failures[0].ruleOrCode).toBe("@typescript-eslint/no-unused-vars");
    expect(eslintReport.failures[0].location).toBe("/repo/src/auth/login.ts:18:7");
    expect(eslintReport.savedPct).toBeGreaterThanOrEqual(70);

    const tscRaw = [
      "src/commands/scope.ts(42,15): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
      "src/sdd/router.ts:88:3 - error TS2322: Type 'undefined' is not assignable to type 'string'.",
      "Found 2 errors in 2 files.",
    ].join("\n");
    const tscReport = trimCommandOutput(tscRaw, { command: "tsc --noEmit", exitCode: 2 });
    expect(tscReport.failures).toHaveLength(2);
    expect(tscReport.failures[0].ruleOrCode).toBe("TS2345");
    expect(tscReport.failures[1].ruleOrCode).toBe("TS2322");
  });

  it("caps inline failures cleanly and reports truncated failure count", () => {
    const raw = Array.from(
      { length: 20 },
      (_, i) => `src/f${i}.ts(${i + 1},1): error TS2322: Type mismatch #${i + 1}`,
    ).join("\n");
    const report = trimCommandOutput(raw, {
      command: "tsc --noEmit",
      exitCode: 2,
      maxFailures: 5,
      rawLogPath: ".aiw/logs/verify-tsc.log",
    });
    expect(report.failures).toHaveLength(5);
    expect(report.truncatedFailures).toBe(15);
    expect(report.formatted).toContain("+15 more failure(s)");
  });
});
