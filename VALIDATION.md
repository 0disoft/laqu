# Validation

This document owns stable validation names for `@0disoft/laqu`.

## Validation Source of Truth

- Workspace command intent: `laqu_check`
- Direct package command: `bun run check`
- Package artifact command: `bun run pack:check`
- Optional local benchmark intent: `laqu_bench_quick` (`bun run bench:quick`)

## Standard Validation Names

- format
- lint
- typecheck
- test
- build
- pack-check
- docs
- check

## Required Final Report

Final responses must list executed validations, passed validations, skipped validations, skip reasons, and remaining risk.

## Runner Policy

The `ssealed` scaffold was adopted with runner `none`, so ssealed does not own package scripts.
The project-owned runner surface is package.json scripts.

## Hygiene Validation

Repository hygiene file changes must check line-ending churn, binary diff pollution,
tracked secret files, ignored build/cache artifacts, and generated-output drift.

## Required Validation

- Routine source, test, docs, and scaffold changes: `laqu_check` or `bun run check`.
- Public export, package metadata, dist artifact, or release surface changes: `bun run pack:check` after `bun run check`.
- Scaffold provenance changes: `ssealed doctor . --json`.

## Iterable and Stream Helpers — 2026-11-07

- `bun run check` passed: typecheck, lint, formatting, build, and 247 tests; one PTY test skipped
  because its platform harness was unavailable. New cases cover iterable exit/failure/abort and
  byte/object meters, custom sizes, pipeline failure, cancellation, and slow-consumer backpressure.
- `bun run pack:check` passed: offline tarball install, ESM wrapper execution, strict TypeScript
  declarations, all public imports, and four examples. No dependency, CI, or version changes.
- Real terminal and other Node.js/OS runtime combinations were not exercised in this local run.

## Timing Metrics — 2026-11-07

- `bun run check` passed: typecheck, lint, formatting, build, and 257 tests; the Windows ConPTY
  smoke test was skipped because its harness is unavailable. New cases use a deterministic
  monotonic clock to check the moving window, idle decay, resets, terminal freezing, finite event
  fields, responsive layouts, and live refresh timer cleanup.
- `bun run pack:check` passed with offline tarball installation, ESM timing/wrapper usage, strict
  public declarations, all package imports, and five examples with parseable caller stdout.
- Updated README, public API, migration guide, and unreleased changelog. Timing is opt-in; event
  schema remains version 1. No package metadata, dependencies, CI, or repository hygiene changes.
- Cross-platform/Node.js-version runs, a real terminal, and benchmarks were not exercised; this
  run covers local source, fake terminals, and installed-package consumers only.

## Byte Units and Formatters — 2026-11-07

- `bun run check` passed: typecheck, lint, format, build, and 265 tests. One Windows ConPTY
  test was skipped because its harness is unavailable. New cases cover decimal/IEC boundaries,
  raw event metadata, custom units, callback fallback/sanitization, and responsive columns.
- `bun run pack:check` verifies the installed public formatter/types and six examples, including
  byte metering with clean caller stdout. Real terminals and other Node.js/OS versions were not
  exercised locally; benchmarks were omitted because this is a display/API extension.
- Updated README, public API, migration guide, changelog, and consumer fixtures. No version,
  dependencies, CI, package metadata, or repository hygiene changes.

## Child Process Adapter — 2026-11-07

- `bun run check` passed: typecheck, lint, format, build, and 279 tests; one Windows ConPTY
  smoke test was skipped because its harness is unavailable. Fourteen new tests cover binary
  output routing, native spawn failure, exit/signal errors, abort cleanup, bounded capture,
  UTF-8 fragments, runtime draining, late/duplicate attachment, and kill escalation.
- `bun run pack:check` passed: offline installed-package ESM and strict public TypeScript consumers,
  all public imports, and seven examples, including real Node subprocess logs and captured JSON.
- Real subprocess paths ran locally on Windows; stubborn-child escalation and inherited open
  pipes used simulated processes. Unix process trees, real terminal rendering, external process
  libraries, and other Node.js versions were not verified locally. Benchmarks were outside scope.
