# Changelog

Notable user-facing changes to `@0disoft/laqu` are recorded here. The project follows
[Semantic Versioning](docs/library/semver.md).

## [Unreleased]

## [3.38.1] - 2026-12-20

- Balanced recording now handles exact decimal progress thresholds in both directions.
  Updates that emit no event leave the recording interval unchanged.
- Bounded replay stops at the requested index page, even when the next page is unreadable.
- Recording verification checks parent and child relationships, workflow dependencies,
  attempt outcomes and elapsed execution and retry times. Timing baselines reject
  contradictory retry histories. Previously accepted inconsistent inputs may now fail validation.
- Merging preserves task references in updates and marks synthetic trace timing even
  when producers only emitted run start and finish events.

## [3.38.0] - 2026-12-17

### Upgrading from 2.18.0

**Breaking change.** The root package and `/events` now use lifecycle events
(`laqu.event` v2) for machine output. Use `@0disoft/laqu/compat/v1` for snapshot
consumers. Give recorded workflows a `recordingKey`, unique step IDs and distinct
`invocationKey` values for repeated runs.

Keep original recordings and policies, run `laqu migrate check DIR`, and rebuild
timing baselines from original runs. To roll back, reinstall `@0disoft/laqu@2.18.0`
and restore the originals. See the [migration guide](https://github.com/0disoft/laqu/blob/v3.38.0/docs/library/v3.md).

### Comparison and analysis fixes

- Keep skipped attempt checks indeterminate in policy diffs and reject missing workflow path segments.
- Respect inclusive execution, MAD and concurrency thresholds. Preserve simultaneous finishes when simulating step reductions.

### Included milestones

- 3.38.0 Diagnose scoped CI regressions in a single report.

- 3.37.0 Compare concurrency choices and step speedups.

- 3.36.0 Build exact rolling baselines and list environment readiness.

- 3.35.0 Show effective policy selectors and compare policy decisions.

- 3.34.0 Load LQ3 checkpoint pages on demand.

- 3.33.0 Expose opt-in output and journal statistics.

- 3.32.0 Bound analysis evidence and expose section completeness.

- 3.31.0 Compose single-recording analyses in one pass.

- 3.30.0 Select report sections and show scoped comparison details.

- 3.29.0 Generate a single-pass, reproducible CI analysis suite.

- 3.28.0 Batch OTLP requests and mark synthetic producer timelines.

- 3.27.0 Estimate concurrency and quantify retry cost and recovery.

- 3.26.0 Inspect sample provenance and trends under a shared baseline byte limit.

- 3.25.0 Stream index creation and page checkpoint directories.

- 3.24.0 Support bounded stdin spooling and portable output publication.

- 3.23.0 Choose full, balanced or lifecycle recording detail.

- 3.22.0 Validate decoded fields directly and omit unused projections.

- 3.21.0 Scope native policy rules to workflowPath and invocationKey.

- 3.20.0 Unify declared and observed workflow evidence.

- 3.19.0 Export verified recording spans to OTLP JSON without a network client.

- 3.18.0 Compare critical paths, rank slowdowns and report concurrent work.

- 3.17.0 Explain native policy decisions and preflight policy evidence.

- 3.16.0 Inspect sample quality, update exact windows and compare native timing baselines.

- 3.15.0 Add bounded range and workflow replay with paged checkpoint lookup.

- 3.14.0 Stream and verify merged producer recordings with bounded log retention.

- 3.13.0 Explain workflow coverage independently of recording integrity.

- 3.12.0 Compile timing and policy evidence once per incremental run.

- 3.11.0 Reuse canonical journal output, batch hashing and compare only mutable task fields.

- 3.10.0 Unify recording option parsing and add native testing helpers.

- 3.9.0 Stream incremental CI decisions for independently sealed task occurrences.

- 3.8.0 Merge timing samples and apply rolling windows with exact median and MAD.

- 3.7.0 Merge producer recordings with causal ordering and duplicate checks.

- 3.6.0 Index verified NDJSON for sequence or elapsed-time suffix replay.

- 3.5.0 Expose first-attempt duration, failed attempt count and time per matched step.

- 3.4.0 Analyze critical paths per workflow invocation.

- 3.3.0 Match repeated workflow invocations by workflowKey, workflowPath, invocationKey and stepId.

- 3.2.0 Retain selected terminal evidence independently of viewer eviction.

- 3.1.0 Inspect integrity and recover a contiguous prefix.

- 3.0.0 introduces lifecycle recordings, verified reports, sample provenance and /compat/v1. See docs/library/v3.md.

### Earlier 2.x work

- Use `compare --policy FILE --summary-file NEW_FILE` for Markdown, `--summary-format text` for plain text, or `--github-summary` for GitHub Step Summary. Import `formatRecordingPolicyExplanation` from `/events` for custom integrations.

- Set `executionTime.madMultiplier` for an additional strict MAD threshold or `maxRelativeMad` for a MAD/median stability limit. Both require a timing baseline. Repeated comparisons also check candidate stability.

- Run `laqu compare-timing --baseline FILE --profile NAME --policy FILE run1.ndjson ...` to compare repeated timing samples. Each selected step needs five distinct successful samples and complete candidate coverage.

- Set `recordingEnvironment` on the runtime to record explicit workload and platform fields. Use `baseline validate --environment FILE --policy FILE` to check compatibility and required timing scopes.

- Set `recordWaitMetrics: true` to include dependency and queue times. Policy rules accept `maxQueueWaitIncreaseMs` and `maxRetryWaitIncreaseMs`. Missing measurements block those checks.

- Workflow steps can use synchronous `shouldRetry` and `retryDelayMs` callbacks receiving `{ attempt, error, signal }` after each eligible failure. Fixed delays and the retry count still apply.

- Live replay batches adjacent evictions and updates independent roots incrementally alongside nested tasks.

- Import `createRecordingTimingBaseline` and `validateRecordingTimingBaseline` from `@0disoft/laqu/events`. Pass `{ timingBaseline, profile }` as the third argument to either policy evaluator.

- Use `compare --diagnostics-json` for the first evidence loss, relevant limit option and usage per input.

- Use `laqu baseline validate FILE [--profile NAME]` to inspect sample counts and profile compatibility. Add `--require-ready` to exit 2 for empty, mismatched or undersampled baselines.

## [2.18.0] - 2026-12-08

### Added

- `evaluateRecordingComparison()` in `@0disoft/laqu/events` exposes the new-failure check with a
  typed verdict and reason codes for incomplete comparisons.
- `laqu view` accepts `--max-line-bytes` and `--max-retained-bytes` to adjust its byte limits.
- `compare --retain-steps` and the `retainSteps` comparison option keep bounded step evidence
  independently of retained task rows.
- `compare --policy FILE` and `evaluateRecordingPolicy()` apply workflow and step rules for new
  failures, additional attempts and execution time. `--decision-json` emits a versioned decision.
- `policy validate FILE` checks a policy before any recordings are read. `compare --explain-json`
  and `explainRecordingPolicy()` show the applied rules, check outcomes, thresholds and input evidence.
- `compare --scoped-evidence` optionally retains only policy-selected step evidence with a separate
  bounded task ID history for detecting reuse.
- `baseline create` builds reusable timing reference artifacts from repeated NDJSON recordings.
  Policy comparisons can use the per-step median with `--timing-baseline FILE --profile NAME`.

### Changed

- Live NDJSON replay sends only changed task rows while the retained tree is stable.
- Live NDJSON replay incrementally adds and evicts flat task rows within small batches.

### Compatibility

- Node.js 22+, ESM imports, event schema version 1 and default CLI output remain supported.
  Scoped evidence, policy explanations, and timing baselines are opt-in.

## [2.12.0] - 2026-12-07

### Added

- `laqu inspect --require-summary` rejects recordings without a final summary with exit code 2
  and leaves stdout empty. The default still reports provisional counts for partial recordings.
- Added typed `compareRecordings()` to `@0disoft/laqu/events` for streaming comparison reports.
- Added `laqu compare --fail-on-new-failure` to detect new failures in matched workflow steps.
- Added opt-in `recordStepMetrics` for attempt counts, execution time, and retry wait on terminal
  NDJSON workflow step events.
- Added `laqu compare --step-metrics` and the `compareRecordings()` `stepMetrics` option for
  comparing measurements between matched steps.

### Changed

- Plain NDJSON replay renders pending records directly while the retained task tree is unchanged.
- Recording replay reuses validated task links across updates, and ANSI tokenization skips directly
  between escape sequences when laying out long terminal text.

### Fixed

- Runtime close waits for other active scopes when called from a completed task context.
- GitHub Actions summaries retain task durations after completed rows are evicted.
- Child-process logs keep a literal carriage return at the end of an unterminated line.
- JSON output escapes display controls while preserving the decoded values.
- Pending viewer reads stop on status-stream failure, and errors raised while registering drain
  listeners reach the caller.
- Manual tasks sharing an abort signal preserve their cancellation transitions.

### Compatibility

- Node.js 22+, ESM package imports, default CLI output, and event schema version 1 remain supported.
  Workflow measurements and the comparison failure check are opt-in.

## [2.9.0] - 2026-12-06

### Added

- `laqu view --require-summary` reports a missing final NDJSON summary with exit code 2 after
  displaying the partial recording. Viewing partial input remains successful by default.
- Added the opt-in `maxPendingOutputBytes` runtime option for pending UTF-8 status payload.
- Added `readEventRecords()` to `@0disoft/laqu/events` for bounded, streaming schema-v1 NDJSON decoding.
- Added `laqu inspect --json` for final or provisional task counts and retained failure diagnostics.
- Added workflow step `id` and `dependsOn` for scheduling prerequisites and independent work.
- Added per-step `retryDelayMs` for abortable waits between retry attempts.
- Added opt-in `emitEmptySummary` for zero-task NDJSON recordings.
- Added `--max-line-bytes` and `--max-retained-bytes` to `laqu inspect` with line-numbered diagnostics.
- Added typed `inspectRecording()` to `@0disoft/laqu/events` for streaming recording reports.
- Added `laqu compare --json` for task-count deltas between complete runs and separate reports for
  both inputs, including partial runs.
- Added opt-in workflow recording keys and `laqu compare --by-step` for matching recorded steps.
- Added `cancelRunningOnError` for cooperative cleanup of active workflow steps after a failure.

### Changed

- Live progress reuses its task ordering and unused rows between updates to an existing task tree.
- Queued plain and JSON writes keep their encoded payload and delivery order through backpressure.
- Recording inspection and viewing share validation and an indexed retention policy.

### Compatibility

- Existing imports, default output routing, workflow defaults, Node.js 22+, and event schema
  version 1 remain supported. The new workflow step identity is optional, and partial inputs
  remain valid in the viewer by default.

## [2.2.1] - 2026-12-06

### Fixed

- Preserve CRLF child-process logs across chunks and reject invalid custom meter sizes. Meter
  callback failures reach the stream with their cause.
- Preserve status-stream write failures through delayed cleanup and stop tracked children when
  status output fails.
- Allow a later runtime to retry cancelled update checks and write update-cache files exclusively.
- Keep CI command markers and Unicode bidirectional controls inert in ordinary status output.

### Changed

- Reduce work when wrapping ASCII text and fragmenting long child-process log lines.
- Reuse formatted count and rate values across live ledger layout and rows.
- Separate terminal screen state and progress calculations from stream delivery and task storage.

## [2.2.0] - 2026-11-07

### Added

- Added `@0disoft/laqu/testing` with isolated real-runtime captures, manual measurement clocks,
  fake TTY/backpressure/error streams, NDJSON parsing and latest-state task/summary assertions.
- Added declarative `workflow()` steps with typed context, sequential/bounded parallel execution,
  async skip conditions, explicit retries, failure collection and cooperative cancellation.
- Added `laqu view` for file/stdin NDJSON with live/plain rendering, recorded units/timing/hierarchy,
  final summaries, bounded input/retention, line-numbered errors and CLI signal cleanup.
- Added opt-in GitHub Actions output with runtime-wide grouping, escaped failure annotations,
  source locations, and bounded Job Summary tables without writing caller stdout.
- Added `trackProcess()` for existing piped child processes with explicit stdout routing, bounded
  binary capture, coordinated UTF-8 logs, exit/error tracking, and signal-driven cancellation.
- Added decimal/IEC byte units, custom unit labels, public `formatBytes()`, and per-task COUNT/RATE
  formatters with safe fallback, responsive column widths, and numeric event metadata preservation.
- Added opt-in ETA, direct count rate, and elapsed timing with responsive live columns, a recent
  five-second moving average, idle refresh, and optional finite `task.timing` event fields.
- Added lazy `iterate()` helpers for synchronous/asynchronous sources and backpressure-aware Node
  stream `meter()` transforms, with automatic counts, completion, failure, and cancellation states.

### Changed

- Expanded feature navigation and runnable examples, added a consumer testing guide, and updated
  the product/architecture contracts and release verification instructions.

### Compatibility

- All features in this release are additive. Node.js 22+, ESM, clean caller stdout, and event
  schema version 1 remain supported, with no third-party runtime dependencies.
- Timing and GitHub Actions output are opt-in; workflow retries default to zero and cancellation
  remains cooperative. Existing manual/scoped task APIs need no migration.
- The package adds the `laqu` executable and `/testing` export while preserving existing imports.

## [2.1.2] - 2026-10-25

### Fixed

- Allowed bounded output batches on accepting Node.js Writable streams while completion callbacks
  are pending, preventing false buffer overflows without bypassing backpressure or flush waits.
- Stopped repeated ancestor invalidation once a task is already dirty and uncached, avoiding a
  full ancestry walk for every progress update while still invalidating rebuilt lifecycle snapshots.
- Wrapped full live log messages to terminal width instead of clipping away trailing error causes,
  preserving sanitized graphemes without consuming the live task-row budget or repeating logs.
- Rejected counter arithmetic overflow before mutation and scaled weighted aggregates to keep
  finite event values, including the accumulated contribution of pruned children.
- Drained synchronous task/log bursts in bounded batches when the output stream is immediately
  writable, retaining the pending-record limit and backpressure failure behavior for blocked sinks.
- Reused immutable task snapshots and restricted plain/JSON output comparisons to changed tasks
  and their ancestors, without reducing terminal-task retention or dropping lifecycle records.
- Measured canonically decomposed Hangul using composed syllable widths while preserving the
  original text through clipping and wrapping.

## [2.1.1] - 2026-10-25

Version 2.1.0 was not published: release verification caught a bundled-consumer test path that
older Bun versions interpreted as a package specifier. The fixture now uses an absolute entry path.

### Added

- Added a responsive live ledger with aligned task, progress, count, percentage, and state columns.
- Added the installed version to the live header and optional background stable-version notices
  with bounded requests, a 24-hour cache, and cancellation when runtimes close.

### Fixed

- Validated task updates before mutating lifecycle state and preserved live layout across
  consecutive terminal resizes.
- Bounded grapheme traversal when clipping long terminal text and used a ring buffer for retained
  logs to avoid shifting the full retention window for every new log.
- Released consumed plain and JSON frames and compacted empty queue slots during continuous
  backpressure, preventing processed output from accumulating while the pending queue stays small.
- Skipped full task-tree snapshots during silent and never-output flushes while preserving
  retention, scoped callback results, and explicit stream error reporting.
- Removed the eager grapheme array from line wrapping, reducing temporary allocations when live
  failure diagnostics or callers wrap long strings without changing the rendered text.
- Recalculated tab stops after wrapping and split oversized tab expansions across bounded lines,
  preserving ANSI sequences, wide graphemes, consecutive tabs, and explicit newlines.
- Kept standalone indeterminate symbols consistent between compact and ledger layouts without
  replacing mixed child aggregates with a leaf-task symbol.
- Prioritized failed live tasks and preserved full failure diagnostics in scrollback once per
  changed cause, even when the live row budget or terminal-task retention hides their rows.
- Preserved successful scoped callback results when automatic output flushing or deferred close
  fails. Explicit `flush()` and `close()` still report the sticky output error.
- Cancelled signal-bound manual tasks safely while close drains scoped callbacks, without an
  uncaught exception or relaxing the restriction on caller mutations during shutdown.
- Kept active scoped task records until their callbacks settle, so terminal-record pruning cannot
  replace a late callback failure with `Unknown task id` or leave the summary counting it as a
  success. Normal retention resumes after the callback settles.
- Read error messages once and tolerate throwing prototype checks, preserving original scoped
  failures and terminal status when a caller throws an unusual object or revoked Proxy.

### Compatibility

- Package exports, event schema version `1`, and Node.js 22+ support remain unchanged.
- The new `checkForUpdates` option is backward compatible. Checks are limited to human TTY output
  outside CI and can be disabled with `checkForUpdates: false`.

## [2.0.0] - 2026-09-27

### Added

- Added `LAQU_OUTPUT_WRITE_TIMEOUT` and `LAQU_OUTPUT_STREAM_IN_USE` output error codes.
- Task events now include `ownProgress` with the task's direct count or ratio alongside the existing
  aggregate `progress` field.

### Changed

- A status stream now has one active runtime owner. A second runtime using that stream fails
  immediately; use one runtime with child tasks or separate streams.
- Plain and machine-readable output preserve task creation, terminal transitions, and retained logs
  in mutation order while frequent progress updates may be combined.
- Human output shows direct `current/total` counts or counter values without assigning a percentage
  to counters; parent rows continue to show their child aggregate.
- `flush()` and `close()` wait for laqu's writes to complete on Node.js `Writable` streams.

### Fixed

- Kept the original scoped task error when status output also fails.
- Preserved parent progress when completed child records are pruned and enforced retention in
  silent-output modes.
- Preserved visible text between ST-terminated OSC controls.

### Compatibility

- Concurrent runtimes sharing one status stream no longer fall back to plain output. See the
  [2.0.0 migration guide](docs/library/migration-guide.md).
- Package exports and event schema version `1` remain unchanged.

## [1.1.9] - 2026-08-13

### Added

- Added runnable examples for clean stdout, nested task trees, and versioned NDJSON events.
- Added a terminal preview and direct links to API, compatibility, migration, contribution, and
  security documentation.
- Added contribution guidance, private vulnerability-reporting guidance, and structured GitHub
  issue forms.

### Changed

- Reworked the README around the core workflow: human progress on stderr, caller-owned data on
  stdout, and versioned events for machine consumers.
- Expanded the packed-package consumer check to execute all new examples and require the README
  preview asset in the published tarball.
- Clarified npm search metadata and removed the misleading `tui` keyword.
- Added a blocking minimum-runtime job for Node.js 22.

### Compatibility

- No runtime API or event-schema changes.
- Lowered the minimum supported runtime from Node.js 24 to Node.js 22 after the full package and
  packed-consumer checks passed on main.

## [1.1.8] - 2026-08-10

### Fixed

- Preserved updates that race an active output flush.
- Stabilized cross-platform PTY resize verification.

### Changed

- Adopted the TypeScript 7 toolchain.

[Unreleased]: https://github.com/0disoft/laqu/compare/v2.2.0...HEAD
[2.2.0]: https://github.com/0disoft/laqu/compare/v2.1.2...v2.2.0
[2.1.2]: https://github.com/0disoft/laqu/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/0disoft/laqu/compare/v2.0.0...v2.1.1
[2.0.0]: https://github.com/0disoft/laqu/compare/v1.1.9...v2.0.0
[1.1.9]: https://github.com/0disoft/laqu/compare/v1.1.8...v1.1.9
[1.1.8]: https://github.com/0disoft/laqu/releases/tag/v1.1.8
