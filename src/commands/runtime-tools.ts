import { handleHeartbeat, handleHooks } from "./hooks-heartbeat.js";
import { handleOrchestrate } from "./orchestrate-cmd.js";
import { handleTelemetry } from "./telemetry-cmd.js";
import type { CommandHandler } from "./types.js";
import { handlePlugin, handleUi } from "./ui-plugin.js";

export const runtimeToolsCommands: Record<string, CommandHandler> = {
  ui: handleUi,
  orchestrate: handleOrchestrate,
  telemetry: handleTelemetry,
  plugin: handlePlugin,
  heartbeat: handleHeartbeat,
  hooks: handleHooks,
};
