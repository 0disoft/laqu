# Migration Guide

- Status: Active
- Owner: Maintainers

## Upgrading to 2.28.0

Use `compare --policy FILE --summary-file NEW_FILE` for Markdown, `--summary-format text` for plain text, or `--github-summary` for GitHub Step Summary. Import `formatRecordingPolicyExplanation` from `/events` for custom integrations.

## Upgrading to 2.27.0

Set `executionTime.madMultiplier` for an additional strict MAD threshold or `maxRelativeMad` for a MAD/median stability limit. Both require a timing baseline. Repeated comparisons also check candidate stability.

## Upgrading to 2.26.0

Run `laqu compare-timing --baseline FILE --profile NAME --policy FILE run1.ndjson ...` to compare repeated timing samples. Each selected step needs five distinct successful samples and complete candidate coverage.

## Upgrading to 2.25.0

Set `recordingEnvironment` on the runtime to record explicit workload and platform fields. Use `baseline validate --environment FILE --policy FILE` to check compatibility and required timing scopes.

## Upgrading to 2.24.0

Set `recordWaitMetrics: true` to include dependency and queue times. Policy rules accept `maxQueueWaitIncreaseMs` and `maxRetryWaitIncreaseMs`. Missing measurements block those checks.

## Upgrading to 2.23.0

Workflow steps can use synchronous `shouldRetry` and `retryDelayMs` callbacks receiving `{ attempt, error, signal }` after each eligible failure. Fixed delays and the retry count still apply.

## Upgrading to 2.22.0

Live replay batches adjacent evictions and updates independent roots incrementally alongside nested tasks.

## Upgrading to 2.21.0

Import `createRecordingTimingBaseline` and `validateRecordingTimingBaseline` from `@0disoft/laqu/events`. Pass `{ timingBaseline, profile }` as the third argument to either policy evaluator.

## Upgrading to 2.20.0

Use `compare --diagnostics-json` for the first evidence loss, relevant limit option and usage per input.

## Upgrading to 2.19.0

Use `laqu baseline validate FILE [--profile NAME]` to inspect sample counts and profile compatibility. Add `--require-ready` to exit 2 for empty, mismatched or undersampled baselines.

## Upgrading to 2.18.0

Create a timing reference from repeated runs with `laqu baseline create --profile NAME`, then
pass `--timing-baseline FILE --profile NAME` to a policy comparison. The reference affects
execution-time rules. The two input recordings continue to supply the other checks and the raw
comparison report. Existing callers can keep their current commands and imports.

## Upgrading to 2.17.0

For CI policies that check a subset of steps, add `--scoped-evidence` to `compare --policy FILE`
with `--decision-json` or `--explain-json`. The step limits apply to selected evidence and a
separate bounded history tracks task IDs across the input. Existing scripts can keep their
commands, JSON schemas, and exit-code handling.

## Upgrading to 2.16.0

Use `laqu policy validate FILE` to check new policies before capturing recordings. For detailed
CI diagnostics, set `compare --policy FILE --explain-json` or call `explainRecordingPolicy()`.
Existing comparison and decision JSON consumers can keep their current commands and imports.

## Upgrading to 2.15.0

Opt in to `compare --policy FILE` or `evaluateRecordingPolicy(report, policy)` to check per-step
failures, attempts and execution time. Use `--decision-json` for a structured decision, or keep the
default comparison report. Record both runs with `recordStepMetrics: true` for metric rules.
Existing comparison commands, including `--fail-on-new-failure`, need no migration.

## Upgrading to 2.14.0

Use `compare --retain-steps` or `compareRecordings(..., { retainSteps: true })` to compare steps
whose completed task rows were evicted. The separate evidence budget can be adjusted independently
of task retention. Workflows with duplicate keys or incomplete evidence still produce an
indeterminate gate decision. Existing commands and comparison reports need no migration.

## Upgrading to 2.13.0

To apply the CLI's new-failure check in your own program, call `evaluateRecordingComparison()`
from `@0disoft/laqu/events` on a report produced with `byStep: true` or `stepMetrics: true`.
For larger recordings, set `view --max-line-bytes` or `--max-retained-bytes` as needed. Existing
imports, recording/report formats, viewer defaults and exit codes need no migration.

## Upgrading to 2.12.0

Existing recordings and CLI invocations keep their defaults. Use `laqu inspect --require-summary`
when a final summary is required, or `laqu compare --fail-on-new-failure` to fail a CI check
when a matched workflow step newly fails. The comparison check requires complete summaries
and unambiguous matches. Use `compareRecordings()` from `@0disoft/laqu/events` for a typed report.

To compare attempts, execution time, and retry wait, opt into `recordStepMetrics` with a stable
workflow recording key and step IDs, then use `laqu compare --step-metrics` or
`compareRecordings(..., { stepMetrics: true })`. Older recordings can still be compared.

## Upgrading to 2.9.0

Existing 2.x consumers can keep their imports, workflow definitions and output defaults. To
require a complete recording, use `laqu view --require-summary`. Use `laqu inspect` or
`inspectRecording()` for counts and failure details, and `laqu compare` to compare runs.
For step-by-step comparison, set a stable `recordingKey` and explicit step IDs before recording
both runs. Event consumers can ignore the optional `workflowStep` field.

Set `emitEmptySummary` to record a final summary for zero-task NDJSON runs. Use
`maxPendingOutputBytes` to opt into a byte budget for output waiting to be written.

