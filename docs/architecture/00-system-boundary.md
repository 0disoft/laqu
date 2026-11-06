# System Boundary

- Status: Active

## Boundary

The repository owns the `@0disoft/laqu` library, its public declarations and package exports,
in-memory task state, renderer selection, terminal output coordination, event serialization,
display-width logic, tests, examples, and release workflow.

The caller owns stdout data, business operations, process shutdown policy, child-process execution,
and any status stream supplied to the runtime. The package consumes Node.js process and stream
primitives but does not own a service, database, network protocol, or durable state.

## Runtime Flow

1. `createLaqu()` validates options, detects the status-stream capability, compiles the theme, and
   chooses a renderer.
2. The runtime acquires exclusive status-stream ownership or rejects concurrent use.
3. Task handles mutate `TaskStore`; snapshots derive hierarchy, aggregate progress, logs, and
   summary counts.
4. A throttled flush sends a snapshot to the renderer and then to `OutputCoordinator`.
5. The coordinator serializes writes, queues plain and JSON frames, coalesces live screen frames,
   enforces a bounded pending-frame budget, and maintains the live terminal lease.
6. `close()` moves through `open → draining → finalizing → closed`. Draining rejects new caller
   work while existing scoped tasks finish; finalizing cancels remaining handles, renders the final
   snapshot, restores terminal state, removes lifecycle listeners, and releases stream ownership.

Fatal signal and exception handling skips draining. It attempts finalization for a bounded 250
milliseconds and then re-delivers the original process termination cause even when application work
never settles.

Output failure does not change application task results, but it remains sticky and rejects explicit
`flush()` and `close()` calls so the caller cannot mistake partial output for successful delivery.
Scoped callback failure marks the task failed and rethrows the original value. Abort signals cancel
their task and are detached during cleanup.

## Quality Attributes

- Maintainability: changes must preserve source-of-truth documents.
- Safety: ordinary text cannot inject terminal control sequences; raw ANSI is explicitly dangerous.
- Boundedness: retention counts, row limits, flush rate, and backpressure waits are bounded;
  individual record and frame byte sizes are not capped.
- Compatibility: Node.js, ESM, public imports, and event versions follow the library contracts.
- Recovery: cursor state, listeners, and live leases are released on normal close and best-effort
  process lifecycle cleanup.
- Testability: state, rendering, width logic, and fake streams remain independently testable.

## Module Ownership

- `src/runtime.ts`: orchestration, public task handles, capability detection, lifecycle cleanup.
- `src/task-store.ts`: task state, validation, retention, snapshots, aggregate progress.
- `src/renderer.ts`: renderer policy and pure frame construction.
- `src/output-coordinator.ts`: stream writes, backpressure, terminal lease and cleanup.
- `src/events.ts`: public event schema mapping.
- `src/theme.ts` and `src/width.ts`: safe presentation primitives.
- `src/wrappers.ts`: lazy iterable counting and backpressure-preserving stream transforms.
- `src/workflow.ts`: bounded step dispatch, skip/retry policy and ordered results; the runtime
  provides scoped child tasks and owns draining.
- `src/process.ts`: piped child observation, bounded capture/log forwarding and direct-child abort.
- `src/timing.ts` and `src/format.ts`: monotonic metrics and human-only unit/formatter presentation.
- `src/github-actions.ts`: explicitly enabled workflow commands and bounded summary generation.
- `src/view-*.ts` and `src/cli.ts`: recording validation/state and the standalone viewer lifecycle.
- `src/testing-*.ts`: the optional testing entrypoint, captured streams, isolated clock injection
  and event assertions. Production root imports do not load test assertion code.
