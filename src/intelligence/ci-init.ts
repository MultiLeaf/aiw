import { join } from "node:path";
import type { ProjectProfile } from "./profile.js";
import type { FileSystem } from "../core/types.js";

export const DEFAULT_CI_WORKFLOW_PATH = ".github/workflows/ai-workflow-ci.yml";
export const DEFAULT_CI_NODE_VERSIONS: readonly number[] = [22];

export type CiStepSpec = {
  name: string;
  run: string;
};

export type CiInitOptions = {
  outPath?: string;
  nodeVersions?: number[];
  includePolicy?: boolean;
  includeVerify?: boolean;
  includeSkillsTest?: boolean;
  defaultBranch?: string;
};

export type CiWorkflowPlan = {
  path: string;
  packageManager: string;
  nodeVersions: number[];
  includePolicy: boolean;
  includeVerify: boolean;
  includeSkillsTest: boolean;
  commands: CiStepSpec[];
  yaml: string;
};

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function normalizeFormatterCommandForCi(command: string): string {
  const cleaned = sanitizeSingleLine(command);
  if (/\bprettier\b/.test(cleaned) && /\s--write\b/.test(cleaned)) {
    return cleaned.replace(/\s--write\b/, " --check");
  }
  return cleaned;
}

function detectInstallCommand(
  packageManager: string,
  root: string,
  fs: FileSystem,
): { setupAction?: string[]; cache?: "npm" | "pnpm" | "yarn"; install?: string } {
  if (packageManager === "pnpm") {
    return {
      setupAction: ["      - uses: pnpm/action-setup@v4", "        with:", "          version: 9"],
      cache: "pnpm",
      install: fs.exists(join(root, "pnpm-lock.yaml"))
        ? "pnpm install --frozen-lockfile"
        : "pnpm install",
    };
  }
  if (packageManager === "yarn") {
    return {
      cache: "yarn",
      install: fs.exists(join(root, "yarn.lock"))
        ? "yarn install --frozen-lockfile"
        : "yarn install",
    };
  }
  if (packageManager === "bun") {
    return {
      setupAction: ["      - uses: oven-sh/setup-bun@v2"],
      install:
        fs.exists(join(root, "bun.lockb")) || fs.exists(join(root, "bun.lock"))
          ? "bun install --frozen-lockfile"
          : "bun install",
    };
  }
  if (packageManager === "npm" || fs.exists(join(root, "package.json"))) {
    return {
      cache: fs.exists(join(root, "package-lock.json")) ? "npm" : undefined,
      install: fs.exists(join(root, "package-lock.json")) ? "npm ci" : "npm install",
    };
  }
  return {};
}

function detectQualitySteps(profile: ProjectProfile): CiStepSpec[] {
  const steps: CiStepSpec[] = [];
  const seenCommands = new Set<string>();

  const pushUnique = (name: string, rawCommand: string | undefined): void => {
    if (!rawCommand) return;
    const command = sanitizeSingleLine(rawCommand);
    if (!command || seenCommands.has(command)) return;
    seenCommands.add(command);
    steps.push({ name, run: command });
  };

  if (profile.quality.formatter?.command) {
    pushUnique(
      `Check formatting (${profile.quality.formatter.name})`,
      normalizeFormatterCommandForCi(profile.quality.formatter.command),
    );
  }
  if (profile.quality.linter?.command) {
    pushUnique(`Lint (${profile.quality.linter.name})`, profile.quality.linter.command);
  }
  if (profile.quality.typecheck?.command) {
    pushUnique(`Typecheck (${profile.quality.typecheck.name})`, profile.quality.typecheck.command);
  }
  if (profile.testing?.command) {
    pushUnique(`Test (${profile.testing.name})`, profile.testing.command);
  }

  return steps;
}

function quoteYamlString(value: string): string {
  if (/^[a-zA-Z0-9._/@: -]+$/.test(value) && !value.startsWith("-") && !value.includes(": ")) {
    return value;
  }
  return JSON.stringify(value);
}

export function parseNodeVersionsOption(raw: string): number[] | undefined {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const parsed: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined;
    const version = Number(part);
    if (!Number.isSafeInteger(version) || version < 20 || version > 30) return undefined;
    if (!parsed.includes(version)) parsed.push(version);
  }
  return parsed;
}

