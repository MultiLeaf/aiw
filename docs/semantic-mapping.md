# Semantic Mapping

AI Workflow can build a semantic index of the scanned project with a local embedding model such as `embeddinggemma-2` served by Ollama. Semantic mapping is an **advanced opt-in**, flag-gated capability: it activates only when a valid configuration exists, and every scan and flow query re-reads the flag. Configuration lives in the local user settings file `.aiw/settings.yml` under the `semantic` section; the legacy `.aiw/semantic.yml` file is still read when `settings.yml` does not exist.

## When to enable local embeddings

- **Small & medium repositories (<300–500 source files)**: keep embeddings **disabled** (the default). Offline BM25 lexical search (`aiw semantic query <terms> --mode=lexical`) combined with your harness's native `rg`/`grep`/glob tools achieves high accuracy at **0 embedding tokens** and **0 index disk/latency overhead**.
- **Large (>300–500 code files) or opaque legacy codebases**: enable local embeddings (`embeddinggemma-2:latest` via Ollama) to improve conceptual recall (`Hit@1 100%` vs `87.5%` lexical in our [v1.4.0 empirical benchmark](embedding-benchmark-v1.4.md)) and cut exploratory file reads when domain concepts do not match literal symbol names.

The provider can be Ollama (default, `http://localhost:11434`) or any OpenAI-compatible embeddings endpoint: set `apiKeyEnv` to the name of the environment variable holding the bearer token, and requests go to `<baseUrl>/v1/embeddings` with `Authorization: Bearer <token>` instead of Ollama's `/api/embed`. The token is read from the environment at call time and never stored in settings.

During an interactive `aiw install`, the installer walks through provider selection: it probes the configured Ollama endpoint (`GET /api/tags`), offers Ollama or an external provider (external only, when Ollama is unreachable), lists the locally available embedding models — filtering to embedding-type models — and asks permission to run `ollama pull embeddinggemma-2` when none exist. External configuration asks for the endpoint URL, model name, and an optional token environment variable. The chosen setup is validated with a live request before being recorded in `.aiw/settings.yml`; a failed validation can be retried or skipped, and the next capability (decision triage) follows the same flow. Answering `n`, or installing non-interactively, leaves the section absent.

## Configuration

Add a `semantic` section to `.aiw/settings.yml`:

```yaml
semantic:
  enabled: true
  model: embeddinggemma-2:latest
  baseUrl: http://localhost:11434
  chunkChars: 1200 # optional, minimum 200
  topK: 8 # optional, results per query
  excludeLockfiles: true # optional, skip lockfiles and generated vendor manifests (default: true)
  includeDocs: false # optional, index docs/markdown/resource/registry files (default: false; code-only)
  apiKeyEnv: AIW_EMBED_KEY # optional, external OpenAI-compatible endpoint bearer token
```

- `enabled: false` (or a missing file) disables semantic mapping entirely; scans stay deterministic and make no network request.
- When enabled, `aiw scan` verifies that `model` is present at `baseUrl` (`GET /api/tags`) before indexing. A missing model fails the scan with an actionable error instead of producing a partial index.

## Indexing during scan

When semantic mapping is enabled, `aiw scan` additionally:

1. Reads the scanned code files with strict UTF-8 decoding (unreadable files are skipped). Lockfiles and generated vendor manifests (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `go.sum`, `Cargo.lock`, `poetry.lock`, `Gemfile.lock`, `composer.lock`, `deno.lock`, `bun.lock`, `bun.lockb`, `uv.lock`, `Pipfile.lock`, `flake.lock`, `npm-shrinkwrap.json`) are skipped by default (`excludeLockfiles: false` to override). Non-code documentation, markdown, resource, and registry paths (`docs/`, `doc/`, `documentation/`, `resources/`, `registry/`, `.context/`, `*.md`, `*.mdx`, `*.rst`, `*.txt`, `CHANGELOG*`, `LICENSE`) are also skipped by default to reduce index build tokens/size (30.8% fewer files and 20.4% fewer chunks on this repository while keeping tests indexed for covering-test retrieval) and keep retrieval focused on source code; opt in with `aiw semantic index --include-docs` or `semantic.includeDocs: true`.
2. Splits each file into line-aligned chunks (`startLine` / `endLine`) of at most `chunkChars` characters with configurable line overlap (`DEFAULT_CHUNK_OVERLAP_LINES = 4`).
3. Embeds chunks incrementally by per-file SHA-256 content hash (skipping unchanged files) in batches of up to 64 per request with `POST /api/embed` (Ollama) or `POST /v1/embeddings` (OpenAI-compatible).
4. Writes unit-normalized Float32 Base64 vectors (`vectorB64`) to `.aiw/semantic/index.json` (`schema: 2`, backward-compatible with `schema: 1`).

