# Product Specification

- Status: Active
- Owner: Maintainers

## Purpose

This specification defines the behavior that the public API, implementation, tests, examples, and
package documentation must preserve.

## Source of Truth

- Usage and public behavior: README.md
- API and package exports: package.json and docs/library/public-api.md
- Runtime implementation: src/runtime.ts
- State model: src/task-store.ts
- Rendering and output: src/renderer.ts and src/output-coordinator.ts
- Event schema: src/events.ts
- Regression evidence: test/

## Required Decisions

### Runtime and Tasks

- `createLaqu()` and `createProgressRuntime()` create equivalent progress runtimes.
- Scoped tasks succeed when their callback resolves, fail and rethrow when it rejects, and preserve
  an aborted task as cancelled.
- Manual task handles support absolute, delta, ratio, percent, indeterminate, message, detail,
  success, failure, cancellation, skip, and child-task operations.
- Task progress rejects invalid numeric inputs and aggregates children by non-negative weight.
- Once close begins, the runtime enters `draining`: it rejects new root tasks, caller logs, and
  manual task mutations while allowing already-running scoped task trees to finish.
- Finalization cancels unfinished task handles so the final summary cannot retain running work.

### Composition and Process Adapters

- `iterate()` lazily counts synchronous/asynchronous items, succeeds on exhaustion, cancels on
  consumer exit, and preserves source rejection values. Arrays infer a total.
- `meter()` forwards byte/object streams with normal backpressure. Success covers input passage
  through the meter; callers must await the complete pipeline to establish downstream completion.
- `workflow()` runs sequential or bounded parallel steps, returns results in definition order and
  shares explicitly supplied context. Skip conditions run once; retries are explicit and do not
  roll back context or external effects. Default failure stops dispatch and drains active work.
- Workflow abort is cooperative and preserves its reason. Runtime close drains accepted queued
  steps. Collect mode returns failures without setting the application exit code.
- `trackProcess()` observes an already-spawned child with piped streams. Stdout routing is explicit;
  capture is bounded, log forwarding is coordinated, and zero exit requires drained output.
  Cancellation terminates the direct child, not its process tree. Spawning remains caller-owned.

### Output and Rendering

- Status, log, human, JSON, and NDJSON output uses stderr by default; stdout remains caller-owned.
- Renderer selection treats format, stream capability, and progress policy as independent inputs.
- Automatic live rendering requires a human format on a non-CI TTY. Other automatic cases use
  append-only output.
- One runtime owns a status stream until it closes. Concurrent construction with the same stream
  fails with `LAQU_OUTPUT_STREAM_IN_USE` so live and append-only output cannot collide.
- Logs pass through the output coordinator so they cannot corrupt the live region.
- Plain and JSON frames remain ordered under backpressure; live frames use latest-screen-wins while
  preserving scrollback.
- Pending output is bounded to 4096 frames by count, not total bytes. Timeout, write failure,
  unsupported drain semantics, stream termination, and overflow remain sticky and observable from
  `flush()` and `close()` as
  `LaquOutputError`.
- Cleanup restores cursor state and releases stream ownership even after an output failure.

### Events, Retention, and Presentation

- JSON events use the versioned `laqu.event` schema. JSON format closes as one array; NDJSON emits
  newline-delimited objects.
- Task events expose aggregate `progress` and direct `ownProgress` without treating counters as
  percentages.
- Optional event fields are omitted when absent. Summary counts survive terminal-task pruning.
- Log and terminal-task retention default to 1,000 records each and accept bounded non-negative
  overrides.
- Ordinary text is sanitized. Raw ANSI requires `dangerouslyRawAnsi()`.
- Width helpers preserve grapheme and ANSI boundaries and account for CJK, emoji, combining marks,
  tabs, and configurable ambiguous width.
- Optional timing supplies finite numeric elapsed/rate/ETA fields from a monotonic clock, with a
  recent five-second rate window. Timing is disabled by default and terminal durations freeze.
- Byte/custom units and count/rate formatters affect human presentation while events retain raw
  numeric values. Display formatter failures fall back without changing task results.
- Explicit GitHub Actions mode groups output and escapes source annotations and summary Markdown.
  Machine/silent modes take precedence; ordinary task/log text cannot issue workflow commands.
- `laqu view` consumes a single v1 NDJSON run from file/stdin, bounds input/state, validates
  hierarchy and reuses recorded timing. Viewer exit status describes viewing, not recorded failure.

### Consumer Testing

- `/testing` supplies real-runtime captures, fake TTY resize/backpressure/error streams and manual
  measurement clocks without replacing process globals, checking updates or writing CI summaries.
- Task assertions inspect latest state and reject ambiguous titles; summary assertions inspect
  selected final counts. Clock advance measures time without executing timers.
- Test stream capture is bounded and overflow is observable. Raw live writes are not a terminal
  screen emulation; application output must use the supplied runtime/streams to be captured.

### Lifecycle and Compatibility

- Process signal and exception handlers are disabled by default and available only through
  `manageProcessLifecycle: true`.
- Fatal process events bypass scoped-task draining, attempt terminal cleanup for at most 250
  milliseconds, and then re-deliver the original termination cause.
- The runtime target, module format, dependency policy, and subpath exports follow
  docs/library/compatibility.md and docs/library/public-api.md.
- Validation before merge follows VALIDATION.md.

## Acceptance Evidence

- Unit and integration coverage in test/ exercises task state, renderer selection, output routing,
  backpressure, lifecycle cleanup, event serialization, retention, themes, and width handling.
- Consumer fixtures in test/fixtures/ exercise ESM runtime imports and TypeScript declarations.
- Package and release workflows must run the checks declared in VALIDATION.md.

## Review Blockers

- The change invents a product domain without a source.
- The change weakens validation or skips required evidence.
- The change relies on generated, cache, or build output as source truth.
- Public behavior changes without synchronized tests, README, and compatibility assessment.
