# Public API

This document summarizes the public package surface for `@0disoft/laqu`.

Version 2.2.0 adds workflow, iterable/stream, timing, unit/formatter, process and GitHub Actions APIs,
the `laqu view` executable, and `/testing`. Existing imports and defaults remain supported; event
schema version stays 1. See the migration guide for adopting these additions from 2.1.x.

## Repository Type Contract

This repository type owns public API surface, package compatibility, semantic versioning, migration guidance, distribution artifacts, and consumer-facing deprecation policy.

## Source of Truth

- Usage and behavior: README.md
- Package exports and runtime entrypoints: package.json
- Implementation source: src/
- Regression coverage: test/
- Consumer checks: test/fixtures/

## Published Imports

- `@0disoft/laqu`
- `@0disoft/laqu/events`
- `@0disoft/laqu/theme`
- `@0disoft/laqu/width`
- `@0disoft/laqu/testing`

The package root exports `LaquOutputError` and `LaquOutputErrorCode` so callers can distinguish
status-output delivery failure from application task failure.
`task()` preserves a successful callback's return value when automatic output cleanup fails with
`LaquOutputError`; explicit `flush()` and `close()` still reject that same sticky output failure.
Errors explicitly awaited inside the callback remain part of the callback's result contract.
Task events expose aggregate `progress` and direct `ownProgress`; the latter retains `current` and
`total` for determinate tasks or `current` for counters.

`RuntimeOptions.checkForUpdates` controls background stable-version notices. Default stderr human
TTY output checks automatically outside CI; custom streams require `true`. `false` disables checks.
Plain, machine-readable, silent, CI, dumb-terminal, and non-TTY output never check. Notices share
the live output coordinator; requests time out after 1.5 seconds, cache successes for 24 hours, and
are cancelled when the last subscribed runtime closes. Checks never block flush or close.
The live ledger header uses the version embedded from package metadata during the build.
Runtime imports do not resolve Laqu's own package or read its package.json, including in bundled CLIs.

## Declarative Workflows

`ProgressRuntime.workflow(tasks, options?)` returns ordered `WorkflowTaskResult[]`. Exported types
include `WorkflowTask<Context>`, `WorkflowOptions<Context>`, `WorkflowTaskContext<Context>` and
`WorkflowTaskHandle`. Context-bearing definitions require an options object with typed `context`.
Callbacks return unknown values; narrow the result's status before reading value/error/message.

Options select a parent `title`, positive integer `concurrency` (default 1), `exitOnError` (default
true), and cooperative `signal`. Step definitions supply `title`, `task`, optional task `options`
excluding signal, boolean/string/async `skip`, and extra-attempt `retry` (default zero). Definitions
are validated and copied before application code runs. The runner owns terminal states; step handles
only update progress/text or create caller-owned children. Parent and steps use normal v1 events.

Default failure stops dispatch, drains active callbacks, then preserves the original rejection.
Collect mode returns failed results and leaves the parent failed. Abort stops dispatch/retries and
rejects with the supplied reason after cooperative cleanup. Skip errors are not retried. Retrying
resets direct progress but never shared context, external side effects or children. Runtime close
drains the entire accepted workflow, including queued steps. These are additive minor-release APIs;
there are no default process-global hooks, dependency, package metadata or event schema changes.

## Iterable and Stream Helpers

`ProgressRuntime.iterate(source, options?)` returns an async iterator of awaited values. Exported
`IterateOptions` accepts `title` and task options except `completed` and `ratio`. Arrays infer their
total; unknown-length sources count yielded items. Creation is lazy, exhaustion succeeds, source
failure preserves the rejection, and consumer early exit cancels. Abort checks occur at iteration
boundaries; cancellation of an in-flight source read belongs to the source.

`ProgressRuntime.meter(task, options?)` returns a Node.js `Transform`. Exported `MeterOptions`
supports `objectMode`, `highWaterMark`, `signal`, and `size`. It counts bytes or objects without
replacing stream buffering/backpressure. Input completion succeeds the supplied task; error or
premature destruction fails/cancels it. It does not certify downstream completion. Await the
pipeline and then close the runtime. Existing root and subpath imports remain compatible.

