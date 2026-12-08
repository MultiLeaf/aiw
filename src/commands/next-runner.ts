import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { assessRisk, collectWorkingTreeChanges, hasCoveringTest } from "../sdd/risk-assess.js";
import type { CommandResult, FileSystem, HumanApprovalStage } from "../core/types.js";
import { resolveNextStep, type NextStepAdvice } from "../sdd/workflow-lifecycle.js";
import type { CommandContext } from "./types.js";
import { readWorkflowState } from "../sdd/workflow-state.js";

const LOW_RISK_TITLE_PATTERN =
  /\b(typo|docs?|readme|comment|formatting|format|lint|copyedit|changelog|chore)\b/i;
const HIGH_RISK_TITLE_PATTERN =
  /\b(auth|security|secret|token|migration|schema|database|breaking|refactor|architecture|concurrency|payment|billing|deploy|release)\b/i;

export type AutoLaneDecision = {
  lane: "light" | "adaptive" | "full";
  reason: string;
  riskTier?: "passive" | "medium" | "high";
  changedPaths: number;
};

const AIW_MANAGED_PATH_PATTERN =
  /^(?:\.aiw|\.agents|\.claude|\.cursor|\.gemini)\/|^\.context\/adrs\/INDEX\.md$/;

/**
 * Deterministically selects `light`, `adaptive`, or `full` lane for `aiw task start --auto`.
 * - Clearly passive/docs/chore -> `light`
 * - High-risk diff or high-risk title keywords -> `full`
 * - Clean working tree or medium diff without high-risk signals -> `adaptive` (scales on real evidence)
 */
export function classifyAutoLane(root: string, fs: FileSystem, title?: string): AutoLaneDecision {
  const paths = (collectWorkingTreeChanges(root) ?? []).filter(
    (path) => !AIW_MANAGED_PATH_PATTERN.test(path.replaceAll("\\", "/")),
  );
  const highRiskTitle = Boolean(title && HIGH_RISK_TITLE_PATTERN.test(title));
  const lowRiskTitle = Boolean(title && LOW_RISK_TITLE_PATTERN.test(title));

  if (paths.length > 0) {
    const assessment = assessRisk(
      paths.map((path) => ({ path })),
      { hasCoveringTest: hasCoveringTest(root, fs) },
    );
    if (assessment.tier === "passive" && !highRiskTitle) {
      return {
        lane: "light",
        riskTier: assessment.tier,
        changedPaths: paths.length,
        reason: `auto: passive working-tree changes (${paths.length} path(s), risk tier passive)`,
      };
    }
    const detail = assessment.reasons
      .slice(0, 2)
      .map((reason) => reason.code)
      .join(", ");
    if (assessment.tier === "high" || highRiskTitle) {
      return {
        lane: "full",
        riskTier: assessment.tier,
        changedPaths: paths.length,
        reason: highRiskTitle
          ? `auto: high-risk task scope in title (working tree risk tier: ${assessment.tier})`
          : `auto: working-tree risk tier is ${assessment.tier}${detail ? ` (${detail})` : ""}`,
      };
    }
    return {
      lane: "adaptive",
      riskTier: assessment.tier,
      changedPaths: paths.length,
      reason: `auto: adaptive lane for medium-risk working tree (${paths.length} path(s)); scales stages on evidence`,
    };
  }

  if (lowRiskTitle && !highRiskTitle) {
    return {
      lane: "light",
      changedPaths: 0,
      reason: "auto: low-risk docs/chore task scope with clean working tree",
    };
  }

  if (highRiskTitle) {
    return {
      lane: "full",
      changedPaths: 0,
      reason: "auto: high-risk scope keywords detected in title",
    };
  }

  return {
    lane: "adaptive",
    changedPaths: 0,
    reason:
      "auto: adaptive lane (starts light and scales stages on real scope/risk evidence via `aiw scope check`)",
  };
}

