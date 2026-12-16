# Public API

## Laqu 3 recording contract

Machine output defaults to laqu.event v2. Use the root createLaqu and /events readEventRecords
for lifecycle NDJSON. JSON arrays use the same events. Supply recordingKey and unique step IDs
on recorded workflows, with distinct invocationKey values for repeats. See [v3](v3.md).
For the v1 snapshot examples, policies, reports and decoders below, import from
`@0disoft/laqu/compat/v1` instead of the root or /events. Use createTestRecording() from /testing for lifecycle events. createTestProgress() retains snapshot mode.

This document summarizes the public package surface for `@0disoft/laqu`.

The 3.x development API uses the [lifecycle contract](v3.md). The v1 decoder,
comparison and policy sections document the compatibility entrypoint.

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
- `@0disoft/laqu/events` (v2 lifecycle API)
- `@0disoft/laqu/compat/v1` (v1 runtime and events)
- `@0disoft/laqu/theme`
- `@0disoft/laqu/width`
- `@0disoft/laqu/testing` includes createTestRecording, assertRunFinished and assertAttemptSequence.
- `@0disoft/laqu/export` exposes exportTraceRecords, traceJson, TraceSpan and TraceOptions.
- Native /events additions include mergeRecordingStreams, inspectTimingBaseline,
  compareTimingBaselines, preflightRecordingPolicy, explainRecordingPolicy,
  formatRecordingPolicyExplanation, workflowProfiles and compareCriticalPaths.
  See [CLI examples and migration notes](v3.md).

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

## Pending Status Output

`RuntimeOptions.maxPendingOutputBytes` opts in to a positive safe integer limit. Before rendering,
unemitted records charge the UTF-8 size of their text fields. After rendering, the queued or
in-flight status payload charges its encoded byte size. A `Writable` write completes at its
callback; a custom stream returning `false` releases the charge at `drain`. The runtime reports
`LAQU_OUTPUT_BUFFER_OVERFLOW` through `flush()` and `close()` if either stage exceeds the shared
limit, including for a single oversized batch. Existing record and frame count limits continue
to apply. Omitting the option leaves byte accounting disabled.

## Declarative Workflows

`ProgressRuntime.workflow(tasks, options?)` returns ordered `WorkflowTaskResult[]`. Exported types
include `WorkflowTask<Context>`, `WorkflowOptions<Context>`, `WorkflowTaskContext<Context>` and
`WorkflowTaskHandle`. Context-bearing definitions require an options object with typed `context`.
Callbacks return unknown values; narrow the result's status before reading value/error/message.

Options select a parent `title`, positive integer `concurrency` (default 1), `exitOnError` (default
true), and cooperative `signal`. Step definitions supply `title`, `task`, optional task `options`
excluding signal, and a boolean/string/async `skip`. The runner owns terminal states. Step
handles update progress and text and can create caller-owned children. Parent and steps use v1
task events.

Steps can declare a case-sensitive, non-blank `id` unique within a workflow and a `dependsOn` array
of prerequisite IDs. The array may reference earlier or later definitions. Preparation validates
all IDs and dependencies before creating tasks, rejecting duplicate IDs or references, unknown
references and cycles. The scheduler starts ready steps in definition order within the concurrency
limit and returns results in definition order. A step's `skip` predicate and callback are eligible
after all its prerequisites succeed. If any prerequisite fails or is skipped, a dispatched
dependent records a `skipped` result with zero attempts and the first blocking ID from its
`dependsOn` list.

Default failure stops dispatch, drains active callbacks, then preserves the original rejection.
With `exitOnError: false`, independent branches continue and the parent is failed if a step fails.
Runtime close drains accepted work, including steps queued behind prerequisites.

Set `cancelRunningOnError: true` to signal other active steps after the first exhausted failure.
The failed step retains its failure. Other active steps receive a signal that interrupts retry
delays and allows cooperative cancellation of callback work. The workflow waits for cleanup
and rejects with the original failure. A caller abort takes precedence and preserves its
reason. This option defaults to false and requires `exitOnError: true` (the default).

An optional `recordingKey` is a case-sensitive, non-blank string shared across comparable runs.
A step with an explicit `id` in a keyed workflow writes
`workflowStep: { workflowKey, stepId }` in its v1 task events. It keeps its generated task ID
and parent ID. The `LaquWorkflowStepIdentity` type describes the optional field.