export function buildCiWorkflowPlan(
  root: string,
  aiw: string,
  fs: FileSystem,
  profile: ProjectProfile,
  options: CiInitOptions = {},
): CiWorkflowPlan {
  const path = options.outPath ?? DEFAULT_CI_WORKFLOW_PATH;
  const nodeVersions =
    options.nodeVersions && options.nodeVersions.length > 0
      ? [...options.nodeVersions]
      : [...DEFAULT_CI_NODE_VERSIONS];
  const includePolicy =
    options.includePolicy !== undefined
      ? options.includePolicy
      : fs.exists(join(aiw, "organization.yml"));
  const includeVerify = options.includeVerify === true;
  const includeSkillsTest =
    options.includeSkillsTest !== undefined
      ? options.includeSkillsTest
      : fs.exists(join(aiw, "eval/skill-tests.yml"));
  const defaultBranch = options.defaultBranch ?? "main";

  const pmInfo = detectInstallCommand(profile.packageManager, root, fs);
  const qualitySteps = detectQualitySteps(profile);
  const aiwSteps: CiStepSpec[] = [
    { name: "AI Workflow health check", run: "npx --yes @multileaf/ai-workflow doctor" },
  ];
  if (includePolicy) {
    aiwSteps.push({
      name: "AI Workflow organization policy gate",
      run: "npx --yes @multileaf/ai-workflow policy check",
    });
  }
  if (includeVerify) {
    aiwSteps.push({
      name: "AI Workflow verification",
      run: "npx --yes @multileaf/ai-workflow verify",
    });
  }
  if (includeSkillsTest) {
    aiwSteps.push({
      name: "AI Workflow skills evaluation",
      run: "npx --yes @multileaf/ai-workflow skills test --compact",
    });
  }

  const allCommands: CiStepSpec[] = [...qualitySteps, ...aiwSteps];
  const lines: string[] = [
    "name: AI Workflow CI",
    "",
    "on:",
    "  push:",
    `    branches: [${quoteYamlString(defaultBranch)}]`,
    "  pull_request:",
    "",
    "permissions:",
    "  contents: read",
    "",
    "concurrency:",
    "  group: aiw-ci-${{ github.workflow }}-${{ github.ref }}",
    "  cancel-in-progress: true",
    "",
    "jobs:",
    "  quality:",
    "    runs-on: ubuntu-latest",
  ];

  if (nodeVersions.length > 1) {
    lines.push(
      "    strategy:",
      "      fail-fast: false",
      "      matrix:",
      `        node-version: [${nodeVersions.join(", ")}]`,
    );
  }

  lines.push("    steps:", "      - uses: actions/checkout@v5");

  if (pmInfo.setupAction) {
    lines.push(...pmInfo.setupAction);
  }

  lines.push("      - uses: actions/setup-node@v5", "        with:");
  if (nodeVersions.length > 1) {
    lines.push("          node-version: ${{ matrix.node-version }}");
  } else {
    lines.push(`          node-version: ${nodeVersions[0]}`);
  }
  if (pmInfo.cache) {
    lines.push(`          cache: ${pmInfo.cache}`);
  }

  if (profile.runtime.languages.includes("python")) {
    lines.push(
      "      - uses: actions/setup-python@v5",
      "        with:",
      '          python-version: "3.12"',
    );
  }
  if (profile.runtime.languages.includes("go")) {
    lines.push(
      "      - uses: actions/setup-go@v5",
      "        with:",
      '          go-version: "1.23"',
    );
  }

  if (pmInfo.install) {
    lines.push(
      "      - name: Install dependencies",
      `        run: ${quoteYamlString(pmInfo.install)}`,
    );
  }

  for (const step of allCommands) {
    lines.push(
      `      - name: ${quoteYamlString(step.name)}`,
      `        run: ${quoteYamlString(step.run)}`,
    );
  }

  return {
    path,
    packageManager: profile.packageManager,
    nodeVersions,
    includePolicy,
    includeVerify,
    includeSkillsTest,
    commands: allCommands,
    yaml: `${lines.join("\n")}\n`,
  };
}