- Updated README, public API, migration guide, changelog, and consumer fixtures. No new dependencies,
  package metadata/version, CI, repository hygiene, or default process-global handler changes.

## GitHub Actions Output — 2026-11-07

- `bun run check` passed: typecheck, lint, format, build, and 287 tests. One ConPTY smoke test
  was skipped because its harness is unavailable. Eight cases cover concurrent grouping,
  annotation escaping, literal logs, source locations, bounded/pruned summaries and delivery failure.
- `bun run pack:check` passed: offline installed consumers, strict public declarations and eight
  examples, including annotations on stderr, caller JSON on stdout and a temporary summary file.
- Command syntax and stderr support were checked against GitHub's toolkit/runner source. No actual
  hosted Actions run or GitHub UI verification was performed; local checks do not establish that.
- README, public API, migration guide, changelog and consumer fixtures were updated. No version,
  dependency, package metadata, CI workflow, or repository hygiene changes.

## NDJSON Viewer — 2026-11-07

- `bun run check` passed: typecheck, lint without warnings, format, build, and 300 tests. The
  existing Windows ConPTY smoke test was skipped because its harness is unavailable.
- Thirteen viewer tests cover split UTF-8/CRLF, schema/numeric/hierarchy validation, line limits,
  legacy/additive fields, source aggregates/timing, bounded state, real producer records, safe
  terminal/CI text, live refresh before EOF, resize/abort cleanup, backpressure and real CLI inputs.
- `bun run pack:check` passed with offline tarball installation, strict consumers, nine examples,
  installed bin resolution through offline `npm exec`, help, file input and stdin execution.
- The package adds only the `laqu` bin metadata; root/subpath exports, dependencies, package
  version, CI workflows and repository hygiene stay unchanged. README, API/migration docs,
  changelog and package-consumer checks were updated.
- Live output used a simulated terminal locally. Hosted Actions UI, real ConPTY and other OS/Node
  combinations remain unverified; benchmarks were omitted because this is a viewer/API extension.

## Declarative Workflows — 2026-11-07

- `bun run check` passed: typecheck, lint without warnings, format, build, and 313 tests; the
  existing Windows ConPTY smoke test was skipped because its platform harness is unavailable.
- Thirteen workflow tests cover typed context, ordered results, bounded concurrency, skip reasons,
  original rejection values, explicit retries/progress reset, cooperative abort, retention and
  external/in-callback close draining. Failures stop dispatch before scoped output cleanup.
- `bun run pack:check` passed: offline installed ESM and strict TypeScript consumers, ten examples
  with caller stdout preserved, and the existing installed viewer executable checks.
- README, public API, migration guide, changelog, and consumer fixtures were updated. Public APIs
  are additive minor-release changes. No version, dependencies, package metadata, CI, repository
  hygiene or process-global handler changes. Cross-platform/Node-version and real terminal checks
  were not run; arbitrary callbacks must cooperate with cancellation, and retries cannot undo effects.

## Public Testing Utilities — 2026-11-07

- `bun run check` passed: typecheck, lint without warnings, format, build, and 327 tests. The
  existing Windows ConPTY smoke test was skipped because its platform harness is unavailable.
- Fourteen new tests cover real workflow/event capture, deterministic timestamps/rate/ETA/elapsed,
  isolated clocks/streams, live resize/listener cleanup, plain output, latest-state assertions,
  ambiguous titles, parser errors/field limits, bounded UTF-8 capture, backpressure and output errors.
- `bun run pack:check` passed with an offline tarball install, all five public imports, strict
  TypeScript testing/workflow consumers, eleven examples and installed viewer executable checks.
- Updated README, public API, compatibility/migration docs, changelog and consumer fixtures. The
  additive minor-release package change is only the `/testing` export. Internal clock injection
  preserves default production clocks; task event timestamps now consistently use snapshot time.
- No dependency/version, CI workflow/runner, repository hygiene or default process-handler changes.
  Local environment: Windows, Node.js 24.18.0, Bun 1.4.4. Real terminals, other OS/Node combinations,
  Vitest-specific integration and benchmarks were not exercised. The test clock measures time but
  does not execute timers; application work must use injected runtimes/streams and cooperate on abort.