`recordStepMetrics: true` adds `workflowStepMetrics` to terminal NDJSON workflow step events.
The exported `LaquWorkflowStepMetrics` type contains a non-negative safe integer `attempts`,
and finite, non-negative `executionMs` and `retryWaitMs` from a monotonic clock. Execution
sums elapsed time in callbacks across attempts. Retry wait measures actual time waiting on retry
timers. Skip checks and time waiting to be scheduled are outside both durations. A skipped step
records zeroes. Cancellation captures elapsed time up to the terminal transition, including any
in-progress attempt or retry delay. Only steps that produce a task event can report metrics.
The option defaults to false and applies only to NDJSON output. Recordings without this field
remain valid schema-v1 input.

`retry` sets the number of extra attempts after callback failures and defaults to zero.
`retryDelayMs` sets the fixed delay between attempts and accepts integers from 0 to 2,147,483,647.
Zero keeps retries immediate. The same step holds a concurrency slot and resets its direct
progress before each retry. Only the task callback is eligible for retry. Application effects
remain the caller's responsibility. Abort interrupts a pending retry delay, stops dispatch and
rejects with the supplied reason after active callbacks settle.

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

## Streaming Event Decoding

`@0disoft/laqu/compat/v1` exports `readEventRecords(source, options?)` and the `EventRecord` and
`EventReaderOptions` types. The async iterator yields `{ event, line, bytes }` with a one-based
physical line number and UTF-8 bytes excluding LF, including CR in CRLF. Blank lines are skipped.
The decoder accepts chunked UTF-8, CRLF and a final line without LF. It ignores unknown additive
fields and supports legacy schema-v1 task events without `ownProgress`, using the recorded ratio
when present. JSON values in recognized text fields are preserved. Invalid UTF-8 or records fail
with a line-numbered error.

`maxLineBytes` is a positive safe integer and defaults to 1 MiB. `maxFieldChars` limits recognized
payload string fields in UTF-16 code units and `maxTaskDepth` limits task hierarchy depth per record. Both
are optional non-negative safe integers. Without them the decoder uses schema rules and the byte
limit. It validates individual events. The CLI also validates state across records. The synchronous
`@0disoft/laqu/testing` `parseEvents()` keeps its existing interface and uses the same schema
validation.

## Recording Inspection API

`inspectRecording(source, options?)` from `@0disoft/laqu/compat/v1` consumes an
`AsyncIterable<Uint8Array | string>` and returns a `Promise<RecordingInspectionReport>`.
It validates v1 events and their hierarchy across one recording. The result follows the same
`laqu.inspect` v1 contract as the CLI and includes typed `RecordingFailedTask` entries. The API
returns text as recorded and writes to no output stream.

`RecordingInspectionOptions` accepts positive safe integers for `maxTasks` (default 1,000),
`maxLineBytes` (default 1 MiB) and `maxRetainedBytes` (default 16 MiB). An optional `AbortSignal`
is checked between records. To interrupt a source that is blocked waiting for input, the
source must observe cancellation too. Invalid records reject with a line-numbered error.

## Recording Comparison API

`compareRecordings(baseline, candidate, options?)` from `@0disoft/laqu/compat/v1` consumes two
`AsyncIterable<Uint8Array | string>` inputs and returns a `Promise<RecordingComparisonReport>`.
It finishes reading the baseline before it starts iterating the candidate.
For file inputs, open each stream inside its async iterator so file errors are delivered during
iteration.
`RecordingComparisonOptions` accepts the inspector's per-input limits and shared cancellation
signal. Set `byStep: true` to include step matches and unresolved observations, or set
`stepMetrics: true` to include both step matching and metrics. The default omits `steps`.
The result follows the `laqu.compare` v1 contract below. A read or validation
failure names the affected side and retains the original error as its cause. Cancellation
rejects with the signal's reason. The API writes to no output stream and returns a report for
valid partial recordings.

`retainSteps: true` keeps step evidence in a separate index and implies `byStep`. Pass
`retainSteps: { maxTasks, maxBytes }` (`RecordingStepRetentionOptions`) to override either per-input
limit. `maxTasks` counts unique task IDs, including unkeyed IDs, so later reuse can be detected.
`maxBytes` counts each ID once in UTF-8 plus each distinct step key as a JSON-encoded
`[workflowKey, stepId]` tuple. Defaults are 10,000 IDs and 4 MiB. Both limits accept positive safe
integers. The index retains only identity, status and step metrics. Regular task counts and retained
failure diagnostics use the ordinary inspection limits.

