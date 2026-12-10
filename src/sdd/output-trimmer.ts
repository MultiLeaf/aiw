import { join } from "node:path";
import type { FileSystem } from "../core/types.js";

/**
 * Deterministic Output Trimmer for Quality Gates & Verification (V160-003).
 *
 * Extracts compact, structured failure diagnostics (failing test names,
 * file:line locations, error/rule codes, assertion diffs, and minimal stack
 * frames) from noisy test, lint, and typecheck runs (`vitest`, `jest`,
 * `node --test`, `pytest`, `go test`, `eslint`, `tsc`) while persisting full
 * raw logs under `.aiw/logs/` for deep inspection on demand.
 */

export type TrimRunner =
  "vitest" | "jest" | "node-test" | "pytest" | "go-test" | "eslint" | "tsc" | "generic";

export type TrimmedFailure = {
  title: string;
  location?: string;
  ruleOrCode?: string;
  assertion?: string;
  stack?: string[];
};

export type TrimmedOutputReport = {
  schema: 1;
  runner: TrimRunner;
  passed: boolean;
  summary: string;
  totalLines: number;
  rawChars: number;
  trimmedChars: number;
  rawEstimatedTokens: number;
  trimmedEstimatedTokens: number;
  savedTokens: number;
  savedPct: number;
  truncatedFailures: number;
  failures: TrimmedFailure[];
  rawLogPath?: string;
  formatted: string;
};

export type TrimOutputOptions = {
  command?: string;
  runner?: TrimRunner;
  exitCode?: number;
  rawLogPath?: string;
  maxFailures?: number;
  maxStackFrames?: number;
};

const MAX_DEFAULT_FAILURES = 12;
const MAX_DEFAULT_STACK_FRAMES = 3;
const MAX_ASSERTION_CHARS = 240;

