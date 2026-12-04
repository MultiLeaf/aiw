import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    exclude: [
      "**/node_modules/**",
      "**/.git/**",
      "**/.aiw/generated/**",
      "**/.agents/worktrees/**",
      "**/.claude/worktrees/**",
      "**/.codex/worktrees/**",
    ],
  },
});
