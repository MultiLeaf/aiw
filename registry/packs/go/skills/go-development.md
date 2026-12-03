---
name: go-development
description: Implement and verify Go services and packages with idiomatic error handling, small interfaces, race-tested concurrency, and deterministic module hygiene.
---

# Go Development

Use this skill in repositories where Go (`go.mod`) is a confirmed runtime language.

## Practices

- Keep packages small, cohesive, and idiomatic; define narrow interfaces at the consumer boundary.
- Handle every error explicitly with contextual wrapping (`fmt.Errorf("...: %w", err)`); never silently discard errors on I/O or cleanup paths.
- Pass `context.Context` as the first parameter for cancellable or I/O-bound operations and bound timeouts explicitly.
- Follow test-first development with table-driven `go test` suites and run `go test -race ./...` plus `go vet ./...` (and project linters like `golangci-lint` when configured).
- Keep `go.mod` and `go.sum` tidy without introducing unnecessary transitive dependencies.
