import type { EvidenceFact } from "./evidence.js";
import { parseOverrides, serializeOverrides, type FactOverride } from "../core/settings.js";

export { parseOverrides, serializeOverrides, type FactOverride };

export function applyOverrides(facts: EvidenceFact[], overrides: FactOverride[]): EvidenceFact[] {
  return facts.flatMap((fact) => {
    const override = overrides.find((item) => item.key === fact.key);
    if (!override || override.action === "accept")
      return [
        {
          ...fact,
          ...(override ? { state: "confirmed" as const, method: "user-confirmed" as const } : {}),
        },
      ];
    if (override.action === "reject") return [];
    if (!override.value) throw new Error(`An edited fact requires a value: ${fact.key}`);
    return [
      {
        ...fact,
        value: override.value,
        state: "confirmed",
        method: "user-confirmed",
        confidence: 1,
        evidence: [],
      },
    ];
  });
}
