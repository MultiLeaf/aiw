# Release Process

AI Workflow releases are reproducible, evidence-backed, and published only from a clean protected branch.

## How a release ships

1. A contributor opens a pull request with the changes, the version bump in `package.json`, and the dated `CHANGELOG.md` entry, and requests review.
2. A maintainer reviews and merges the pull request into `main`.
3. The unified `Release` workflow (`.github/workflows/release.yml`) checks whether the merged version has a `v<version>` tag yet. If not, its `tag` job creates the tag on the merge commit and hands off directly to the `publish` job in the same top-level workflow, validating the tagged source and publishing with npm OIDC trusted publishing and provenance (no `NPM_TOKEN` secret required).

No manual tagging and no environment approvals: merging a reviewed pull request with a version bump is the entire release action. Keeping both `tag` and `publish` inside the single top-level `release.yml` workflow solves two GitHub Actions / npm constraints simultaneously: (1) tags created through the API with `GITHUB_TOKEN` do not trigger separate workflows, and (2) npm OIDC Trusted Publishing authenticates against the **top-level caller workflow filename** (`release.yml`), avoiding reusable-workflow (`workflow_call`) identity mismatches. The GitHub `npm` environment's deployment policy trusts both `v*.*.*` tags and `main`. Merges that do not bump the version exit cleanly after the `tag` job and skip `publish` and `github-release`.

## Preconditions

- The release version follows Semantic Versioning and matches the intended Git tag.
- `CHANGELOG.md` contains the release date and user-visible changes.
- The package declares the approved MIT License.
- The npm account is authenticated and authorized for the `@multileaf` scope.
- The GitHub `npm` environment requires release approval and the tagged commit belongs to `origin/main`.
- `main` is clean, synchronized with `origin/main`, and the complete backlog remains validated.

## Validation

```bash
npm ci
npm run release:check
```

The release check runs formatting, linting, strict type checks, a build, tests, dependency audit, organization policy enforcement, and package-content validation. The package validator rejects internal state, source files, test output, fixtures, or nested tarballs and requires the executable, public declarations, resources, documentation, README, and changelog.

Install the exact candidate tarball in a new temporary project and exercise at least installation, help, doctor, scan, target migration dry-run, and the public SDK exports. Record its SHA-256 digest in the release evidence.

## Publication

After human review of the pull request, `.github/workflows/release.yml` creates the version tag on the merge commit (the manual equivalent, if ever needed, is `git tag v<version> && git push origin v<version>`) and publishes via npm OIDC Trusted Publishing with provenance:

```bash
git tag -s v1.0.1 -m "AI Workflow v1.0.1"
git push origin v1.0.1
```

Configure organization `MultiLeaf`, repository `aiw`, workflow `release.yml`, and environment `npm` as the Trusted Publisher in the `@multileaf/ai-workflow` package settings on `npmjs.com`. Because `.github/workflows/release.yml` omits `registry-url` from `actions/setup-node` and does not pass `NODE_AUTH_TOKEN` / `NPM_TOKEN`, `npm@11.5.1` negotiates a short-lived OIDC token directly with npm and attaches a signed provenance statement. Once the next release publishes via OIDC, delete any legacy `NPM_TOKEN` secret from the GitHub `npm` environment and revoke the old granular token on npmjs.com.

The workflow uses Node 24 and npm 11.5.1 or newer, strictly validates Semantic Versioning, checks that the tag is `v<package-version>`, requires the approved license, and verifies ancestry from `origin/main`. After publishing, a `github-release` job creates the GitHub Release for the tag from the matching `CHANGELOG.md` section, so the signed Git tag, GitHub release, and npm package always agree on the immutable version. Publish each tag only once; never reuse, move, or overwrite a published version.