### Workflow dependencies and retry delays

Existing workflow definitions continue to run with the same defaults. To parallelize independent
work, give prerequisite steps an `id`, add `dependsOn` to the steps that consume their output, and
set `concurrency`. A skipped prerequisite also skips dependent steps. If a cache hit supplies
valid output for downstream use, return successfully from the prerequisite callback after
checking the cache and preparing shared context.

Set a per-step `retryDelayMs` alongside `retry` to space attempts on retryable operations. Pass
the workflow `signal` to step I/O when it supports cancellation. The runner cancels its own retry
delay on abort and waits for active callbacks.

## Upgrading to 2.2.0

This is an additive release for existing 2.x consumers. Upgrade the package, then opt into the
integrations needed by your CLI. Existing manual/scoped tasks, output defaults and imports remain
supported. The package adds a `laqu` executable and `/testing` import, and keeps Node.js 22+, ESM,
no third-party runtime dependencies and event schema version 1.

The optional `@0disoft/laqu/testing` entrypoint supplies private streams, a manual clock and event
assertions for consumer tests. Existing imports and production options do not change. Inject its
runtime/streams into application code; global process output is not intercepted. Clock advance
changes measurements without running timers. Await harness flush before task assertions and close
before summary assertions; use task ids when titles repeat. Prefer state assertions to live ANSI
snapshots, which intentionally depend on terminal dimensions and renderer details.

`workflow()` optionally runs declarative steps using existing task renderers/events. Existing manual
and scoped task usage needs no migration. Use sequential execution for dependent context writes;
parallel callbacks share context without synchronization. Retries are opt-in and must be safe to
repeat. Default failure rejects after active work settles; collect mode returns failures and does
not set the process exit code. Pass a signal to cancellable I/O and close the runtime in `finally`.

The optional `laqu view` executable reads existing v1 NDJSON files/stdin. Existing import paths
and event production need no migration. Use a single-run recording and UTF-8 input; viewer exit
status reports whether viewing succeeded, not the recorded command's exit status.

`githubActions` is optional and off by default. Use `true` or group/summary options for native
human CI output. Task/process `location` metadata optionally connects annotations to files. Existing
machine output remains untouched; consumers may ignore additive `location` fields. Handle summary
write failures from explicit `close()` like other output delivery failures.

`trackProcess()` optionally connects existing piped Node child processes to scoped tasks. Specify
stdout capture/log/ignore explicitly; capture results are Buffers. Runtime close waits for tracked
work. Use caller-owned signals to cancel long-running processes. Existing spawning code and manual
task/log integration remain supported; no default global lifecycle handlers are introduced.

Task `unit`, `byteBase`, and COUNT/RATE `formatters` are optional. Existing unitless output retains
its original format. Consumers can ignore additive event unit metadata and keep computing with
raw counts/rates. Display formatter functions are never part of the event payload.

`iterate()` and `meter()` are optional additions in 2.2.0. Existing manual and
scoped task calls need no migration. Await each wrapper before closing its runtime; early iterable
exit cancels, while stream success covers input passage rather than downstream persistence.

`timing: true` or a selected timing-column array enables ETA, direct count rate, elapsed display,
and optional event `task.timing` fields. Timing remains off by default. Event schema version stays
1: consumers should ignore these additive fields. Timing collection changes no existing import or
minimum runtime requirements.

## Upgrading to 2.0.0

Only one active runtime can use a status-stream object. Creating a second runtime for the same
stream now throws `LaquOutputError` with code `LAQU_OUTPUT_STREAM_IN_USE`. In 1.x, a second runtime
could fall back to plain output while a live owner was active, which could corrupt the terminal
display. Share one runtime and use child tasks for concurrent work, or pass distinct status streams
to independent runtimes. Close the first runtime before reusing its stream.
Task events also include `ownProgress` alongside aggregate `progress`, so consumers can read direct
counts without interpreting a counter as a percentage. Existing consumers may ignore the new field.

## Upgrading Within a Compatible Major

Read the release notes, keep imports on the documented package root or subpaths, and run the
consumer's type check and representative CLI tests. Existing usage within the same major should
remain compatible under the semantic versioning policy; consult the relevant major migration
section when crossing from 1.x to 2.x.

Applications should always:

- await scoped tasks and `runtime.close()`;
- use `setCompleted()` for absolute progress and `advance()` for a delta;
- leave stdout for application data and use the default stderr status channel or an explicit
  `statusStream`;
- opt into process lifecycle management only when the application does not already own it;
- treat new event fields as ignorable and check the exported event schema version before assuming
  an event representation.

## Deprecated or Breaking APIs

There are no deprecated APIs as of 2.2.0. The 2.0.0 major change is documented above. Future
deprecations and breaking changes must include old usage, replacement usage, lifecycle differences,
and the first version containing the change.

Version 1.1.0 makes output failure observable. Callers that previously ignored status-stream write
failure should handle rejection from `flush()` and `close()`. Use `LaquOutputError.code` for stable
classification; task callback success and status-output delivery remain separate outcomes.

## Recovery

If an upgrade changes terminal behavior unexpectedly, select plain progress output while isolating
the terminal-specific difference. If event consumption fails, pin the previous compatible package
version temporarily, compare `LAQU_EVENT_SCHEMA_VERSION`, and migrate before adopting an incompatible
event schema. Package versions are immutable; fixes are delivered in a new release.
