import { describe, expect, it } from "vitest";
import { renderAiInit } from "./adapter.js";
import {
  getAdapterCapabilities,
  ADAPTER_CAPABILITIES,
  LIFECYCLE_EVENTS,
  serializeAdapterCapabilities,
} from "./adapter-contract.js";
import { TARGETS } from "../core/types.js";

describe("adapter capability contract", () => {
  it("declares capabilities for every supported target", () => {
    for (const target of TARGETS) {
      const adapter = ADAPTER_CAPABILITIES[target];
      expect(adapter.target).toBe(target);
      expect(adapter.resources.length).toBeGreaterThan(0);
      expect(adapter.events).toEqual([...LIFECYCLE_EVENTS]);
    }
  });

  it("rejects unsupported targets and exposes fallback behavior", () => {
    expect(getAdapterCapabilities("universal").fallback).toBe(true);
    expect(() => getAdapterCapabilities("unknown")).toThrow("Unsupported adapter target");
  });

  it("reports a deterministic capability matrix entry", () => {
    expect(serializeAdapterCapabilities("codex")).toContain(
      "events: [install, update, remove, validate]",
    );
  });

  it("includes aiw next, batch --skip, light lane, bugfix/assess, MCP, and hooks in ai-init", () => {
    const aiInit = renderAiInit("codex");
    expect(aiInit).toContain("aiw next");
    expect(aiInit).toContain("--skip=brainstorming,product-requirements");
    expect(aiInit).toContain("--lane=light");
    expect(aiInit).toContain("--process=bugfix");
    expect(aiInit).toContain("--process=idea-assessment");
    expect(aiInit).toContain("aiw mcp install");
    expect(aiInit).toContain("aiw hooks install");
  });
});
