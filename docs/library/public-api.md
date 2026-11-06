# Public API

This document summarizes the public package surface for `@0disoft/laqu`.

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
migration and are intended for a minor release.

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