## Timing

`RuntimeOptions.timing` accepts `true` or a readonly array of exported `TimingColumn` values
(`"eta"`, `"rate"`, `"elapsed"`). `false`, omission, and an empty array disable collection and the
live refresh timer. The selected columns adapt to terminal width with ETA taking priority.
Plain output does not schedule periodic redraws. The runtime disposes its live timing timer on
close; it does not keep a process alive.

When enabled, task events expose optional exported `TaskTiming` in `task.timing`: `elapsedMs`,
optional `ratePerSecond`, and optional `etaMs`. Clock measurements are monotonic. Direct counter
or determinate progress supplies the rate unit; child aggregates and ratio-only progress expose
elapsed only. The rate averages the recent five seconds; insufficient samples, progress resets,
and total changes reset estimates. Terminal timing freezes. All fields are finite and missing
estimates are omitted, preserving event schema version 1. These optional additions require no
migration and are available since 2.2.0.

## Units and Formatters

`TaskOptions.unit` accepts a non-empty unit label. `"bytes"` enables byte counts and rates;
`byteBase: 1000 | 1024` selects decimal or IEC prefixes (default 1000 for byte tasks). Custom
units append their label to direct counts and rates; child aggregates do not invent a shared unit.
The root exports `formatBytes(value, base?)`, `ByteBase`, `TaskFormatters`, `CountFormatContext`,
and `RateFormatContext`. Byte values must be finite and non-negative.

Per-task `formatters.count` and `formatters.rate` return human text from raw numeric contexts.
Contexts carry optional unit/total metadata and resolved byte base. Output is sanitized; exceptions
and non-string results fall back. Formatters are pure display functions, may run multiple times
per frame, and do not run for events. Events add optional `unit` and `byteBase` fields while
retaining numeric `ownProgress`/`timing` and schema version 1. These are additive minor-release APIs.

## Child Process Adapter

`ProgressRuntime.trackProcess(child: ChildProcess, options: TrackProcessOptions)` returns
`Promise<ProcessResult>` and owns a scoped progress task. Root exports include `TrackProcessOptions`,
`ProcessOutputMode`, `ProcessResult`, `LaquProcessError`, and `LaquProcessErrorCode`.
`stdout` explicitly selects capture/log/ignore; stderr defaults to log. Both streams must be
piped and attachment must happen before output is consumed/closed. Only one tracker owns a child.
Capture returns bytes in optional Buffer fields. This adapter consumes Node-compatible child
streams without introducing a dependency on an external process runner.

Success requires exit code zero, close, and drained output. Native spawn/stream failures retain
identity. Nonzero exit, external signal termination, and capture overflow use stable process error
codes with captured result metadata. Logging participates in normal runtime delivery; explicit
delivery failure rejects. Runtime close drains tracked tasks. Abort preserves the supplied reason
and cancels the task; abort/output failure terminates the direct child with a SIGTERM/SIGKILL grace
period. No process-global handlers or process-tree management are added.

`maxBuffer` defaults to 1 MiB combined capture; `maxLineLength` defaults to 16,384 UTF-16 code units
(at least 2); `killTimeoutMs` defaults to 1000. Validation leaves child ownership with the caller.
These additive APIs are available since 2.2.0; existing tasks and event schema stay compatible.

## GitHub Actions

`RuntimeOptions.githubActions` enables native human output with `true` or `GitHubActionsOptions`.
Options select one runtime-wide `group` (string or false) and `summary` (boolean or path). Default
group is `Laqu tasks`; default summary appends to `GITHUB_STEP_SUMMARY` when present. Machine and
silent/never output take precedence. No automatic CI detection or process exit-code changes occur.
Summary write failure is sticky `LAQU_OUTPUT_SUMMARY_FAILED`; the table is bounded to 200 observed
tasks and counts use the full lifetime summary. Normal stream backpressure/error handling still applies.