## 2.2.0 Release Preparation — 2026-11-07

- `bun run check` passed on Windows/Node.js 24.18.0/Bun 1.4.4: typecheck, lint, format, build and
  327 tests, zero failures. One Windows ConPTY smoke test was skipped because its harness is absent.
- `bun run pack:check` passed for `@0disoft/laqu@2.2.0`: an offline tarball install, five public
  imports, strict TypeScript consumers, eleven examples, and installed viewer file/stdin/help checks.
- `node tools/extract-release-notes.mjs v2.2.0 <temporary-output>` extracted the curated release
  section successfully. The existing preview generator refreshed the renderer-owned SVG for 2.2.0.
- Updated README/examples navigation, consumer testing guide, product/architecture/operations docs,
  public API and migration guidance, changelog and version-derived metadata. New capabilities are
  additive; Node.js 22+, ESM, event schema v1 and zero third-party runtime dependencies are retained.
- No dependency, CI workflow/runner, repository hygiene or environment protection settings changed.
  External settings were inspected: the npm environment exists and currently has no protection
  rules; documentation now describes configured rules rather than asserting nonexistent reviewers.
- This records local preparation, not hosted CI or publication. Main CI, release workflow, registry
  metadata and installed published-package verification provide the separate remote release evidence.
  Benchmarks and manual terminal UI checks were omitted because no rendering behavior changed here.

## Repository Shape

library validation must protect public API compatibility, runtime compatibility, package exports, generated declarations, and consumer fixture behavior.

## Local Failure Preservation Checks — 2026-10-12

- `a76ad8b` retains an active scoped task until its callback settles. Six regression cases failed
  before the fix; eight final cases also cover an already-aborted scope and release back to normal
  retention. Human, JSON, NDJSON, silent, and never-output modes preserve the original failure.
- `39b1ef4` reads an Error message once and handles throwing prototype checks. Three new cases
  preserve scoped/manual failure status and original rejection values without serializing private
  error objects. A test-harness correction avoids `assert.rejects` inspecting a revoked Proxy.
- Final `bun run check`: typecheck, lint, format, build passed; 149 tests passed, zero failed, one
  skipped because the Windows ConPTY harness was unavailable (150 total). Environment: Windows,
  Node.js 24.18.0, Bun 1.4.2. This run does not establish Node.js 22 or other OS compatibility.
- Final `bun run pack:check` passed with both fixes: a local `@0disoft/laqu@2.0.0` tarball, offline
  install into an independent consumer, strict TypeScript consumer check, all four public imports,
  three examples, late failure recovery, error-inspection recovery, and status-stream reuse.
- No version bump, public export or event-schema change, dependency, CI, or hygiene changes.
  No push, registry publication, or deployment. Live terminal and remote CI checks remain separate.

## 3.9.0 local development verification

- Windows, Node.js 26.13.1, Bun 1.4.5. bun run check passed (454 tests, zero skips),
  including stdin cancellation, lifecycle digests, indexed replay and native CLI round trips.
- bun run pack:check passed for the local 3.9.0 tarball with strict consumers and 11 examples.
  This is local verification only. Hosted CI, other OS and Node versions, and publication were excluded.
- Exploratory local measurements using a custom synchronous sink and flush every 512 logs.
  After optimizing log serialization, three runs of 30,000 logs took 147/149/136 ms for v2
  lifecycle output versus 60/44/45 ms for legacy output. The 15% overhead target was missed.
  On a one-million-event log recording, projecting the last 100,000 records took 20,614 ms
  sequentially and 1,956 ms indexed, excluding the 15,723 ms index build and terminal rendering.
  Seek measurements used the build before the final writer optimization. No general throughput
  guarantee is inferred from this single workload. The optional bench:quick suite was not run.

## 3.19.0 local verification

- Windows x64, Node 26.13.1 and Bun 1.4.5. bun run check passed including 465 tests,
  no skipped tests. bun run pack:check passed for 3.19.0 with strict types, installed ESM
  consumers, native trace import and 11 examples. bun run bench:quick passed.