/** Strip ANSI color/cursor escape sequences deterministically. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g, "");
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function clampLine(text: string, maxChars = MAX_ASSERTION_CHARS): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 3)}...`;
}

export function detectRunner(command?: string, rawOutput?: string): TrimRunner {
  const cmd = (command ?? "").toLowerCase();
  if (/\bvitest\b/.test(cmd)) return "vitest";
  if (/\bjest\b/.test(cmd)) return "jest";
  if (/\bnode\b[^\n]*--test\b/.test(cmd)) return "node-test";
  if (/\bpytest\b/.test(cmd)) return "pytest";
  if (/\bgo\s+test\b/.test(cmd)) return "go-test";
  if (/\beslint\b/.test(cmd)) return "eslint";
  if (/\btsc\b/.test(cmd)) return "tsc";

  const text = stripAnsi(rawOutput ?? "");
  if (/^\s*[^\s(]+\(\d+,\d+\):\s+error\s+TS\d+:/m.test(text) || /error\s+TS\d+:/m.test(text)) {
    return "tsc";
  }
  if (
    /^\s*\d+:\d+\s+(?:error|warning)\s+.+\s+[@a-z0-9/_-]+$/m.test(text) &&
    /problems?\s+\(\d+\s+errors?/i.test(text)
  ) {
    return "eslint";
  }
  if (/^\s*RUN\s+v\d+\.\d+/m.test(text) || /Test Files\s+\d+\s+failed/m.test(text)) {
    return "vitest";
  }
  if (/Test Suites:\s+\d+/m.test(text) || /^\s*●\s+/m.test(text)) {
    return "jest";
  }
  if (/^---\s+FAIL:\s+/m.test(text) || /^FAIL\t\S+/m.test(text)) {
    return "go-test";
  }
  if (/^={3,}\s+FAILURES\s+={3,}/m.test(text) || /^FAILED\s+\S+::\S+/m.test(text)) {
    return "pytest";
  }
  if (/^not ok\s+\d+\s+-/m.test(text) || /^#\s+tests\s+\d+/m.test(text)) {
    return "node-test";
  }
  return "generic";
}

function isNoiseStackFrame(line: string): boolean {
  return /node_modules|node:internal|internal\/modules|vitest\/dist|jest-circus|jest-runner/.test(
    line,
  );
}

function extractVitestFailures(
  lines: string[],
  maxStack: number,
): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  let summary: string | undefined;

  for (const line of lines) {
    if (/^\s*(?:Test Files|Tests)\s+/.test(line)) {
      summary = summary ? `${summary} | ${line.trim()}` : line.trim();
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const failMatch = /^\s*FAIL\s+(.+?)\s*$/.exec(lines[i]);
    if (!failMatch) continue;
    const header = failMatch[1].trim();
    // Skip summary banner lines if any
    if (/^Tests?\b/i.test(header)) continue;

    let location: string | undefined;
    const assertionParts: string[] = [];
    const stack: string[] = [];

    for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
      const cur = lines[j];
      if (/^\s*FAIL\s+/.test(cur) || /^\s*⎯{4,}/.test(cur) || /^\s*Test Files\s+/.test(cur)) {
        break;
      }
      const trimmed = cur.trim();
      if (!trimmed) continue;

      const locMatch = /^[❯>]\s+([^\s]+\.[a-z0-9]+:\d+(?::\d+)?)/i.exec(trimmed);
      if (locMatch) {
        if (!location) location = locMatch[1];
        else if (stack.length < maxStack && !isNoiseStackFrame(locMatch[1])) {
          stack.push(locMatch[1]);
        }
        continue;
      }

      if (
        /^(?:AssertionError|Error|TypeError|ReferenceError|RangeError|SyntaxError):/.test(
          trimmed,
        ) ||
        /^expected\b/i.test(trimmed) ||
        /^[-+]\s+\S/.test(trimmed)
      ) {
        if (assertionParts.length < 3) assertionParts.push(trimmed);
        continue;
      }

      if (/^at\s+/.test(trimmed) && !isNoiseStackFrame(trimmed) && stack.length < maxStack) {
        stack.push(trimmed);
      }
    }

    failures.push({
      title: header,
      ...(location ? { location } : {}),
      ...(assertionParts.length > 0 ? { assertion: clampLine(assertionParts.join(" | ")) } : {}),
      ...(stack.length > 0 ? { stack } : {}),
    });
  }

  return { failures, ...(summary ? { summary } : {}) };
}

function extractJestFailures(
  lines: string[],
  maxStack: number,
): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  let summary: string | undefined;
  let currentFile = "";

  for (const line of lines) {
    if (/^\s*(?:Test Suites|Tests):/.test(line)) {
      summary = summary ? `${summary} | ${line.trim()}` : line.trim();
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const fileMatch = /^\s*FAIL\s+([^\s]+)\s*$/.exec(lines[i]);
    if (fileMatch) {
      currentFile = fileMatch[1];
      continue;
    }
    const bulletMatch = /^\s*●\s+(.+?)\s*$/.exec(lines[i]);
    if (!bulletMatch) continue;
    const title = currentFile ? `${currentFile} > ${bulletMatch[1]}` : bulletMatch[1];
    let location: string | undefined;
    const assertionParts: string[] = [];
    const stack: string[] = [];

    for (let j = i + 1; j < Math.min(lines.length, i + 35); j += 1) {
      const trimmed = lines[j].trim();
      if (/^●\s+/.test(trimmed) || /^FAIL\s+/.test(trimmed) || /^Test Suites:/.test(trimmed)) {
        break;
      }
      if (!trimmed) continue;
      if (
        /^(?:expect\(|Expected:|Received:|Error:|AssertionError:|TypeError:)/.test(trimmed) &&
        assertionParts.length < 3
      ) {
        assertionParts.push(trimmed);
        continue;
      }
      if (/^at\s+/.test(trimmed) && !isNoiseStackFrame(trimmed)) {
        const parenLoc =
          /\(([^)]+:\d+:\d+)\)/.exec(trimmed)?.[1] ?? /at\s+(\S+:\d+:\d+)/.exec(trimmed)?.[1];
        if (!location && parenLoc) location = parenLoc;
        if (stack.length < maxStack) stack.push(trimmed);
      }
    }

    failures.push({
      title,
      ...(location ? { location } : {}),
      ...(assertionParts.length > 0 ? { assertion: clampLine(assertionParts.join(" | ")) } : {}),
      ...(stack.length > 0 ? { stack } : {}),
    });
  }

  return { failures, ...(summary ? { summary } : {}) };
}

function extractNodeTestFailures(
  lines: string[],
  maxStack: number,
): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  const summaryParts: string[] = [];

  for (const line of lines) {
    const sumMatch = /^#\s+(tests|pass|fail)\s+(\d+)/.exec(line.trim());
    if (sumMatch) summaryParts.push(`${sumMatch[1]}=${sumMatch[2]}`);
  }

  for (let i = 0; i < lines.length; i += 1) {
    const match =
      /^\s*not ok\s+\d+\s+-\s+(.+?)\s*$/.exec(lines[i]) ??
      /^\s*✖\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/.exec(lines[i]);
    if (!match) continue;
    const title = match[1].trim();
    let location: string | undefined;
    const assertionParts: string[] = [];
    const stack: string[] = [];

    for (let j = i + 1; j < Math.min(lines.length, i + 30); j += 1) {
      const trimmed = lines[j].trim();
      if (
        /^(?:ok|not ok)\s+\d+/.test(trimmed) ||
        /^[✔✖]\s+/.test(trimmed) ||
        /^#\s+tests\s+/.test(trimmed)
      ) {
        break;
      }
      const loc = /^location:\s*['"]?([^'"]+)['"]?/.exec(trimmed)?.[1];
      if (loc && !location) {
        location = loc;
        continue;
      }
      if (
        /^(?:error|code|actual|expected|AssertionError|Error):/i.test(trimmed) &&
        assertionParts.length < 3
      ) {
        assertionParts.push(trimmed);
        continue;
      }
      if (/^at\s+/.test(trimmed) && !isNoiseStackFrame(trimmed) && stack.length < maxStack) {
        stack.push(trimmed);
      }
    }

    failures.push({
      title,
      ...(location ? { location } : {}),
      ...(assertionParts.length > 0 ? { assertion: clampLine(assertionParts.join(" | ")) } : {}),
      ...(stack.length > 0 ? { stack } : {}),
    });
  }

  return {
    failures,
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(", ") } : {}),
  };
}

function extractPytestFailures(
  lines: string[],
  maxStack: number,
): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  let summary: string | undefined;
  const byTitle = new Map<string, TrimmedFailure>();

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^={2,}\s+.*\b(?:failed|passed)\b.*={2,}$/.test(trimmed)) {
      summary = trimmed.replace(/^=+\s*|\s*=+$/g, "");
      continue;
    }
    const shortFail = /^FAILED\s+(\S+)(?:\s+-\s+(.+))?$/.exec(trimmed);
    if (shortFail) {
      const title = shortFail[1];
      const existing = byTitle.get(title);
      if (existing) {
        if (!existing.assertion && shortFail[2]) existing.assertion = clampLine(shortFail[2]);
      } else {
        const entry: TrimmedFailure = {
          title,
          ...(shortFail[2] ? { assertion: clampLine(shortFail[2]) } : {}),
        };
        byTitle.set(title, entry);
        failures.push(entry);
      }
      continue;
    }
    const sectionMatch = /^_{3,}\s+(.+?)\s+_{3,}$/.exec(trimmed);
    if (sectionMatch) {
      const title = sectionMatch[1].trim();
      let location: string | undefined;
      const assertionParts: string[] = [];
      const stack: string[] = [];
      for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
        const next = lines[j].trim();
        if (/^_{3,}\s+/.test(next) || /^={3,}\s+/.test(next)) break;
        if (/^E\s+/.test(next) && assertionParts.length < 3) {
          assertionParts.push(next.replace(/^E\s+/, ""));
          continue;
        }
        const pyLoc = /^([^\s:]+\.py:\d+):\s*(.*)$/.exec(next);
        if (pyLoc) {
          if (!location) location = pyLoc[1];
          else if (stack.length < maxStack) stack.push(pyLoc[1]);
          if (pyLoc[2] && assertionParts.length < 3) assertionParts.push(pyLoc[2]);
        }
      }
      const entry: TrimmedFailure = {
        title,
        ...(location ? { location } : {}),
        ...(assertionParts.length > 0 ? { assertion: clampLine(assertionParts.join(" | ")) } : {}),
        ...(stack.length > 0 ? { stack } : {}),
      };
      byTitle.set(title, entry);
      failures.push(entry);
    }
  }

  return { failures, ...(summary ? { summary } : {}) };
}

function extractGoTestFailures(
  lines: string[],
  maxStack: number,
): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  const failedPkgs: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const pkgFail = /^FAIL\s+(\S+)\s+/.exec(lines[i]);
    if (pkgFail) {
      failedPkgs.push(pkgFail[1]);
      continue;
    }
    const testFail = /^---\s+FAIL:\s+(\S+)/.exec(lines[i].trim());
    if (!testFail) continue;
    const title = testFail[1];
    let location: string | undefined;
    const assertionParts: string[] = [];
    const stack: string[] = [];

    for (let j = i + 1; j < Math.min(lines.length, i + 25); j += 1) {
      const next = lines[j].trim();
      if (/^---\s+(?:FAIL|PASS):/.test(next) || /^FAIL\s+/.test(next) || /^=== RUN/.test(next)) {
        break;
      }
      const locMatch = /^([^\s:]+\.go:\d+):\s*(.+)$/.exec(next);
      if (locMatch) {
        if (!location) location = locMatch[1];
        else if (stack.length < maxStack) stack.push(locMatch[1]);
        if (assertionParts.length < 3) assertionParts.push(locMatch[2]);
      }
    }

    failures.push({
      title,
      ...(location ? { location } : {}),
      ...(assertionParts.length > 0 ? { assertion: clampLine(assertionParts.join(" | ")) } : {}),
      ...(stack.length > 0 ? { stack } : {}),
    });
  }

  return {
    failures,
    ...(failedPkgs.length > 0 ? { summary: `failed packages: ${failedPkgs.join(", ")}` } : {}),
  };
}

function extractEslintFailures(lines: string[]): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  let currentFile = "";
  let summary: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^✖\s+\d+\s+problems?/.test(trimmed)) {
      summary = trimmed;
      continue;
    }
    const diag = /^(\d+:\d+)\s+(error|warning)\s+(.+?)\s{2,}([@a-z0-9/_-]+)$/i.exec(trimmed);
    if (diag) {
      // Prioritize errors over warnings to keep output compact
      if (diag[2].toLowerCase() === "error") {
        failures.push({
          title: currentFile ? `${currentFile}:${diag[1]}` : diag[1],
          location: currentFile ? `${currentFile}:${diag[1]}` : diag[1],
          ruleOrCode: diag[4],
          assertion: clampLine(diag[3]),
        });
      }
      continue;
    }
    if (!line.startsWith(" ") && /\.[a-z]{1,5}$/i.test(trimmed) && !trimmed.includes(" ")) {
      currentFile = trimmed;
    }
  }

  return { failures, ...(summary ? { summary } : {}) };
}

function extractTscFailures(lines: string[]): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  let summary: string | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    const paren = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/.exec(trimmed);
    if (paren) {
      const location = `${paren[1]}:${paren[2]}:${paren[3]}`;
      failures.push({
        title: `${location} (${paren[4]})`,
        location,
        ruleOrCode: paren[4],
        assertion: clampLine(paren[5]),
      });
      continue;
    }
    const colon = /^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s+(.+)$/.exec(trimmed);
    if (colon) {
      const location = `${colon[1]}:${colon[2]}:${colon[3]}`;
      failures.push({
        title: `${location} (${colon[4]})`,
        location,
        ruleOrCode: colon[4],
        assertion: clampLine(colon[5]),
      });
      continue;
    }
    if (/^Found\s+\d+\s+errors?/i.test(trimmed)) {
      summary = trimmed;
    }
  }

  return { failures, ...(summary ? { summary } : {}) };
}

function extractGenericFailures(lines: string[]): {
  failures: TrimmedFailure[];
  summary?: string;
} {
  const failures: TrimmedFailure[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/\b(?:error|fail(?:ed|ure)?|exception|assert(?:ion)?|panic|fatal)\b/i.test(trimmed)) {
      const norm = clampLine(trimmed);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const locMatch = /([^\s():]+\.[a-z0-9]{1,5}:\d+(?::\d+)?)/i.exec(trimmed);
      failures.push({
        title: locMatch ? locMatch[1] : norm.slice(0, 80),
        ...(locMatch ? { location: locMatch[1] } : {}),
        assertion: norm,
      });
    }
  }
  return { failures };
}

/**
 * Deterministically trim raw test/lint/typecheck output into compact,
 * actionable failure diagnostics with measured character and estimated-token savings.
 */