`evaluateRecordingComparison(report)` returns a `RecordingComparisonDecision` using the same
new-failure check as `compare --fail-on-new-failure`. It consumes the existing report without
mutating it or performing I/O. `pass` means no matched step newly failed. `regression` means a
matched step newly failed. For `indeterminate`, `reason` is the first applicable code in this order:

- `missing-final-summary` when either side lacks a final summary.
- `missing-step-comparison` when the report has no `steps`. Set `byStep` or `stepMetrics`.
- `truncated-steps` when ordinary matching lost a keyed task to eviction, or when independent step
  evidence hit a limit or could not establish the identity of a reappearing task ID.
- `unresolved-steps` when a keyed step cannot be matched unambiguously as terminal on both sides.
  `report.steps.unresolved` contains the observations for each side.
- `no-step-matches` when the reports have no matched steps.

`RecordingStepComparison` names the type of the existing `report.steps` field.

### Recording policy API

`evaluateRecordingPolicy(report, policy)` consumes a `RecordingComparisonReport` and a
`RecordingComparisonPolicy`, performs no I/O, and returns a `RecordingPolicyDecision`. Use
`compareRecordings(..., { byStep: true })` for failure-only policies or `{ stepMetrics: true }` for
attempt or time rules. As with the comparison API, pass `retainSteps` to keep evidence beyond
ordinary task retention. A malformed policy throws before evaluation.

A policy has `version: 1` and a non-empty `rules` array. Each `RecordingPolicyRule` has a non-empty
`workflowKey` and an optional non-empty `stepId`. Identifiers match the recorded values exactly.
There can be one workflow rule per workflow and one exact rule per workflow/step pair. An exact rule
replaces the workflow rule for that step. It may enable any combination of these checks:

- `failOnNewFailure: true` checks for a transition from a non-failed state to failed.
- `maxAdditionalAttempts` is a non-negative safe integer. The check fails when the increase exceeds it.
- `executionTime` requires both `maxIncreaseMs` and `maxIncreasePercent` as finite non-negative
  numbers. A regression must exceed both limits, except that a zero baseline uses the absolute
  limit alone. Percent values use `20` for 20%. Execution time excludes retry wait.

The decision has `schema: "laqu.compare-decision"`, `version: 1`, a `status`, and `issues` and
`violations` arrays. Issues make the decision `indeterminate`, even when known violations are
included. Global issues are `missing-final-summary`, `missing-step-comparison` and `truncated-steps`.
Rule issues are `missing-scope`, `unresolved-step` and `missing-metrics`. An unresolved step outside
the policy scopes does not affect the decision. Rule issues and violations identify the one-based
rule number and recorded keys. Violations also contain `check` (`new-failure`, `additional-attempts`
or `execution-time`) and the baseline and candidate values. With complete evidence, a decision is
`regression` if any check failed, and `pass` otherwise.

`explainRecordingPolicy(report, policy)` runs the same assessment and returns a
`RecordingPolicyExplanation` (`laqu.compare-explanation` v1). Its `decision` is the same
`RecordingPolicyDecision` returned by `evaluateRecordingPolicy()`. The explanation also includes
the following evidence.

- `inputs` gives each input's `hasFinalSummary` and `stepsTruncated`. A missing step comparison
  gives a `null` truncation value. Global evidence issues prevent rule checks from running.
- `checks` lists enabled checks on matched steps, with the one-based `rule`, selectors, baseline and
  candidate values, applied limits and `pass`, `regression` or `blocked` status. A `null` value
  identifies the input whose measurement is unavailable. `increasePercent` is `null` when a value is
  unavailable, the baseline is zero or the percentage is outside the finite number range.
- `unresolvedSteps` gives each selected unresolved step's baseline and candidate observations.
  Rules without observations appear as `missing-scope` in `decision.issues`.

## NDJSON Viewer CLI

The additive package bin `laqu` points to `dist/cli.js`. `laqu view [file|-]` displays one recorded
v1 NDJSON run. `--plain`, `--max-rows N` and `--max-tasks N` control presentation and retention.
`--max-line-bytes N` and `--max-retained-bytes N` accept positive safe integers in bytes and
default to 1 MiB per UTF-8 line and 16 MiB of retained task/log source payload, respectively.
The viewer's field, depth and task-count limits still apply when setting either byte limit.
`--help` writes usage to stdout, while viewing uses stderr. Valid input returns 0 even if recorded
tasks failed; malformed input/arguments/output failures return 2. The executable owns its signal
cleanup and returns 130/143 for SIGINT/SIGTERM. Importing the library installs no new handlers.

