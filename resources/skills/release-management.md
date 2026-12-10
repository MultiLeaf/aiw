---
name: release-management
description: Prepare, validate, and verify a reproducible SemVer release — version bump, changelog accuracy, security audit, release gate checks, and post-publish verification.
exposure: on-demand
scope:
  lanes: [full]
  stages: [pr]
  paths: [package.json, CHANGELOG.md, ".github/workflows/**"]
permissions:
  mode: write
limits:
  maxTokens: 2500
---

# Release Management

Use this skill when preparing a release alongside the `pre-release` hook discipline.

## Steps

1. Verify `main` is clean, synced with `origin/main`, and all target PRs are merged with passing CI.
2. Determine the SemVer bump (`major`, `minor`, `patch`) from the merged changes since the last tag.
3. Update `package.json`, lockfile (`npm version <ver> --no-git-tag-version`), and `CHANGELOG.md` (Keep a Changelog format with date and grouped highlights).
4. Run the full release verification pipeline (e.g., `npm run format && npm run release:check`) — confirm formatting, lint, strict typecheck, build, full tests, dependency audit (`0` high/critical vulnerabilities), policy check, and package contents allowlist.
5. Open a release PR (`chore(release): prepare vX.Y.Z`), confirm CI passes, and ask for explicit human approval before merging or pushing tags.
6. After publishing, verify the Git tag, GitHub Release notes, and registry dist-tag match the exact intended version.
