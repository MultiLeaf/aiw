import { describe, expect, it } from "vitest";
import { formatImportedIssueMarkdown, parseIssueNumber } from "./github-bridge.js";

describe("github bridge helpers", () => {
  it("parses numeric and hash-prefixed issue references and rejects invalid values", () => {
    expect(parseIssueNumber("42")).toBe(42);
    expect(parseIssueNumber("#42")).toBe(42);
    expect(() => parseIssueNumber("abc")).toThrow(/Invalid GitHub issue number/);
    expect(() => parseIssueNumber("0")).toThrow(/Invalid GitHub issue number/);
  });

  it("formats imported GitHub issues into deterministic markdown", () => {
    const md = formatImportedIssueMarkdown({
      number: 42,
      title: "Fix typo in installation docs",
      body: "Line 12 has a typo in the README.",
      url: "https://github.com/MultiLeaf/aiw/issues/42",
      labels: ["documentation"],
      state: "OPEN",
    });
    expect(md).toContain("# Issue #42: Fix typo in installation docs");
    expect(md).toContain("documentation");
    expect(md).toContain("Line 12 has a typo in the README.");
  });
});