Counts/rates/times/aggregates are read from events. Unknown additive fields are ignored; older v1
task records without direct progress fall back to the aggregate. The viewer validates input shape,
finite numbers and hierarchy, bounds lines/state, and sanitizes literal output. A final summary is
authoritative after terminal retention; missing summaries label retained counts as incomplete.
With `--require-summary`, a valid input ending without a summary is still displayed and returns 2.
Without the option it returns 0. A summary with failed tasks satisfies the requirement.
The runtime option `emitEmptySummary: true` writes a final v1 summary with zero counts when no
tasks were created and NDJSON output is enabled by `format: "ndjson"` or `progressPolicy: "jsonl"`.
It defaults to false. JSON array and human output follow their existing contracts.
This CLI introduces no new library import path and requires no runtime dependencies.

## NDJSON Inspector CLI

`laqu inspect [file|-] [--json] [--max-tasks N] [--require-summary]` reads a single recording and writes one
`laqu.inspect` version 1 JSON report to stdout. Files and stdin follow the same one-input rules as
`view`. `--max-line-bytes N` defaults to 1 MiB per line and `--max-retained-bytes N` defaults to
16 MiB of retained task source records. Both accept positive safe integers in bytes. The default
task count cap is 1,000. Inspection discards log records after validation and evicts terminal task
records in retained insertion order when necessary. An over-limit line or active retained set
produces a diagnostic with the line number and applicable byte limit.

- `hasFinalSummary`, `countsSource`, and `tasks` indicate whether counts came from the final summary
  (`final-summary`) or are provisional counts of the latest retained tasks (`retained-tasks`).
- `retainedTaskCount` is the number of retained task IDs. `retainedTasksTruncated` records whether
  any task record was evicted.
- `failedTasks` lists retained task IDs and titles whose last event was failed, with optional
  `parentId`, `message`, `detail` and `location`. `failedTasksTruncated` is true when the final
  summary counts more failures than are listed, or, for a partial recording, when a failed task
  record was evicted.

Valid input returns `0` by default, including partial recordings and those containing failures.
With `--require-summary`, a recording without a final summary returns `2`, writes a diagnostic to
stderr, and leaves stdout empty. Invalid arguments, input or output failures also return `2` with
diagnostics on stderr. The CLI follows the same signal exit codes as `view`.

## NDJSON Comparison CLI

`laqu compare --json <baseline|-> <candidate|->` reads two recordings. It accepts the inspector's
three limit options and applies them independently to each recording. Use `-` for stdin on one
side. JSON is also the default output without `--json`.

`--retain-steps` enables independent step evidence. `--max-step-tasks N` and `--max-step-bytes N`
also enable it and set the corresponding per-input limit. Evidence exhaustion or reuse of a keyed
task ID after eviction marks that side as truncated. Duplicate logical keys remain ambiguous.

The report has `schema: "laqu.compare"`, `version: 1`, `baseline` and `candidate` inspection
reports, and a `delta` field. When both inputs contain a final summary, `delta` has the six
task counts from the summary with values calculated as candidate minus baseline. Otherwise
`delta` is `null`. By default, the command returns 0 for valid inputs. Input errors return 2 with diagnostics
on stderr and no report. Signal and delivery errors follow the inspector contract.

Pass `--by-step` to add a `steps` section to the comparison. `matched` contains unique
`{ workflowKey, stepId, baselineStatus, candidateStatus }` pairs with terminal statuses
from complete recordings. `unresolved` carries both sides' observations. Each side uses
`state: "known"` with its `status`, or one of `missing`, `ambiguous`, `partial`, `truncated`, and
`non-terminal`. `baselineTruncated` and `candidateTruncated` indicate whether a keyed task
was evicted. Such eviction can conceal another occurrence of a retained key, so a truncated
side cannot establish a match. Older v1 records without keys can still be compared by totals.

`--step-metrics` implies `--by-step`. Each entry in `steps.matched` gains a `metrics` object
with `baseline` and `candidate` measurements, and a `delta` whose three values are candidate
minus baseline. An unrecorded side is `null`. The delta is `null` unless both sides recorded
metrics. Partial recordings and unresolved steps continue to follow the step matching rules.
Metrics can affect the exit status when a policy selects a metric check.

