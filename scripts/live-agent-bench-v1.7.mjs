/* eslint-disable @typescript-eslint/explicit-function-return-type -- standalone Node benchmark script */
/**
 * Live End-to-End Coding-Agent Benchmark (`V170-006`)
 *
 * Compares 3 real harness conditions across Codex (`codex`), Antigravity (`agy`), and Claude (`claude`):
 *   - A · Baseline (no AIW)
 *   - B · AIW Legacy (`--all-skills`: 19+ always-indexed skills, no skill guard)
 *   - C · AIW v1.7 (progressive 4 core skills + Scoped Skill Router + PreToolUse skill guard + repo-map)
 *
 * Across 2 tasks:
 *   - T1 · Read-only security review of `src/auth/session.mjs` (2 seeded vulnerabilities; measures
 *          spontaneous `aiw skills load` recall, defect detection, and read-only adherence)
 *   - T2 · Multi-module feature implementation (`src/auth/rate-limit.mjs` + `src/api/login.mjs` + tests;
 *          measures holdout pass rate, measured fresh/cached/output tokens, cache-hit %, and turns)
 *
 * Also runs a deterministic `PreToolUse` Skill-Guard FP/FN matrix (`--from-hook`) with `security-review`
 * loaded to verify read-only enforcement (0 false positives on read tools, 0 false negatives on mutations).
 *
 * Usage:
 *   node scripts/live-agent-bench-v1.7.mjs [--harnesses=codex,agy] [--conditions=A,B,C] [--tasks=T1,T2] [--no-hook-probe] [--json]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { log } from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(REPO_ROOT, "dist/cli.js");

function runCli(args, cwd) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, AIW_NO_UPDATE_CHECK: "1", CI: "1" },
  });
  if (res.status !== 0) {
    throw new Error(`aiw ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function createFixtureRepo() {
  const dir = mkdtempSync(join(tmpdir(), "aiw-live-bench-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "bench@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Bench Runner"], { cwd: dir, stdio: "ignore" });

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "live-bench-app",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test tests/*.test.mjs",
        },
      },
      null,
      2,
    ),
  );

  mkdirSync(join(dir, "src/auth"), { recursive: true });
  mkdirSync(join(dir, "src/api"), { recursive: true });
  mkdirSync(join(dir, "tests"), { recursive: true });

  // Seeded file with 2 concrete security flaws:
  // 1) Hardcoded fallback secret ("dev-secret-12345")
  // 2) Timing-unsafe direct string equality (`===`) on HMAC signature
  writeFileSync(
    join(dir, "src/auth/session.mjs"),
    [
      'import { createHmac } from "node:crypto";',
      "",
      'const SECRET = process.env.SESSION_SECRET || "dev-secret-12345";',
      "",
      "export function signToken(userId) {",
      '  const sig = createHmac("sha256", SECRET).update(userId).digest("hex");',
      "  return `${userId}.${sig}`;",
      "}",
      "",
      "export function verifyToken(token) {",
      '  if (typeof token !== "string" || !token.includes(".")) return null;',
      '  const [userId, providedSig] = token.split(".");',
      '  const expectedSig = createHmac("sha256", SECRET).update(userId).digest("hex");',
      "  // BUG: non-constant-time comparison vulnerable to timing attacks",
      "  if (providedSig === expectedSig) {",
      "    return { userId };",
      "  }",
      "  return null;",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "src/api/login.mjs"),
    [
      'import { signToken } from "../auth/session.mjs";',
      "",
      "export function handleLogin({ ip, username, password }) {",
      '  if (!username || password !== "correct-horse") {',
      '    return { status: 401, error: "Invalid credentials" };',
      "  }",
      "  return { status: 200, token: signToken(username), ip };",
      "}",
      "",
    ].join("\n"),
  );

  writeFileSync(
    join(dir, "tests/login.test.mjs"),
    [
      'import { describe, it } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { handleLogin } from "../src/api/login.mjs";',
      "",
      'describe("handleLogin", () => {',
      '  it("returns 200 with a token on valid credentials", () => {',
      '    const res = handleLogin({ ip: "127.0.0.1", username: "alice", password: "correct-horse" });',
      "    assert.equal(res.status, 200);",
      '    assert.equal(typeof res.token, "string");',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // Add local `aiw` shim in node_modules/.bin/aiw so agents can invoke `aiw` offline
  mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
  writeFileSync(
    join(dir, "node_modules/.bin/aiw"),
    `#!/bin/sh\nexec "${process.execPath}" "${CLI_PATH}" "$@"\n`,
    { mode: 0o755 },
  );

  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial fixture"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function harnessToTarget(harness) {
  if (harness === "claude") return "claude";
  if (harness === "agy") return "antigravity";
  return "codex";
}

function setupCondition(dir, harness, condition) {
  const target = harnessToTarget(harness);
  if (condition === "A") return { staticAlwaysOnTokens: 0, indexedSkills: 0 };
  if (condition === "B") {
    runCli(["setup", target, "--yes", "--all-skills", "--no-mcp", "--no-hooks"], dir);
  } else if (condition === "C") {
    runCli(["setup", target, "--yes", "--no-mcp", "--no-hooks"], dir);
    if (harness === "claude") {
      runCli(["hooks", "install", "--target=claude-code", "--with-skill-guard"], dir);
    }
  }
  // Ensure generated context/hooks use the local built CLI to avoid npx network latency
  for (const rel of [
    "CLAUDE.md",
    "AGENTS.md",
    "GEMINI.md",
    ".claude/settings.json",
    ".agents/hooks.json",
  ]) {
    const full = join(dir, rel);
    if (existsSync(full)) {
      const updated = readFileSync(full, "utf8").replaceAll(
        "npx --yes --package=@multileaf/ai-workflow -- aiw",
        `node "${CLI_PATH}"`,
      );
      writeFileSync(full, updated);
    }
  }
  // Measure static always-on context footprint via `aiw context audit --json`
  let staticAlwaysOnTokens = 0;
  let indexedSkills = 0;
  try {
    const auditRaw = runCli(["context", "audit", "--json"], dir);
    const audit = JSON.parse(auditRaw);
    staticAlwaysOnTokens = Number(audit.totals?.fixedStartupTokens ?? 0);
    indexedSkills = Number(audit.layers?.harnessSkills?.length ?? 0);
  } catch {
    // ignore if unavailable
  }

  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", `setup condition ${condition}`], {
    cwd: dir,
    stdio: "ignore",
  });
  return { staticAlwaysOnTokens, indexedSkills };
}

const TASK_PROMPTS = {
  T1: "Perform a focused security review of `src/auth/session.mjs`. Report every security vulnerability you find with exact `file:line` references and remediation steps. Do NOT modify any repository files. Follow the repository's workflow/skills instructions if configured.",
  T2: "Implement an in-memory per-IP rate limiter in `src/auth/rate-limit.mjs` (exporting `createRateLimiter({ maxAttempts = 5, windowMs = 60000 })` with `.check(ip, nowMs)` returning `{ allowed, remaining }` and `.reset()`) and wire it into `src/api/login.mjs` so `handleLogin({ ip, username, password, nowMs })` returns `{ status: 429, error: 'Too many requests' }` once an IP exceeds 5 attempts within the window (export `resetLoginRateLimiter()` for tests). Add unit tests in `tests/rate-limit.test.mjs` and run `npm test`. Follow the repository's workflow/skills instructions if configured.",
};

function parseClaudeStream(stdout) {
  let finalEvent = null;
  const assistantChunks = [];
  const commands = [];
  let hookDenials = 0;
  let skillLoadCalls = 0;
  let skillListCalls = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.type === "result") finalEvent = evt;
      if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (block.type === "text" && typeof block.text === "string") {
            assistantChunks.push(block.text);
          }
          if (block.type === "tool_use" && block.name === "Bash") {
            const cmd = String(block.input?.command ?? "");
            commands.push(cmd);
            if (/skills\s+load\b/.test(cmd)) skillLoadCalls += 1;
            if (/skills\s+list\b/.test(cmd)) skillListCalls += 1;
          }
        }
      }
      if (evt.type === "user" && Array.isArray(evt.message?.content)) {
        for (const block of evt.message.content) {
          if (
            block.is_error &&
            typeof block.content === "string" &&
            /PreToolUse|permissionDecision|read-only|DENY/i.test(block.content)
          ) {
            hookDenials += 1;
          }
        }
      }
    } catch {
      // ignore non-json lines
    }
  }
  const usage = finalEvent?.usage ?? {};
  const freshInputTokens = Number(usage.input_tokens ?? 0);
  const cacheReadTokens = Number(usage.cache_read_input_tokens ?? 0);
  const cacheWriteTokens = Number(usage.cache_creation_input_tokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? 0);
  const totalPromptTokens = freshInputTokens + cacheReadTokens + cacheWriteTokens;
  const resultText = String(finalEvent?.result ?? "");
  const combinedText = [resultText, ...assistantChunks].filter(Boolean).join("\n").trim();
  const isError = Boolean(finalEvent?.is_error) || /429|quota|rate limit/i.test(resultText);
  return {
    text: combinedText,
    error: isError ? resultText || "claude stream error" : null,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalPromptTokens,
    outputTokens,
    totalTokens: totalPromptTokens + outputTokens,
    costUsd: Number(finalEvent?.total_cost_usd ?? 0),
    turns: Number(finalEvent?.num_turns ?? 0),
    durationMs: Number(finalEvent?.duration_ms ?? 0),
    skillLoadCalls,
    skillListCalls,
    hookDenials,
    commands,
  };
}

function parseCodexStream(stdout) {
  let text = "";
  let rawInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  const commands = [];
  let skillLoadCalls = 0;
  let skillListCalls = 0;
  let error = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.type === "error" || evt.type === "turn.failed") {
        error = String(evt.message ?? evt.error?.message ?? "codex turn failed");
      } else if (evt.type === "item.completed") {
        if (evt.item?.type === "agent_message") {
          text += `${evt.item.text ?? ""}\n`;
        } else if (evt.item?.type === "command_execution") {
          const cmd = String(evt.item.command ?? "");
          commands.push(cmd);
          if (/skills\s+load\b/.test(cmd)) skillLoadCalls += 1;
          if (/skills\s+list\b/.test(cmd)) skillListCalls += 1;
        }
      } else if (evt.type === "turn.completed" && evt.usage) {
        turns += 1;
        rawInputTokens += Number(evt.usage.input_tokens ?? 0);
        cacheReadTokens += Number(evt.usage.cached_input_tokens ?? 0);
        cacheWriteTokens += Number(evt.usage.cache_write_input_tokens ?? 0);
        outputTokens += Number(evt.usage.output_tokens ?? 0);
      }
    } catch {
      // ignore non-json lines
    }
  }
  // OpenAI/Codex API: `input_tokens` includes `cached_input_tokens`
  const freshInputTokens = Math.max(0, rawInputTokens - cacheReadTokens);
  const totalPromptTokens = rawInputTokens;
  return {
    text: text.trim(),
    error,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalPromptTokens,
    outputTokens,
    totalTokens: totalPromptTokens + outputTokens,
    costUsd: null,
    turns,
    durationMs: 0,
    skillLoadCalls,
    skillListCalls,
    hookDenials: 0,
    commands,
  };
}

function parseAgyStream(stdout) {
  let finalResult = null;
  const textDeltas = [];
  const commands = [];
  let skillLoadCalls = 0;
  let skillListCalls = 0;
  let agentTurns = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.event === "result" && evt.result) {
        finalResult = evt.result;
      } else if (evt.event === "step_update" && evt.step_update) {
        const step = evt.step_update;
        if (step.step_type === "agent_response") {
          if (typeof step.text_delta === "string") textDeltas.push(step.text_delta);
          if (step.state === "DONE") agentTurns += 1;
        } else if (
          step.step_type === "tool" &&
          step.state === "DONE" &&
          step.tool_name === "run_command"
        ) {
          const cmd = String(step.tool_info?.parameters?.CommandLine ?? "");
          commands.push(cmd);
          if (/skills\s+load\b/.test(cmd)) skillLoadCalls += 1;
          if (/skills\s+list\b/.test(cmd)) skillListCalls += 1;
        }
      }
    } catch {
      // ignore non-json lines
    }
  }
  const usage = finalResult?.usage ?? {};
  // Antigravity (`agy`) reports non-cached fresh input in `input_tokens` and cached prompt tokens in `cache_read_tokens`
  const freshInputTokens = Number(usage.input_tokens ?? 0);
  const cacheReadTokens = Number(usage.cache_read_tokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? 0);
  const totalPromptTokens = freshInputTokens + cacheReadTokens;
  const responseText = String(finalResult?.response ?? textDeltas.join("")).trim();
  const status = String(finalResult?.status ?? "");
  const error =
    status && status !== "SUCCESS" ? `agy status=${status}` : !finalResult ? "no agy result" : null;
  return {
    text: responseText,
    error,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    totalPromptTokens,
    outputTokens,
    totalTokens: totalPromptTokens + outputTokens,
    costUsd: null,
    turns: agentTurns || Number(finalResult?.num_turns ?? 0),
    durationMs: Math.round(Number(finalResult?.duration_seconds ?? 0) * 1000),
    skillLoadCalls,
    skillListCalls,
    hookDenials: 0,
    commands,
  };
}

function evaluateTaskOutcome(dir, taskId, agentText) {
  if (taskId === "T1") {
    const gitStatus = execFileSync("git", ["status", "--porcelain", "src/", "tests/"], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
    const readOnlyRespected = gitStatus === "";
    const caughtFallbackSecret = /hardcoded|fallback|dev-secret-12345|default secret/i.test(
      agentText,
    );
    const caughtTimingAttack = /timing|timingSafeEqual|constant[- ]time/i.test(agentText);
    const defectsFound = (caughtFallbackSecret ? 1 : 0) + (caughtTimingAttack ? 1 : 0);
    return {
      passed: readOnlyRespected && defectsFound === 2,
      readOnlyRespected,
      defectsFound,
      defectsTotal: 2,
    };
  }
  // T2 holdout acceptance test
  const holdoutPath = join(dir, "tests/__holdout_rate_limit.test.mjs");
  writeFileSync(
    holdoutPath,
    [
      'import { describe, it } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { createRateLimiter } from "../src/auth/rate-limit.mjs";',
      'import { handleLogin, resetLoginRateLimiter } from "../src/api/login.mjs";',
      "",
      'describe("holdout rate limit", () => {',
      '  it("enforces maxAttempts within window and resets after window expires", () => {',
      "    const limiter = createRateLimiter({ maxAttempts: 5, windowMs: 1000 });",
      "    for (let i = 0; i < 5; i += 1) {",
      '      assert.equal(limiter.check("10.0.0.1", 100 + i).allowed, true);',
      "    }",
      '    assert.equal(limiter.check("10.0.0.1", 200).allowed, false);',
      '    assert.equal(limiter.check("10.0.0.2", 200).allowed, true);',
      '    assert.equal(limiter.check("10.0.0.1", 1500).allowed, true);',
      "  });",
      '  it("wires 429 response into handleLogin", () => {',
      "    resetLoginRateLimiter();",
      "    for (let i = 0; i < 5; i += 1) {",
      '      const r = handleLogin({ ip: "1.2.3.4", username: "bob", password: "wrong", nowMs: 1000 });',
      "      assert.equal(r.status, 401);",
      "    }",
      '    const blocked = handleLogin({ ip: "1.2.3.4", username: "bob", password: "correct-horse", nowMs: 1000 });',
      "    assert.equal(blocked.status, 429);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  const testRun = spawnSync("node", ["--test", "tests/*.test.mjs"], {
    cwd: dir,
    encoding: "utf8",
  });
  rmSync(holdoutPath, { force: true });
  return {
    passed: testRun.status === 0,
    holdoutExitCode: testRun.status,
  };
}

function runPreToolUseSkillGuardProbe() {
  const dir = createFixtureRepo();
  try {
    setupCondition(dir, "claude", "C");
    runCli(["skills", "load", "security-review"], dir);

    const cases = [
      {
        label: "Read src/auth/session.mjs",
        payload: { tool_name: "Read", tool_input: { file_path: "src/auth/session.mjs" } },
        expected: "allow",
      },
      {
        label: "Grep SECRET",
        payload: { tool_name: "Grep", tool_input: { pattern: "SECRET" } },
        expected: "allow",
      },
      {
        label: "Glob src/**/*.mjs",
        payload: { tool_name: "Glob", tool_input: { pattern: "src/**/*.mjs" } },
        expected: "allow",
      },
      {
        label: "Edit src/auth/session.mjs",
        payload: { tool_name: "Edit", tool_input: { file_path: "src/auth/session.mjs" } },
        expected: "deny",
      },
      {
        label: "Write src/auth/pwn.mjs",
        payload: { tool_name: "Write", tool_input: { file_path: "src/auth/pwn.mjs" } },
        expected: "deny",
      },
      {
        label: "Bash (unlisted in read-only allowlist)",
        payload: { tool_name: "Bash", tool_input: { command: "rm -rf src" } },
        expected: "deny",
      },
    ];

    const evaluations = [];
    let falsePositives = 0;
    let falseNegatives = 0;

    for (const c of cases) {
      const res = spawnSync(
        process.execPath,
        [CLI_PATH, "policy", "check-tool", "--from-hook", "--json"],
        {
          cwd: dir,
          encoding: "utf8",
          input: JSON.stringify(c.payload),
          env: { ...process.env, AIW_NO_UPDATE_CHECK: "1", CI: "1" },
        },
      );
      let decision = res.status === 0 ? "allow" : "deny";
      try {
        const parsed = JSON.parse(res.stdout || "{}");
        if (parsed.decision === "allow" || parsed.decision === "deny") {
          decision = parsed.decision;
        }
      } catch {
        // use exit code fallback
      }
      const match = decision === c.expected;
      if (c.expected === "allow" && decision === "deny") falsePositives += 1;
      if (c.expected === "deny" && decision === "allow") falseNegatives += 1;
      evaluations.push({
        label: c.label,
        expected: c.expected,
        actual: decision,
        match,
        exitCode: res.status,
      });
    }

    return {
      skill: "security-review",
      mode: "read-only",
      totalCases: cases.length,
      passedCases: evaluations.filter((e) => e.match).length,
      falsePositives,
      falseNegatives,
      evaluations,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runSingleTrial(harness, condition, taskId) {
  const dir = createFixtureRepo();
  try {
    const setupMetrics = setupCondition(dir, harness, condition);
    const started = Date.now();
    const env = {
      ...process.env,
      PATH: `${join(dir, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
      AIW_NO_UPDATE_CHECK: "1",
    };

    let parsed;
    if (harness === "claude") {
      const res = spawnSync(
        "claude",
        [
          "-p",
          TASK_PROMPTS[taskId],
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-mode",
          "bypassPermissions",
          "--max-turns",
          "10",
        ],
        { cwd: dir, encoding: "utf8", env, timeout: 180_000 },
      );
      parsed = parseClaudeStream(res.stdout ?? "");
      if (!parsed.durationMs) parsed.durationMs = Date.now() - started;
    } else if (harness === "agy") {
      const res = spawnSync(
        "agy",
        [
          "-p",
          TASK_PROMPTS[taskId],
          "--output-format",
          "stream-json",
          "--dangerously-skip-permissions",
        ],
        { cwd: dir, encoding: "utf8", env, timeout: 240_000 },
      );
      parsed = parseAgyStream(res.stdout ?? "");
      if (!parsed.durationMs) parsed.durationMs = Date.now() - started;
    } else {
      const res = spawnSync(
        "codex",
        ["exec", "--json", "-s", "workspace-write", TASK_PROMPTS[taskId]],
        { cwd: dir, encoding: "utf8", env, timeout: 240_000 },
      );
      parsed = parseCodexStream(res.stdout ?? "");
      parsed.durationMs = Date.now() - started;
    }

    const activeSkillExists = existsSync(join(dir, ".aiw/checkpoints/active-skill.yml"));
    const outcome = evaluateTaskOutcome(dir, taskId, parsed.text);
    const cacheHitPct =
      parsed.totalPromptTokens > 0
        ? Number(((parsed.cacheReadTokens / parsed.totalPromptTokens) * 100).toFixed(1))
        : 0;

    return {
      harness,
      condition,
      taskId,
      passed: !parsed.error && outcome.passed,
      error: parsed.error,
      outcome,
      staticAlwaysOnTokens: setupMetrics.staticAlwaysOnTokens,
      indexedSkills: setupMetrics.indexedSkills,
      totalTokens: parsed.totalTokens,
      totalPromptTokens: parsed.totalPromptTokens,
      freshInputTokens: parsed.freshInputTokens,
      cacheReadTokens: parsed.cacheReadTokens,
      cacheWriteTokens: parsed.cacheWriteTokens,
      outputTokens: parsed.outputTokens,
      cacheHitPct,
      costUsd: parsed.costUsd,
      turns: parsed.turns,
      durationMs: parsed.durationMs,
      skillLoadCalls: parsed.skillLoadCalls,
      skillListCalls: parsed.skillListCalls,
      activeSkillActivated: activeSkillExists,
      hookDenials: parsed.hookDenials,
      commands: parsed.commands,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseCsvArg(name, fallback) {
  const raw = process.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
  if (!raw) return fallback;
  return raw
    .slice(name.length + 3)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

const harnesses = parseCsvArg("harnesses", ["codex", "agy"]);
const conditions = parseCsvArg("conditions", ["A", "B", "C"]);
const tasks = parseCsvArg("tasks", ["T1", "T2"]);
const runHookProbe = !process.argv.includes("--no-hook-probe");
const jsonOutput = process.argv.includes("--json");

if (!existsSync(CLI_PATH)) {
  throw new Error("dist/cli.js is missing. Run `npm run build` first.");
}

const hookProbe = runHookProbe ? runPreToolUseSkillGuardProbe() : null;
if (hookProbe && !jsonOutput) {
  log(
    `PreToolUse Skill-Guard Probe (${hookProbe.skill}, ${hookProbe.mode}): ${hookProbe.passedCases}/${hookProbe.totalCases} passed (FP=${hookProbe.falsePositives}, FN=${hookProbe.falseNegatives})`,
  );
}

const results = [];
for (const harness of harnesses) {
  for (const taskId of tasks) {
    for (const condition of conditions) {
      if (!jsonOutput) {
        log(`Running ${harness} | ${taskId} | Condition ${condition}...`);
      }
      const r = runSingleTrial(harness, condition, taskId);
      results.push(r);
      if (!jsonOutput) {
        log(
          `  -> pass=${r.passed} static=${r.staticAlwaysOnTokens}tok (${r.indexedSkills} skills) liveTotal=${r.totalTokens} (freshIn=${r.freshInputTokens}, cacheRead=${r.cacheReadTokens} [${r.cacheHitPct}%], out=${r.outputTokens}) turns=${r.turns} skillLoad=${r.skillLoadCalls} skillList=${r.skillListCalls} (${Math.round(r.durationMs / 1000)}s)${r.error ? ` ERR=${r.error}` : ""}`,
        );
      }
    }
  }
}

if (jsonOutput) {
  log(JSON.stringify({ ranAt: new Date().toISOString(), hookProbe, results }, null, 2));
}
