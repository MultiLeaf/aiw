import { join } from "node:path";
import type { CommandResult } from "../core/types.js";
import {
  buildRepoMap,
  DEFAULT_REPO_MAP_BUDGET_CHARS,
  formatRepoMap,
  loadRepoMap,
  queryRepoMap,
  REPO_MAP_PATH,
  serializeRepoMap,
} from "../intelligence/repo-map.js";
import { scanProject } from "../intelligence/scanner.js";
import { readIndexableFile } from "./semantic-query.js";
import { parseNamedOptions } from "./shared.js";
import type { CommandContext } from "./types.js";

const USAGE =
  "Usage: aiw map [--path=prefix] [--focus=file-or-module] [--query=terms] [--budget=chars] [--refresh] [--include-tests] [--json]";

export async function handleMap(ctx: CommandContext): Promise<CommandResult> {
  const { args, root, aiw, fs, services } = ctx;
  const rest = args.slice(1);
  const jsonOutput = rest.includes("--json");
  const refresh = rest.includes("--refresh");
  const includeTests = rest.includes("--include-tests");
  const named = parseNamedOptions(
    rest.filter((arg) => arg !== "--json" && arg !== "--refresh" && arg !== "--include-tests"),
    ["path", "focus", "query", "budget"],
  );
  if (!named) return { exitCode: 1, error: USAGE };

  let budgetChars = DEFAULT_REPO_MAP_BUDGET_CHARS;
  if (named.budget !== undefined) {
    const parsed = Number(named.budget);
    if (!Number.isInteger(parsed) || parsed < 400) {
      return { exitCode: 1, error: "--budget must be an integer of at least 400 characters." };
    }
    budgetChars = parsed;
  }

  let map = !refresh && !includeTests ? loadRepoMap(fs, aiw) : undefined;
  let builtFresh = false;
  if (!map) {
    const scanned = await (services.scanner?.scan(root) ?? scanProject(root));
    map = await buildRepoMap(scanned.files, async (file) => readIndexableFile(fs, root, file), {
      includeTests,
    });
    builtFresh = true;
    if (!includeTests && fs.exists(join(aiw, "manifest.yml"))) {
      fs.write(join(aiw, REPO_MAP_PATH), serializeRepoMap(map));
    }
  }

  const view = queryRepoMap(map, {
    ...(named.path ? { pathFilter: named.path } : {}),
    ...(named.focus ? { focus: named.focus } : {}),
    ...(named.query ? { query: named.query } : {}),
    budgetChars,
  });

  if (jsonOutput) {
    return {
      exitCode: 0,
      output: JSON.stringify({ ...view, refreshed: builtFresh }, null, 2),
    };
  }
  return {
    exitCode: 0,
    output: formatRepoMap(view),
  };
}