- Native CLI integration covered paged replay, scope reports, baseline quality, stdin
  inspection, critical path comparisons, OTLP export and failed output cleanup.
  An isolated OpenTelemetry Python protobuf 1.46.1 smoke check decoded six spans and
  one dependency link after translating OTLP hex identifiers to protobuf JSON base64.
  No live collector, hosted CI, alternative Node releases or operating systems were used.
- node --expose-gc benchmarks/recordings.mjs, 3 samples per mode after warmup.
  Median milliseconds for v1 / v2 were 80 / 113 (30,000 logs), 55 / 837 (30,000 advances),
  115 / 146 (2,000 child tasks), 1,739 / 1,516 (slow sink). The 2x log budget passed;
  85 ms was missed. Output volumes differ substantially. A progress sample emitted
  19,206 bytes in snapshot mode and about 12.2 MB with all lifecycle deltas.
- A two-producer file replay experiment sampled process.memoryUsage every 512 emitted
  records during streaming merge. At 20,002 and 200,002 outputs the observed peak heap
  was 16.6 and 46.0 MB respectively, and peak RSS was 85.7 and 144.2 MB. This measures
  the output iteration on this machine, not a hard memory bound or a production workload.
  CLI merge and export require support for hard links in the output directory.
- No publication, dependency, repository hygiene, CI workflow or runner changes.

## 3.20–3.29 local verification

Windows, Node 26.13.1, Bun 1.4.5, package 3.29.0.

- `bun run check` passed type checking, lint, formatting, all 476 tests (zero skips) and declaration build. This includes indexed ranges on both sides of a directory page boundary, CLI exit codes and bounded output failures.
- `bun run pack:check` installed the 230-entry tarball into an offline consumer, checked strict types including suite and batch imports, exercised packaged CLI commands and ran 11 examples.
- `node test/fixtures/collector.mjs` delivered six spans through a local Docker OpenTelemetry Collector 0.130.0 and verified debug exporter output. Removed the temporary container and downloaded image.
- A synthetic file with 999,998 logs plus run boundaries was read through inspectRecording(createReadStream(file)). Integrity verified for 1,000,000 events in 4,750 ms versus 11,898 ms in 3.19.0. Single local runs exclude fixture creation.
- With a synchronous counting sink, 30,000 unit advances, flush every 512 advances, a 1,000-advance warmup per mode and GC before runs, three-run median times were 403 ms full, 64 ms balanced and 44 ms lifecycle. Approximate output sizes were 12.2 MB, 41.6 KB and 1.5 KB. Reduced detail intentionally omits intermediate progress. These observations are workload-specific.
- Other operating systems and Node versions remain for CI. No publication, dependency, runner, CI workflow or repository hygiene changes.

## 3.30–3.38 local verification

Windows, Node 26.13.1, Bun 1.4.5, package 3.38.0.

- bun run check passed typecheck, lint, formatting, 530 tests (zero skips) and the declaration build.
- bun run pack:check installed the 257-entry package in a consumer, verified ESM exports, strict TypeScript, packaged CLI and 11 examples.
- A synthetic streaming run with 1,000,000 events included 1,000 declarations of 100 unexecuted steps each, 99,000 dependency edges, log events and run boundaries. The digest verified. The declared-step limit of 100,000 accepted the input and 99,999 rejected it. The optional profile limit of 99,999 marked profiles partial. This is not a measurement of 100,000 concurrently active tasks.
- Local comparison of aa48723 and the 3.38 development build with output statistics disabled used a synchronous NDJSON sink, 10,000 advances per run, flush every 512, alternating order, two warmups and GC before each run. Seven samples in ms for aa48723 were 139, 229, 174, 163, 184, 194, 184 (median 184). Current samples were 160, 169, 157, 139, 180, 168, 183 (median 168). This is a workload-specific smoke measurement, not a general throughput guarantee.
- Other platforms, Node versions and hosted CI were not tested locally. No dependencies, CI runners or repository hygiene settings changed.