Exported `TaskLocation` is accepted by task and process options: `file`, optional positive `line`,
and optional positive `column` requiring a line. Failure annotations use escaped location metadata;
task events preserve optional `location` without changing schema version 1. Generic task/log text
cannot issue workflow commands in this renderer. Both options and metadata are additive minor APIs.

## NDJSON Viewer CLI

The additive package bin `laqu` points to `dist/cli.js`. `laqu view [file|-]` displays one recorded
v1 NDJSON run; `--plain`, `--max-rows N` and `--max-tasks N` control presentation and retention.
`--help` writes usage to stdout, while viewing uses stderr. Valid input returns 0 even if recorded
tasks failed; malformed input/arguments/output failures return 2. The executable owns its signal
cleanup and returns 130/143 for SIGINT/SIGTERM. Importing the library installs no new handlers.

Counts/rates/times/aggregates are read from events. Unknown additive fields are ignored; older v1
task records without direct progress fall back to the aggregate. The viewer validates input shape,
finite numbers and hierarchy, bounds lines/state, and sanitizes literal output. A final summary is
authoritative after terminal retention; missing summaries label retained counts as incomplete.
This CLI introduces no new library import path and requires no runtime dependencies.

## Testing Utilities

The additive `/testing` export provides `createTestProgress`, `createTestStream`, `createTestClock`,
`parseEvents`, `assertTaskEvent` and `assertSummaryEvent`, plus `TestProgress`, `TestProgressOptions`,
`TestStream`, `TestStreamOptions`, `TestClock` and `TaskEventExpectation` types. It uses only Node
built-ins; assertions throw standard Node assertion errors. Root imports do not load testing code.

`createTestProgress(options?)` returns a real `runtime`, private `stdout`/`stderr`, a manual `clock`,
`events()`, `flush()` and `close()`. Options select `ndjson` (default), `plain` or `live` mode, stream
dimensions/byte cap, a clock, and runtime timing/retention/theme/row settings. Harness flush drains
pending output then samples current measurements; close delegates to normal runtime cleanup.
Events are available only in NDJSON mode. No global clock/stream mutations, process handlers,
update checks or external CI writes occur. Application code must use the injected runtime/streams.

Test streams capture bounded raw strings, expose snapshot `chunks`, `text()`, `byteLength`, `clear()`,
resize events, block/drain backpressure, error injection and listener counts. Default capacity is
1 MiB per stream; overflow throws, and runtime output errors remain observable. This is a fake TTY
stream, not a terminal screen emulator. Errors emitted with no listener follow EventEmitter rules.
Clocks start monotonic time at zero and wall time at the supplied value (default zero); advance
accepts finite non-negative deltas and does not execute timers. Measurement injection is internal;
the production runtime options and clocks stay unchanged. Event timestamps use snapshot time.

The parser validates known v1 event fields, handles legacy direct-progress fallback, ignores
unknown additive fields, and preserves numeric/text values without applying viewer UI field/depth
limits. Lines are limited to 1 MiB. Task assertions require id/title, reject ambiguous titles and
inspect latest state rather than historical matches; progress/timing expectations are partial.
Summary assertions inspect the last summary and selected counts. These are additive minor APIs;
the package adds only the testing export metadata, preserving all existing imports and schema v1.

## Compatibility Contract

- Runtime target: Node.js 22+
- Module format: ESM
- Runtime dependencies: none
- Public declaration files are emitted from the TypeScript build into `dist/`.
- Detailed compatibility policy: docs/library/compatibility.md
- Semantic versioning policy: docs/library/semver.md
- Upgrade and deprecation guidance: docs/library/migration-guide.md

## Validation

- Run `bun run check` for routine changes.
- Run `bun run pack:check` when package exports, declarations, files, examples, or distribution behavior changes.

## Review Blockers

- Public exports change without semver and migration notes.
- Compatibility claims lack runtime or consumer evidence.
- Package artifacts drift from documented public API.