function scaffoldSubcommand(
  stage: HumanApprovalStage,
  title: string,
  ticket?: string,
): string[] | undefined {
  switch (stage) {
    case "brainstorming":
      return ["brainstorm", `--title=${title}`];
    case "product-requirements":
      return ["prd", `--title=${title}`];
    case "specification":
      return ticket
        ? ["spec", `--ticket=${ticket}`, `--title=${title}`]
        : ["spec", `--title=${title}`];
    case "plan":
      return ["plan", `--title=${title}`];
    case "traceability":
      return ["trace"];
    case "pr":
      return ["pr", `--title=${title}`];
    case "diagnosis":
      return ["diagnosis", `--title=${title}`];
    case "assessment":
      return ["assess", `--title=${title}`];
    case "technical-design":
    case "implementation":
    case "verification":
    case "review":
      return undefined;
  }
}

function formatRunPreview(
  advice: NextStepAdvice,
  plannedArgs: string[] | undefined,
  requiresHuman: boolean,
): string {
  return [
    `Next state: ${advice.state}${advice.stage ? ` (${advice.stage})` : ""}`,
    `Why: ${advice.reason}`,
    plannedArgs
      ? `Dry-run would execute: aiw ${plannedArgs.join(" ")}`
      : requiresHuman
        ? `Dry-run requires human decision: ${advice.command}`
        : `Dry-run guidance (manual authoring): ${advice.command}`,
  ].join("\n");
}