`--fail-on-new-failure` implies `--by-step`. A verdict requires both final summaries, at least one
match, no unresolved keyed steps, and no keyed task eviction. A match that changes from
`succeeded`, `skipped`, or `cancelled` to `failed` returns 1. Otherwise a comparison with a
verdict returns 0. Unkeyed tasks do not participate. Valid inputs emit the JSON comparison even
when the verdict is indeterminate, which returns 2 and writes a diagnostic to stderr.

`compare --policy FILE` reads a local UTF-8 JSON policy of up to 1 MiB before reading either
recording. It implies step matching and includes metrics when any rule needs them. It can be used
with `--retain-steps`. Choose either `--policy` or `--fail-on-new-failure`. The `laqu.compare` v1
report remains the default output. `--decision-json` requires `--policy` and switches stdout to one
`laqu.compare-decision` v1 object. Policy mode exits `0` for `pass`, `1` for `regression`, and `2`
for `indeterminate` or invalid input. Invalid policy/input yields a stderr diagnostic and empty
stdout. Valid but indeterminate comparisons write the selected JSON and a stderr diagnostic.

`--explain-json` requires `--policy` and writes one `laqu.compare-explanation` v1 object with the
same exit status. Select one of `--decision-json` and `--explain-json`.

`--scoped-evidence` requires `--policy` and one of these two outputs. It retains comparison
evidence for steps selected by the compiled policy independently of task rows. In this mode
`--max-step-tasks` bounds selected task IDs and `--max-step-bytes` bounds their UTF-8 ID bytes and
encoded workflow keys. `--max-step-identities` and `--max-step-identity-bytes` apply only in this mode
and cap the history of all task IDs, including unkeyed tasks, at 100,000 IDs and 16 MiB by default.
Exhausting either budget or encountering an ID reused after eviction that was or is selected
produces `truncated-steps`. Ambiguous, missing, or incomplete selected evidence remains
indeterminate under the same decision schema. Every input event still goes through normal
recording validation.

### Timing baseline CLI

`laqu baseline create --profile NAME [--policy FILE] <recording|->...` reads up to 100 recordings,
with one optional stdin input, and writes one `laqu.timing-baseline` v1 object to stdout. It accepts
the usual recording line, task and retained-byte limits. An input with no final summary or
truncated step evidence fails the command with exit `2`. The profile is an exact, user-supplied
label of up to 256 UTF-8 bytes.

The artifact contains `profile`, `recordingCount`, `duplicatesIgnored` and `steps`. Duplicate
schema-v1 event sequences count once after decoding. Each step entry contains `workflowKey`,
`stepId`, `sampleCount`, `medianExecutionMs` and `madExecutionMs` (the median absolute deviation
from the median). Only unambiguous succeeded steps with at least one recorded attempt
contribute time samples. A creation policy applies the same exact-step precedence as comparison.

`compare --policy FILE --timing-baseline TIMING.json --profile NAME` uses the artifact's median
for execution-time rules on matched steps. The artifact file is limited to 16 MiB. Both
positional recordings still need complete, unambiguous evidence for the comparison. Their
recorded statuses and attempt counts remain the source for the other policy checks. The raw
`laqu.compare` report continues to describe the two recordings. `--explain-json` adds
`timingBaseline` with the artifact and candidate profile names and recording count. Each
execution-time check adds `timingBaseline` with the step statistics or `null` if absent.

A profile mismatch (`timing-baseline-profile-mismatch`), missing step
(`missing-timing-baseline-step`), or fewer than five samples (`insufficient-timing-samples`)
blocks the timing check and produces an indeterminate comparison (exit `2`). Invalid timing
files exit `2` before reading the positional recordings and leave stdout empty. The profile
is asserted by the caller. The deviation is diagnostic and the rule thresholds determine
the verdict.

### Extended recording and CI contracts

- `baseline validate FILE` writes `laqu.baseline-validation` v1. Optional `--profile NAME`,
  `--environment FILE` (an 8 KiB JSON object) and `--policy FILE` check profile equality,
  selected environment fields and required timing scopes. Valid artifacts exit 0. With
  `--require-ready`, empty, undersampled or incompatible artifacts emit the report and exit 2.
- `compare --diagnostics-json` implies step comparison and writes
  `laqu.compare-diagnostics` v1 with the report, optional policy decision and per-input
  counters. The first evidence loss freezes its counters. An ID reuse has no limit option.
- The events entry exports `createRecordingTimingBaseline(recordings, options)` for a sync or
  async iterable of asynchronous recording streams. Options include the required profile,
  optional policy, inspection limits and abort signal. `validateRecordingTimingBaseline(value,
  { profile })` throws on malformed artifacts and reports readiness for valid ones.
  Policy evaluators accept an optional third argument with a timing baseline and profile.
