import { handleDecision } from "./decision-cmd.js";
import { handleScan } from "./scan.js";
import { handleSemantic } from "./semantic-cmd.js";
import type { CommandHandler } from "./types.js";

export { executeSemanticQuery, type SemanticQueryExecutionResult } from "./semantic-cmd.js";

export const intelligenceCommands: Record<string, CommandHandler> = {
  scan: handleScan,
  decision: handleDecision,
  semantic: handleSemantic,
};
