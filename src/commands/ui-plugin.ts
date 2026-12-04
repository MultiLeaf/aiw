import { join } from "node:path";
import {
  createPluginScaffold,
  validatePluginDirectory,
  writePluginScaffold,
} from "../packages/plugin-sdk.js";
import type { CommandResult } from "../core/types.js";
import { installationRequired, parseNamedOptions } from "./shared.js";
import type { CommandContext } from "./types.js";

export async function handleUi({
  args,
  root,
  aiw,
  fs,
  services,
}: CommandContext): Promise<CommandResult> {
  if (!fs.exists(join(aiw, "manifest.yml"))) return installationRequired();
  const parsed = parseNamedOptions(args.slice(1), ["port"]);
  if (!parsed || (parsed.port !== undefined && !/^\d+$/.test(parsed.port)))
    return { exitCode: 1, error: "Usage: aiw ui [--port=number]" };
  const port = parsed.port === undefined ? 0 : Number(parsed.port);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    return { exitCode: 1, error: "Dashboard port must be between 0 and 65535." };
  if (!services.dashboard) return { exitCode: 1, error: "Dashboard service is unavailable." };
  const dashboard = await services.dashboard.start(root, port);
  return { exitCode: 0, output: `AI Workflow dashboard: ${dashboard.url}` };
}

export function handlePlugin({ args, root, fs }: CommandContext): CommandResult {
  const usage =
    "Usage: aiw plugin create --directory=path --id=owner/name --version=1.0.0 --description=text | aiw plugin validate --directory=path";
  const action = args[1];
  const options = args.slice(2);
  if (action === "create") {
    const allowed = ["directory", "id", "version", "description"];
    const parsed = parseNamedOptions(options, allowed);
    if (!parsed || allowed.some((name) => !parsed[name])) return { exitCode: 1, error: usage };
    const scaffold = createPluginScaffold(root, parsed.directory, {
      id: parsed.id,
      version: parsed.version,
      description: parsed.description,
    });
    writePluginScaffold(fs, scaffold);
    return { exitCode: 0, output: `Plugin scaffold created: ${scaffold.root}` };
  }
  if (action === "validate") {
    const parsed = parseNamedOptions(options, ["directory"]);
    if (!parsed?.directory) return { exitCode: 1, error: usage };
    const contract = validatePluginDirectory(fs, root, parsed.directory);
    return {
      exitCode: 0,
      output: `Plugin package is valid: ${contract.id}@${contract.version}`,
    };
  }
  return { exitCode: 1, error: usage };
}
