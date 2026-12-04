import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../../../src/cli.js";

async function project(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "aiw-std-int-"));
  const git = (args: string[]): void => {
    execFileSync("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
  };
  git(["init", "-q"]);
  git(["config", "user.email", "t@e.c"]);
  git(["config", "user.name", "t"]);
  await writeFile(join(cwd, "README.md"), "# project\n");
  git(["add", "."]);
  git(["commit", "-qm", "init"]);
  await run(["install"], cwd);
  return cwd;
}

describe("standards discovery CLI lifecycle", () => {
  it("extract → list → confirm lifecycle updates status and persists", async () => {
    const cwd = await project();
    const extracted = await run(["standards", "extract"], cwd);
    expect(extracted.output).toContain("inferred");
    const listed = await run(["standards", "list"], cwd);
    expect(listed.output).toContain("- testing: inferred");
    const confirmed = await run(["standards", "confirm", "testing"], cwd);
    expect(confirmed.output).toContain("confirmed");
    const index = await readFile(join(cwd, ".aiw", "standards", "index.yml"), "utf8");
    expect(index).toContain("testing:");
    expect(index).toContain("status: confirmed");
    const document = await readFile(join(cwd, ".aiw", "standards", "testing.md"), "utf8");
    expect(document).toContain("Status: confirmed");
    expect(document).toContain("Evidence:");
  });

  it("rejected standards are recorded and never confirmed silently", async () => {
    const cwd = await project();
    await run(["standards", "extract"], cwd);
    const rejected = await run(["standards", "reject", "naming"], cwd);
    expect(rejected.output).toContain("never rendered");
    const index = await readFile(join(cwd, ".aiw", "standards", "index.yml"), "utf8");
    expect(index).toContain("status: rejected");
    const unknown = await run(["standards", "confirm", "nonexistent"], cwd);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.error).toContain("standards extract");
  });

  it("fails clearly before installation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "aiw-std-noinstall-"));
    const result = await run(["standards", "extract"], cwd);
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain("[reason: installation_required]");
  });
});
