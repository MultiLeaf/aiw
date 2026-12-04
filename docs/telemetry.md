# Telemetry and Privacy

AI Workflow telemetry is disabled by default. No event is recorded unless a user explicitly runs `aiw telemetry enable` and a host application provides a telemetry client.

## Installation consent

During an interactive `aiw install`, after the optional model questions, the installer asks whether to enable anonymous telemetry with an explicit default of **No**. The question states the exact event payload: the command name and its outcome only — never arguments, file paths, or file contents. The answer is recorded in `.aiw/settings.yml` under the `telemetry` section (declining is recorded too, so the question is never repeated), and the decision is reversible at any time with `aiw telemetry enable` / `aiw telemetry disable`. Non-interactive installs skip the prompt entirely and leave the section absent, and the prompt itself never emits a telemetry event.

## Controls

```bash
aiw telemetry summary         # local command frequency, latency (p50/p95/max), and top blockers
aiw telemetry show            # buffered events summarized by command and outcome
aiw telemetry show --verbose  # ...plus each event verbatim
aiw telemetry status          # configuration only
aiw telemetry enable --commands=include --outcomes=include
aiw telemetry enable --commands=exclude --outcomes=include
aiw telemetry purge           # clear the local buffer without disabling telemetry
aiw telemetry disable
```

Preferences are stored in the local user settings file `.aiw/settings.yml` under the `telemetry` section (the legacy `.aiw/telemetry.yml` file is still read when `settings.yml` does not exist). Command and outcome collection can be enabled or excluded independently. Disabling telemetry takes effect before the next event can be recorded.

Rejected telemetry administration commands never produce telemetry events, even when a previous valid configuration enabled collection. This keeps malformed consent or privacy changes outside the telemetry stream.

## Local buffer

When telemetry is enabled but no host application provides a telemetry client, events accumulate in a rotated local buffer at `.aiw/telemetry-buffer.jsonl` (one JSON event per line, retention cap of 200 events — the oldest events are dropped first). This introduces no network transport: the buffer is written only to the local `.aiw/` directory.

- `aiw telemetry status --verbose` displays the number of buffered events, the retention cap, and each buffered event verbatim.
- `aiw telemetry purge` empties the local buffer without disabling collection (and never re-populates the buffer with a self-event).
- `aiw telemetry disable` purges the buffer.
- When a host client is present, events go to the client and the local buffer stays untouched.
- Excluded outcomes (`--outcomes=exclude`) are tracked separately (`unrecordedOutcome`) rather than counted as successes.
- Blocking reason codes are captured consistently from both plain-text `[reason: ...]` errors and `--json` blocking responses.

## Local visualization (`aiw ui` and CLI)

- **`aiw telemetry summary`** prints outcomes, latency percentiles (`p50`/`p95`/`max`), target distribution (`byTarget`), top commands (`avgMs`/`maxMs`), friction hotspots, and top blocking reasons (plus optional `--with-usage` and `--json`).
- **`aiw ui`** exposes a dedicated **Local Telemetry** analytics panel (with CSRF-protected `Enable`/`Disable` and `Purge buffer` controls, command volume/outcome bars, friction hotspots, blocker bars, target distribution, recent events table, and `GET /api/telemetry`) alongside the **Usage & Tokens** 4-tier breakdown (`cache-read`, `fresh-input`, `cache-write`, `output`, by model, harness/provider, and workflow/command).

## Data contract

An event (`src/observability/telemetry.ts`) contains only allowlisted aggregate fields:

- schema version (`schema: 1`);
- the top-level command name, when allowed (`TELEMETRY_COMMANDS`, otherwise `"unknown"`);
- success or failure, when allowed;
- optional local-only `durationMs` (rounded non-negative milliseconds);
- optional allowlisted `reasonCode` from `BLOCKING_REASON_CODES`;
- optional allowlisted `target` from `TARGETS`.

Events never contain command arguments, file paths, project names, file contents, environment variables, prompts, output, free-form error messages, credentials, or stable user/project identifiers. Local telemetry is also surfaced in `aiw ui` and `aiw telemetry summary`.

The telemetry subsystem does not define a network endpoint or transport. Delivery is provided exclusively through the injectable `TelemetryClient` boundary. Other product features, such as private registries, have separate network boundaries and are not telemetry transports. Missing or failing telemetry collectors cannot change a workflow command's result.