export async function runNextStep(
  ctx: CommandContext,
  options: { dryRun: boolean; json: boolean },
): Promise<CommandResult> {
  const { root, aiw, fs, services, runSubcommand } = ctx;
  if (!runSubcommand) return { exitCode: 1, error: "Next runner requires subcommand dispatcher." };

  const advice = resolveNextStep(fs, root, aiw);
  const interactive = !options.dryRun && !options.json && Boolean(services.prompt || stdin.isTTY);

  let terminal: ReturnType<typeof createInterface> | undefined;
  const ask: ((question: string) => Promise<string>) | undefined = interactive
    ? (services.prompt ??
      (() => {
        terminal = createInterface({ input: stdin, output: stdout });
        return (question: string): Promise<string> => terminal!.question(question);
      })())
    : undefined;

  try {
    if (advice.state === "not-installed") {
      const payload = { ...advice, executed: false };
      return {
        exitCode: 1,
        ...(options.json
          ? { output: JSON.stringify(payload, null, 2) }
          : { error: "AI Workflow is not installed yet. Run `aiw setup` to initialize it." }),
      };
    }

    if (advice.state === "no-active-workflow") {
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, requiresHuman: true }, null, 2)
            : formatRunPreview(advice, undefined, true),
        };
      }
      if (!ask) {
        return {
          exitCode: 1,
          error:
            'No SDD workflow is active. Start one with `aiw task start --auto --title="<task>"`.',
        };
      }
      const ticket = (await ask("Ticket ID (press Enter for local LOCAL-###): ")).trim();
      const title = (await ask("Task title: ")).trim();
      const startArgs = [
        "task",
        "start",
        "--auto",
        ...(ticket ? [`--ticket=${ticket}`] : ["--no-ticket"]),
        ...(title ? [`--title=${title}`] : []),
      ];
      return await runSubcommand(startArgs);
    }

    if (advice.state === "scope-escalation-pending") {
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, requiresHuman: true }, null, 2)
            : formatRunPreview(advice, undefined, true),
        };
      }
      if (!ask) {
        return {
          exitCode: 1,
          error: `Scope escalation awaits human decision. ${advice.reason}\nRun: ${advice.command}`,
        };
      }
      const decision = (
        await ask(
          `Scope growth detected (${advice.reason}). [a]ccept escalation / [k]eep current plan / [q]uit: `,
        )
      )
        .trim()
        .toLowerCase();
      if (decision === "a" || decision === "accept") {
        return await runSubcommand(["scope", "accept"]);
      }
      if (decision === "k" || decision === "keep") {
        const reason = (await ask("Reason for keeping current plan without escalating: ")).trim();
        if (!reason) return { exitCode: 1, error: "Reason is required to keep current scope." };
        return await runSubcommand(["scope", "keep", `--reason=${reason}`]);
      }
      return { exitCode: 0, output: "No scope decision recorded; workflow unchanged." };
    }

    if (advice.state === "light-evidence-needed") {
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, requiresHuman: true }, null, 2)
            : formatRunPreview(advice, undefined, true),
        };
      }
      if (!ask) {
        return {
          exitCode: 1,
          error: `Light-lane evidence required. Run: ${advice.command}`,
        };
      }
      const validation = (await ask("Validation command and observed result: ")).trim();
      if (!validation) return { exitCode: 1, error: "Validation evidence cannot be empty." };
      return await runSubcommand(["task", "evidence", `--validation=${validation}`]);
    }

    if (advice.state === "ready-to-complete") {
      const planned = ["workflow", "complete"];
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, plannedArgs: planned }, null, 2)
            : formatRunPreview(advice, planned, false),
        };
      }
      return await runSubcommand(planned);
    }

    if (advice.state === "ready-for-gate" || advice.state === "stage-revision-needed") {
      const planned = ["gate", advice.stage!];
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, plannedArgs: planned }, null, 2)
            : formatRunPreview(advice, planned, false),
        };
      }
      return await runSubcommand(planned);
    }

    if (advice.state === "artifact-missing") {
      const { session } = readWorkflowState(aiw, fs, false);
      const fallbackTitle = session.title ?? session.ticket ?? advice.stage!;
      const planned = scaffoldSubcommand(advice.stage!, fallbackTitle, session.ticket);

      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, plannedArgs: planned }, null, 2)
            : formatRunPreview(advice, planned, false),
        };
      }

      if (ask && advice.optionalSkipCommand) {
        const choice = (
          await ask(
            `Stage ${advice.stage} is optional. [c]reate scaffold / [s]kip / [q]uit (default: c): `,
          )
        )
          .trim()
          .toLowerCase();
        if (choice === "q" || choice === "quit")
          return { exitCode: 0, output: "Cancelled; workflow unchanged." };
        if (choice === "s" || choice === "skip") {
          const reason = (await ask(`Reason for skipping ${advice.stage}: `)).trim();
          if (!reason) return { exitCode: 1, error: "Skip reason is required." };
          return await runSubcommand(["skip", advice.stage!, `--reason=${reason}`]);
        }
      }

      if (!planned) {
        return {
          exitCode: 0,
          output:
            `Stage ${advice.stage} requires authoring ${advice.artifactPath} directly (no automatic scaffold).\n` +
            `Next: ${advice.command}`,
        };
      }
      return await runSubcommand(planned);
    }

    if (advice.state === "awaiting-human-approval") {
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, requiresHuman: true }, null, 2)
            : formatRunPreview(advice, undefined, true),
        };
      }
      if (!ask) {
        return {
          exitCode: 1,
          error: `Stage ${advice.stage} requires explicit human approval. Run interactively or execute \`aiw approve ${advice.stage}\` / \`aiw reject ${advice.stage} --reason="..."\`.`,
        };
      }
      const decision = (
        await ask(
          `Stage ${advice.stage} (${advice.artifactPath}) passed quality gate. [a]pprove / [r]eject / [c]ancel: `,
        )
      )
        .trim()
        .toLowerCase();
      if (decision === "a" || decision === "approve") {
        return await runSubcommand(["approve", advice.stage!]);
      }
      if (decision === "r" || decision === "reject") {
        const reason = (await ask(`Rejection reason for ${advice.stage}: `)).trim();
        if (!reason) return { exitCode: 1, error: "Rejection reason is required." };
        return await runSubcommand(["reject", advice.stage!, `--reason=${reason}`]);
      }
      return { exitCode: 0, output: "Cancelled; no approval decision recorded." };
    }

    if (advice.state === "stage-escalated") {
      if (options.dryRun) {
        return {
          exitCode: 0,
          output: options.json
            ? JSON.stringify({ ...advice, dryRun: true, requiresHuman: true }, null, 2)
            : formatRunPreview(advice, undefined, true),
        };
      }
      if (!ask) {
        return {
          exitCode: 1,
          error: `Stage ${advice.stage} is escalated and requires explicit human retry authorization. Run \`aiw resolve --stage=${advice.stage}\`.`,
        };
      }
      const reply = (await ask(`Stage ${advice.stage} is escalated. Authorize human retry? [y/N] `))
        .trim()
        .toLowerCase();
      if (reply === "y" || reply === "yes") {
        return await runSubcommand(["resolve", `--stage=${advice.stage!}`]);
      }
      return { exitCode: 0, output: "Cancelled; stage escalation unchanged." };
    }

    return { exitCode: 0, output: advice.command };
  } finally {
    terminal?.close();
  }
}