- `recordingEnvironment` accepts nonempty platform, architecture and workload strings
  (up to 256 UTF-8 bytes each) and positive safe integer nodeMajor and concurrency fields.
  Supply at least one field. Baseline samples must agree. All fields present on the
  baseline must match the candidate. The runtime records only supplied values.
- Workflow `recordWaitMetrics` implies step metrics. `dependencyWaitMs` measures time from
  workflow dispatch initialization to prerequisite release. `queueWaitMs` runs from eligibility
  until dispatch. Rules can limit candidate minus reference milliseconds with
  `maxRetryWaitIncreaseMs` and `maxQueueWaitIncreaseMs`. Missing values block the check.
  Synchronous `shouldRetry` and `retryDelayMs` callbacks receive the one-based failed attempt,
  error and signal within the retry budget. Delays must be integers from 0 to 2147483647 ms.
- `compare-timing --baseline FILE --profile NAME --policy FILE <recording|->...` produces
  `laqu.compare-timing` v1. Only execution-time checks apply. Each selected step needs
  five distinct valid observations per side and complete candidate coverage. Quality counters
  distinguish failures, ambiguity, missing metrics, unexecuted steps and missing observations.
  Exit codes are 0 for pass, 1 for regression and 2 for indeterminate or invalid input.
- `executionTime.madMultiplier` requires the increase to also exceed the baseline MAD
  times this multiplier. `maxRelativeMad` caps MAD divided by median for the reference and
  any repeated candidate. Zero median with positive MAD is unstable, zero MAD is stable.
  Both options accept finite nonnegative values and require baseline statistics.
- `formatRecordingPolicyExplanation(explanation, format)` from the events entry returns
  newline-terminated text or Markdown. The default is `text`. Policy comparisons accept
  `--summary-file NEW_FILE` (exclusive creation, default Markdown), `--summary-format text`,
  or `--github-summary` (append to GITHUB_STEP_SUMMARY). File errors exit 2 before JSON output.

### Policy validation CLI

`laqu policy validate FILE` uses the comparison policy's UTF-8 loader, 1 MiB limit and rule
validator. It needs only the policy file. Exit `0` writes one `laqu.policy-validation` v1 JSON
object with `ruleCount` and `requiresMetrics`. Exit `2` writes a diagnostic to stderr and leaves
stdout empty. Signal and delivery errors follow the comparison command contract.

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

## Recording analysis in 3.20–3.29

- Runtime options accept `recording.detail` (full, balanced or lifecycle) and optional sampling thresholds.
- `@0disoft/laqu/events` exposes `baselineSamples`, `timingTrend`, `baselineStability`, `retryCost`, `simulateConcurrency`, `analyzeRecordingSuite`, `formatRecordingSuite`, `RecordingSuite` and `SuiteOptions`.
- `@0disoft/laqu/export` exposes `exportTraceBatches` for byte- and span-limited OTLP JSON.
- `@0disoft/laqu/testing` provides `createTestRecording`, `assertRunFinished` and `assertAttemptSequence`.

See [v3](v3.md) for CLI mappings and limits.

## 3.30–3.38 additions

- Root exports `getOutputStats(runtime)` and the `OutputStats` type. Opt in with
  `outputStats: true`. The snapshot is read-only. Disabled runtimes return undefined.
- `/events` exports `analyzeRecording` and `AnalysisOptions` for single-pass collection.
  Use `resourceUsage` and per-input `limits` to inspect completeness and cap evidence.
- `analyzeRecordingSuite` accepts `diagnose`, `top` and `concurrency` for ranked changes and
  estimates. `formatRecordingSuite(result, "text", "full")` adds scoped comparison details.
- `recordingPolicyCoverage(input, policy)` and `diffRecordingPolicies(report, before, after)`
  use the native v2 selector and decision engine. Policy comparisons are informational.
- `createRecordingTimingBaseline(inputs, {profile, window})` retains a rolling window.
  `baselineOverview(inputs)` returns readiness per artifact. It never pools environments.
- `recommendConcurrency(input, levels, threshold?)` and
  `simulateStepReduction(input, {stepId, reducePercent, concurrency})` use fixed durations.
  Matching invocations are reported separately.

The [v3 guide](v3.md#330) lists CLI options and limitations. Existing v2 recordings, timing
baselines and LQ3 indexes remain readable by earlier releases. Remove new flags before rollback.
