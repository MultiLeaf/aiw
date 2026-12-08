import { handleDecision } from "./decision-cmd.js";
import { handleMap } from "./map-cmd.js";
import { handleScan } from "./scan.js";
import { handleSemantic } from "./semantic-cmd.js";
import type { CommandHandler } from "./types.js";

export { executeSemanticQuery, type SemanticQueryExecutionResult } from "./semantic-cmd.js";

export const intelligenceCommands: Record<string, CommandHandler> = {
  scan: handleScan,
  map: handleMap,
  decision: handleDecision,
  semantic: handleSemantic,
};