The index stores the model name; queries against an index built with a different model fail explicitly. You can also refresh the index standalone with `aiw semantic index`, and MCP `aiw_semantic_query` lazily auto-refreshes changed files by content hash.

## Usage visibility

Every `aiw scan` reports the models it actually used, for example:

```text
Project profile generated.
Models used:
- embedding: embeddinggemma-2:latest — indexed 824 chunks in 13 batch requests (~45,000 tokens)
- interpreter: gpt-oss:20b — 5 facts from 12 files (~3,800 tokens)
```

Token estimates are recorded in `.aiw/checkpoints/usage-sidecar.yml` (`scan.embedding`, `scan.interpreter`) and can be inspected with `aiw usage tokens` or `aiw usage report`. Scans that use no models report `Models used: none (deterministic scan).`

## Queries during the flow

`aiw semantic query <text> [--path=<prefix-or-glob>] [--exclude-tests] [--mode=hybrid|vector|lexical] [--rerank] [--json]` combines BM25 lexical matching and vector similarity via Reciprocal Rank Fusion (`hybrid` by default), returning `file:startLine-endLine` matches and degrading cleanly to lexical BM25 when embeddings are disabled or offline. With `--rerank`, and only when a decision model is also enabled and available, the decision model scores each retrieved candidate 0–1 for query relevance and reorders by that advisory score. `aiw semantic status` reports configuration, index schema version, and chunk counts.

## Boundaries

- Semantic results are retrieval aids, not evidence. They never create confirmed project facts and never bypass human approval gates.
- The index is derived state; delete and rebuild it with `aiw scan` after structural changes.

## Interpreter scoping

When semantic mapping is enabled and a valid index built with the active model exists, `aiw scan` scopes the AI interpreter's context semantically instead of alphabetically:

1. A deterministic set of key files (README, contributing/architecture docs, and primary package manifests such as `package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`) is always included first, in a fixed priority order.
2. The remaining context is the top semantically relevant files for a deterministic analysis query derived from the detected profile (languages, frameworks, package manager), ranked through the existing embedding index.
3. Everything else is excluded, so measured token usage decreases while inferred-fact evidence still points at real scoped files.

Without semantic mapping (or when the index is missing, built with another model, or the embedding model is unavailable), the interpreter keeps the previous deterministic alphabetical scoping and scans make no network request for scoping purposes.

## Planned integration (OPP-008)

The next planned retrieval consumers follow the same contracts: covering-test detection for `aiw risk assess` (a semantic hit prevents a false `untested_regression` flag; absence fails safe toward `high`) and judge context scoping for the adversarial review skills (bounded retrieved chunks labeled as context aids). Deterministic fallbacks are unchanged; unconfigured behavior is byte-identical. See [OPP-008](opportunities/OPP-008-embedding-covering-tests-judge-context.md).

## Covering-test retrieval and judge context (OPP-008)

Two advisory flows consume the existing index — both fail safe and never change facts:

1. **Covering-test retrieval** (`aiw risk assess`): for changed source paths without a sibling test, one scoped semantic query looks for test chunks exercising that module. A hit removes only the `untested_regression` reason (labeled `covering: semantic-retrieval` for audits); tiers stay rule-based and all other reasons stand. No config, no index, or an unreachable model → the deterministic sibling heuristic result is byte-identical.
2. **Judge context scoping** (`aiw semantic judge-context --paths=a.ts,b.ts [--budget=N]`): renders changed paths plus top-k retrieved chunks under a bounded budget, each labeled as a context aid (retrieval — not a confirmed fact). Unavailable flows return an advisory error; judges fall back to the raw diff.

A stale index can only miss, which fails safe toward the existing flags. See [OPP-002](opportunities/OPP-002-risk-assess-command.md), [OPP-003](opportunities/OPP-003-adversarial-review-package.md), and [OPP-008](opportunities/OPP-008-embedding-covering-tests-judge-context.md).