export function trimCommandOutput(
  rawOutput: string,
  options: TrimOutputOptions = {},
): TrimmedOutputReport {
  const cleaned = stripAnsi(rawOutput);
  const lines = cleaned.split(/\r?\n/);
  const runner = options.runner ?? detectRunner(options.command, cleaned);
  const maxFailures = options.maxFailures ?? MAX_DEFAULT_FAILURES;
  const maxStack = options.maxStackFrames ?? MAX_DEFAULT_STACK_FRAMES;

  let extracted: { failures: TrimmedFailure[]; summary?: string };
  if (runner === "vitest") extracted = extractVitestFailures(lines, maxStack);
  else if (runner === "jest") extracted = extractJestFailures(lines, maxStack);
  else if (runner === "node-test") extracted = extractNodeTestFailures(lines, maxStack);
  else if (runner === "pytest") extracted = extractPytestFailures(lines, maxStack);
  else if (runner === "go-test") extracted = extractGoTestFailures(lines, maxStack);
  else if (runner === "eslint") extracted = extractEslintFailures(lines);
  else if (runner === "tsc") extracted = extractTscFailures(lines);
  else extracted = extractGenericFailures(lines);

  const passed =
    options.exitCode !== undefined ? options.exitCode === 0 : extracted.failures.length === 0;
  const shownFailures = extracted.failures.slice(0, maxFailures);
  const truncatedFailures = Math.max(0, extracted.failures.length - shownFailures.length);

  const summary =
    extracted.summary ??
    (passed
      ? `passed (${lines.length} raw lines)`
      : `${extracted.failures.length || 1} failure(s) detected`);

  const outLines: string[] = [];
  const rawChars = rawOutput.length;
  const rawEstimatedTokens = estimateTokens(rawOutput);

  if (passed) {
    outLines.push(`PASS [${runner}] ${summary}`);
    if (options.rawLogPath) outLines.push(`raw_log: ${options.rawLogPath}`);
  } else {
    outLines.push(
      `FAIL [${runner}] ${summary}${options.rawLogPath ? ` | raw_log: ${options.rawLogPath}` : ""}`,
    );
    if (shownFailures.length === 0) {
      const tail = lines
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-5);
      for (const tailLine of tail) outLines.push(`  ${clampLine(tailLine)}`);
    } else {
      shownFailures.forEach((failure, idx) => {
        const locPrefix =
          failure.location && !failure.title.includes(failure.location)
            ? `${failure.location} — `
            : "";
        const ruleSuffix = failure.ruleOrCode ? ` [${failure.ruleOrCode}]` : "";
        outLines.push(`${idx + 1}. ${locPrefix}${failure.title}${ruleSuffix}`);
        if (failure.assertion) outLines.push(`   ${failure.assertion}`);
        if (failure.stack && failure.stack.length > 0) {
          for (const frame of failure.stack) outLines.push(`   ${frame}`);
        }
      });
      if (truncatedFailures > 0) {
        outLines.push(
          `... +${truncatedFailures} more failure(s)${options.rawLogPath ? ` (see ${options.rawLogPath})` : ""}`,
        );
      }
    }
  }

  let formatted = outLines.join("\n");
  const initialTokens = estimateTokens(formatted);
  const initialSavedPct =
    rawEstimatedTokens > 0
      ? Number(
          ((Math.max(0, rawEstimatedTokens - initialTokens) / rawEstimatedTokens) * 100).toFixed(1),
        )
      : 0;

  // Append compact savings metric when trimming meaningfully reduced output
  if (rawEstimatedTokens > 20) {
    formatted = `${formatted}\ntrimmed: ${lines.length} lines (~${rawEstimatedTokens} -> ~${initialTokens} est. tok, -${initialSavedPct}%)`;
  }

  const trimmedEstimatedTokens = estimateTokens(formatted);
  const savedTokens = Math.max(0, rawEstimatedTokens - trimmedEstimatedTokens);
  const savedPct =
    rawEstimatedTokens > 0 ? Number(((savedTokens / rawEstimatedTokens) * 100).toFixed(1)) : 0;

  return {
    schema: 1,
    runner,
    passed,
    summary,
    totalLines: lines.length,
    rawChars,
    trimmedChars: formatted.length,
    rawEstimatedTokens,
    trimmedEstimatedTokens,
    savedTokens,
    savedPct,
    truncatedFailures,
    failures: shownFailures,
    ...(options.rawLogPath ? { rawLogPath: options.rawLogPath } : {}),
    formatted,
  };
}

/**
 * Persist unmodified raw check output under `.aiw/logs/<label>.log` and return the repo-relative path.
 */
export function persistRawCheckLog(
  fs: FileSystem,
  aiw: string,
  label: string,
  rawOutput: string,
): string {
  const safeLabel = label.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "check";
  const relPath = `.aiw/logs/${safeLabel}.log`;
  fs.write(join(aiw, "logs", `${safeLabel}.log`), rawOutput);
  return relPath;
}
