# laqu

## Laqu 3 recording contract

Machine output defaults to laqu.event v2. Use the root createLaqu and /events readEventRecords
for lifecycle NDJSON. JSON arrays use the same events. Supply recordingKey and unique step IDs
on recorded workflows, with distinct invocationKey values for repeats. See the [v3 migration guide](docs/library/v3.md).
For the v1 snapshot examples, policies, reports and decoders below, import from
`@0disoft/laqu/compat/v1` instead of the root or /events. The testing helpers retain snapshot mode.

[![npm version](https://img.shields.io/npm/v/@0disoft/laqu?logo=npm)](https://www.npmjs.com/package/@0disoft/laqu)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-5FA04E?logo=nodedotjs&logoColor=white)](package.json)
[![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Progress for humans. Events for machines. stdout stays clean.**

`laqu` gives Node.js and TypeScript CLIs live progress without corrupting piped JSON, CSV, file
lists, or other caller-owned output. Human status goes to stderr by default; CI-safe text and
versioned JSON/NDJSON events use the same task model when a terminal UI is not appropriate.

Use [workflows](#declarative-workflows) for task lists, [iterable and stream helpers](#iterables-and-streams)
for existing data pipelines, [GitHub Actions output](#github-actions-output) for CI diagnostics,
and [the NDJSON viewer](#view-ndjson-records) to inspect a recorded run.

![Laqu live progress with aligned task and progress columns](media/terminal-preview.svg)

The preview is generated from the live renderer at 100 terminal columns. Column positions adapt to
your terminal width; colors follow your terminal theme. Regenerate it with
`bun run build && node tools/generate-terminal-preview.mjs`.

```text
laqu 3.9.0  ───────────────────────────────────────────────────────────────────
TASK                    PROGRESS                 COUNT      %  STATE
────────────────────────────────────────────────────────────────────────────────
› install packages      [███████████████░░░░░]  76/100    76%  downloading
› build artifacts       [██████████░░░░░░░░░░]  49/100    49%  bundling
› publish preview       [░░░░░░░░░░░░░░░░░░░░]   0/100     0%  waiting
────────────────────────────────────────────────────────────────────────────────
3 running
```

Live terminals use shared task, progress, count, percentage, and state columns with 20-cell bars.
At fewer than 64 columns, tasks return to compact rows. Headers, dividers, and the lifecycle summary
appear when at least seven rows are available; smaller row budgets keep task rows and the hidden-task
count. Long fields are clipped by terminal cell width, including CJK and emoji. Defaults use `›` for
running tasks, `○` for pending tasks, and `█` / `░` for progress; theme overrides still apply.
The summary uses actual task states, including completed tasks removed by retention. A caller message
such as `waiting` does not change a running task's lifecycle state.

Failed tasks take priority over active and successful tasks when rows are limited. Live output also
records each failure's full title, message, and detail in scrollback, wrapped to terminal width.
Unchanged failure diagnostics are emitted once; a changed cause produces a new diagnostic, and
later screen redraws or task retention do not erase already-written scrollback.
Standalone indeterminate tasks use the theme's indeterminate symbol at every terminal width;
`mixed` describes an aggregate containing children with unknown progress.

The live header displays the package version, for example `laqu 3.9.0`. Builds embed the version from
`package.json`, so bundled CLIs do not need Laqu's package files at runtime to display it.
Interactive human output on the default stderr checks npm's public registry for a newer stable
version in the background. A successful check is cached for 24 hours in the user's cache directory
(`%LOCALAPPDATA%/laqu` on Windows, `$XDG_CACHE_HOME/laqu` or `~/.cache/laqu` elsewhere).
Checks use a 1.5-second network timeout, accept at most 8 KiB, and never wait during `flush()` or
`close()`. Offline failures are silent; closing the last subscribed runtime cancels pending work.
At most one notice is displayed per process, through live scrollback on the status stream:

```text
Update available: laqu 2.12.0 → 3.9.0. Run npm install @0disoft/laqu@latest
```

CI, dumb terminals,
non-TTY streams, plain, JSON/NDJSON, and silent output do not check. Set `checkForUpdates: false`
to disable checks. Custom status streams default to no checks; `checkForUpdates: true` enables
them only for a live human TTY outside CI. The request sends the package name and installed
version, with no task titles, messages, or logs.

stdout remains available for the result:

```json
{ "artifact": "dist/laqu.js", "status": "ready" }
```

## Install

```sh
npm install @0disoft/laqu
```

```sh
pnpm add @0disoft/laqu
```

```sh
bun add @0disoft/laqu
```

The published package targets Node.js 22+ and does not require Bun, Deno, Rust, native addons, WASM, or C++ bindings at runtime.

## Quick Start

```ts
import { createLaqu } from "@0disoft/laqu";

const progress = createLaqu();

const result = await progress.task("build", { total: 3 }, async (task) => {
  task.advance(1);
  task.setMessage("typecheck passed");
  task.advance(1);
  task.setMessage("bundle written");
  task.advance(1);
  return { artifact: "dist/laqu.js", status: "ready" };
});

await progress.close();
process.stdout.write(`${JSON.stringify(result)}\n`);
```

When this command runs interactively, progress animates on stderr. When stdout is redirected, the
redirected file contains only the JSON result. In CI or a pipe, human progress automatically falls
back to stable append-only lines.

## Pick The Output Your Consumer Needs

| Consumer                      | Configuration                     | Output behavior                |
| ----------------------------- | --------------------------------- | ------------------------------ |
| Person in a terminal          | default                           | live progress on stderr        |
| CI log or redirected terminal | default                           | append-only progress on stderr |
| Event collector               | `{ format: "ndjson" }`            | versioned events on stderr     |
| Data pipeline                 | default plus caller writes stdout | clean caller-owned stdout      |

The output format, terminal capability, output target, and progress policy remain independent. You
can change one without pretending that terminal detection, serialization, and destination are the
same decision.

## Runnable Examples

- [`examples/basic.mjs`](examples/basic.mjs): animated multi-task terminal demo
- [`examples/nested-tasks.mjs`](examples/nested-tasks.mjs): parent and child task hierarchy
- [`examples/clean-stdout.mjs`](examples/clean-stdout.mjs): progress on stderr with a JSON result on stdout
- [`examples/ndjson-events.mjs`](examples/ndjson-events.mjs): versioned NDJSON task and summary events
- [`examples/iterable-stream.mjs`](examples/iterable-stream.mjs): iterable counts and stream byte metering
- [`examples/timing.mjs`](examples/timing.mjs): opt-in ETA, rate and elapsed columns
- [`examples/bytes.mjs`](examples/bytes.mjs): byte units and custom display formatters
- [`examples/process.mjs`](examples/process.mjs): captured child data and coordinated process logs
- [`examples/github-actions.mjs`](examples/github-actions.mjs): grouped CI output, annotations and Job Summary
- [`examples/view.mjs`](examples/view.mjs): replay an actual event recording through the viewer
- [`examples/workflow.mjs`](examples/workflow.mjs): ordered steps with shared context and skip reasons
- [`examples/testing.mjs`](examples/testing.mjs): deterministic timing and event assertions without a terminal

Run an example after installing dependencies:

```sh
bun run example:clean-stdout > result.json
```

The progress remains visible in the terminal while `result.json` stays parseable JSON.

## Scoped Tasks

```ts
import { createLaqu } from "@0disoft/laqu";

const progress = createLaqu();

await progress.task("download", { total: 100 }, async (task) => {
  task.setMessage("starting");
  task.advance(25);
  task.setDetail("chunk 1/4");
  task.advance(75);
});

await progress.close();
```

Scoped tasks mark themselves as succeeded when the callback resolves. If the callback throws, the task is marked failed and the original error is rethrown. If the task receives an aborted `AbortSignal`, it is marked cancelled and cleanup still runs.

`task()` preserves the callback's result even when its automatic status flush or deferred close
fails with `LaquOutputError`. Delivery errors remain sticky: explicitly await `flush()` or `close()`
to observe them. An explicit delivery check inside the callback can still reject that callback.

Calling `task.succeed()` inside a scoped callback does not end the callback's lifetime. Its record
stays available until the callback settles, even with `retention.maxTerminalTasks: 0`, so a later
callback failure can correct the task status and summary without replacing the original error.
Once the callback settles, its record follows the normal retention policy again.

Error messages are read once. If an error object cannot be inspected safely, progress uses a
generic message while the scoped task still rethrows the original value.

## Declarative Workflows

```ts
const results = await progress.workflow(
  [
    {
      id: "compile",
      title: "Compile",
      options: { total: 2 },
      task: async ({ context, task, signal, attempt }) => {
        signal.throwIfAborted();
        task.advance(1);
        context.artifacts.push("dist/app.js");
        task.advance(1);
        return { artifact: context.artifacts[0], attempt };
      },
    },
    {
      title: "Check artifact",
      dependsOn: ["compile"],
      retry: 2,
      retryDelayMs: 250,
      task: ({ context }) => {
        const artifact = context.artifacts[0];
        if (artifact === undefined) throw new Error("missing artifact");
        return artifact;
      },
    },
    { title: "Cache", skip: "cache hit", task: () => {} },
  ],
  { title: "Build", context: { artifacts: [] as string[] }, concurrency: 2 },
);
```

The runner dispatches ready steps in definition order. Set `concurrency: N` to bound parallel
execution (default 1). Results always retain definition order. A step can declare a unique
non-blank `id` and a `dependsOn` list of prerequisite IDs, including IDs defined later in the array.
The runner rejects duplicate IDs, invalid references, and cycles before creating tasks or calling
application code. A step runs after all its prerequisites succeed. When a prerequisite fails or is
skipped, the runner skips the dependent step with the prerequisite's ID in the reason.

Each step has `options` for normal progress/unit/location metadata
and runs under a workflow parent task. The parent and steps participate in the existing renderers,
events, retention and runtime close/draining. Await the workflow and close the runtime in `finally`.

`skip` accepts a boolean, a reason string (including an empty string), or an async context predicate.
Only `false` runs the step. The runner evaluates predicates once, after prerequisites succeed. Predicate
failure fails the step without retry. Callbacks receive shared `context`, a progress-only `task`
handle, a `signal`, and one-based `attempt`. The runner owns step terminal states; child tasks
created with `task.child()` remain caller-owned. Use `dependsOn` when a step needs context written by
another step.

The default `exitOnError: true` stops dispatch on the first exhausted failure, waits for active
callbacks and their output cleanup, then rejects with the original failure value. Unstarted steps
are omitted from events. Active steps are allowed to finish. With `exitOnError: false`, independent
steps continue and blocked steps have `status: "skipped"` and `attempts: 0`. The parent is marked
failed if any step failed. Error objects stay in memory and are not serialized into events.

Per-step `retry: N` permits N additional callback attempts on the same step task. Retries are
immediate by default. Set `retryDelayMs` to a fixed interval from 0 to 2,147,483,647 milliseconds.
The step holds its concurrency slot during the delay. Direct progress resets to the step's initial
options before each retry. Shared context, external side effects and caller-owned children are not
rolled back, so enable retries for operations safe to repeat.

A workflow `signal` interrupts retry delays and stops dispatch. The workflow rejects with the
signal's reason after active steps settle. Callbacks receive the signal and must observe it to
interrupt their own in-flight operations.

With the default `exitOnError: true`, set `cancelRunningOnError: true` to also signal other active
steps after the first step fails and runs out of retries. This interrupts their pending retry
delays and waits for cooperative cleanup. The workflow preserves the first failure unless the
caller's workflow signal aborts.

Set a stable `recordingKey` in the workflow options and use stable step `id` values to compare
steps across NDJSON recordings.

Native recordings include step and wait metrics by default. For v1 snapshots, use `workflow(steps, { recordingKey: "build", recordStepMetrics: true })`
with `format: "ndjson"` or `progressPolicy: "jsonl"`. Each terminal step event includes
`workflowStepMetrics` with `attempts`, `executionMs`, and `retryWaitMs`. Execution time sums
callback attempts, and retry wait counts time spent in the retry delays. On cancellation both
measurements stop at the cancellation event.

## Manual Tasks

```ts
import { createProgressRuntime } from "@0disoft/laqu";

const progress = createProgressRuntime();
const build = progress.createTask("build", { total: 3 });

build.advance(1);
build.setMessage("typecheck");
build.advance(1);
build.setMessage("bundle");
build.advance(1);
build.succeed("done");

const optional = progress.createTask("optional cache warmup");
optional.skip("already warm");

await progress.close();
```

The API avoids ambiguous calls such as `update(42)`. Use `setCompleted(42)` for absolute progress and `advance(42)` for a delta.

Counters must remain finite: an overflowing `advance()` throws before changing task state.
Large finite child weights remain supported, including after completed children are pruned.
Manual tasks also honor `TaskOptions.signal`; aborting the signal marks the task cancelled with the message `aborted`. Use `task.skip(message)` for intentionally skipped work such as cache hits, disabled feature branches, or already up-to-date steps.

After `progress.close()` starts, the runtime stops accepting new root tasks, caller logs, and manual
task handle updates. Scoped task callbacks that were already running may finish their own task tree;
unfinished manual tasks are cancelled before the final summary. Create a new runtime for later
progress output.

Abort signals still cancel their tasks safely while close waits for scoped callbacks, including
manual root and child tasks. This internal cancellation does not permit new caller mutations.

## Units and Formatters

Use task units to make counts and speed readable without changing the measured numbers:

```ts
const download = progress.createTask("Download", {
  total: 80_000_000,
  unit: "bytes",
  byteBase: 1000, // default: kB / MB / GB; 1024 selects KiB / MiB / GiB
});
await pipeline(source, progress.meter(download), destination);
```

With `timing: true`, a live row can show `12.4 MB / 80 MB`, `3.1 MB/s`, and `ETA 22s`.
Other unit names, such as `unit: "items"`, display `2 / 10 items` and `5 items/s`. Units belong
to individual tasks and are not inherited by children. Aggregate parents do not combine child
counts or rates into their own unit. `formatBytes(value, base?)` is also exported from the root.

Override human COUNT and RATE text per task:

```ts
const task = progress.createTask("Index", {
  total: 100,
  unit: "files",
  formatters: {
    count: ({ current, total }) => `${current} of ${total} files`,
    rate: ({ ratePerSecond }) => `${ratePerSecond.toFixed(1)} files/s`,
  },
});
```

Callbacks receive raw numeric values, optional `unit`, and resolved `byteBase`. A counter's total
is absent. Rate formatters run only when a measured rate exists. Keep callbacks pure: layout may
call them more than once. Text is sanitized and clipped to terminal cell widths; thrown errors
or non-string returns fall back to the built-in formatter. COUNT/RATE columns expand within the
available width, while plain output retains full text.

JSON/NDJSON keeps original counts and timing numbers and adds optional `task.unit` and
`task.byteBase` metadata. Formatter callbacks never run for machine output and are not serialized.
These fields are also present in v1 snapshots. See [`examples/bytes.mjs`](examples/bytes.mjs).

## ETA, Speed, and Elapsed Time

Opt in to timing without changing your task updates:

```ts
const progress = createLaqu({ timing: true });
// Or select just the columns you need:
// const progress = createLaqu({ timing: ["eta", "elapsed"] });

for await (const item of progress.iterate(items, { title: "Process items" })) {
  await processItem(item);
}
await progress.close();
```

Wide live ledgers add `ETA`, `RATE`, and `ELAPSED` columns. Narrower ledgers prioritize ETA,
then rate, then elapsed; compact rows between 32 and 63 columns reserve space for ETA when
selected. Extremely narrow terminals retain the existing compact progress row. Live timing
refreshes once per second even while progress is idle. Plain output includes selected metrics
on ordinary task output without generating periodic CI log lines. Timing is off by default.

Speed is direct count units per second (`/s`), using a time-weighted moving average over the
recent five seconds, including idle time. A byte meter therefore measures bytes/s; an iterable
measures items/s. Counts at task creation are a baseline, not work performed during this run.
ETA needs a known total and positive speed. Samples shorter than 250 ms, resets, and total
changes suppress the estimate until new samples are available. Unavailable values display `--`;
after a five-second stall speed falls to zero and ETA is hidden. Completed tasks freeze elapsed
time and stop estimating ETA. Child aggregates and ratio-only tasks show elapsed time without
inventing a shared count unit or throughput.

With timing enabled, JSON/NDJSON task events also include optional `task.timing`:

```json
{ "elapsedMs": 2000, "ratePerSecond": 25, "etaMs": 2000 }
```

Unknown rate/ETA fields are omitted. These fields are also available in v1 snapshots; consumers
should continue to ignore unfamiliar fields. See [`examples/timing.mjs`](examples/timing.mjs).

## Iterables and Streams

Wrap a synchronous or asynchronous iterable without manually updating a task:

```ts
for await (const item of progress.iterate(items, { title: "Process items" })) {
  await processItem(item);
}
```

The task starts lazily on the first `next()`. Arrays supply their length automatically; other
iterables are counters unless you pass `total`. Each yielded item advances the count by one.
Values are awaited using normal `for await` semantics. Exhaustion succeeds; source errors fail
and rethrow the original error. `break`, `return`, and errors in the consumer's loop body close the
source iterator and cancel the task: an iterator cannot distinguish those consumer exit causes.
`signal` checks cancellation before the first pull and between items, rethrowing `signal.reason`;
it does not interrupt a pending source `next()`. Pass the same signal to an interruptible source.

For Node.js streams, insert a metering Transform into a pipeline:

```ts
import { pipeline } from "node:stream/promises";

const download = progress.createTask("Download", { total: contentLength });
await pipeline(source, progress.meter(download), destination);
```

`meter()` forwards content with normal stream backpressure and counts bytes by default. Use
`{ objectMode: true }` to count objects, or `size: (chunk) => number` for custom units. Sizes must
be finite and non-negative. `highWaterMark` controls buffering; `signal` aborts the meter.
The meter succeeds when its input ends, fails on stream errors, and cancels on abort or premature
destruction. Success measures passage through the meter, not completion of a downstream upload or
file commit. Use an enclosing `task()` when that final operation needs its own status.

Prefer `pipeline()` to bare `.pipe()` so source/destination errors destroy every stage. Await the
iteration or pipeline before closing the runtime. Neither helper closes the runtime for you.
See [`examples/iterable-stream.mjs`](examples/iterable-stream.mjs) for a runnable example.

## Logs

```ts
const progress = createLaqu();

progress.log("cache hit");
await progress.close();
```

Logs are separate scrollback records. They are not rendered as task rows and they pass through the same output coordinator as progress frames so live regions and log lines do not corrupt each other.

Live logs wrap to the current terminal width and preserve the full sanitized message, including
trailing error causes and long file paths. They are emitted once and do not consume the task row
budget; later redraws do not repeat previously emitted logs.

## Process Lifecycle

`laqu` does not install process-level signal or exception handlers by default. Applications that
already own shutdown should keep the default and call `progress.close()` from their own cleanup
path.

Short-lived CLI commands that want `laqu` to flush progress output during `SIGINT`, `SIGTERM`,
`uncaughtException`, or `unhandledRejection` can opt in:

```ts
const progress = createLaqu({
  manageProcessLifecycle: true,
});
```

Fatal process events do not wait for application work to finish. The runtime cancels unfinished
tasks, makes a best-effort terminal cleanup for up to 250 milliseconds, and then re-delivers the
original signal or exception.

## Testing CLIs

Use the optional testing entrypoint with Node's test runner, Vitest, or any runner that handles
standard assertion errors:

```ts
import { assertSummaryEvent, assertTaskEvent, createTestProgress } from "@0disoft/laqu/testing";

const harness = createTestProgress({ timing: true });
try {
  const task = harness.runtime.createTask("Download", { total: 10 });
  harness.clock.advance(1_000);
  task.advance(2);
  await harness.flush();
  assertTaskEvent(harness.events(), {
    title: "Download",
    status: "running",
    ownProgress: { current: 2 },
    timing: { elapsedMs: 1_000, ratePerSecond: 2, etaMs: 4_000 },
  });
  task.succeed();
  await harness.close();
  assertSummaryEvent(harness.events(), { total: 1, succeeded: 1, failed: 0 });
} finally {
  await harness.close();
}
```

The harness creates a real runtime with private captured streams and a manual measurement clock.
Default `mode: "ndjson"` enables `events()`; await harness `flush()` before task assertions and
`close()` before summary assertions. `assertTaskEvent()` checks the latest state for the selected
task, with partial progress/timing expectations. Duplicate titles require selection by `id`.
`assertSummaryEvent()` checks selected counts in the final summary; both return the matched event.

Use `mode: "plain"` for text assertions or `mode: "live"` for fake-TTY resize/backpressure checks.
The clock controls measurements without running timers, and direct `process.stdout` writes remain
outside the harness. See the [consumer testing guide](docs/library/testing.md) for stream injection,
capture limits, duplicate task titles and cleanup. These utilities add no runtime dependencies.

## Public Imports

The root import exposes the stable runtime API and common helpers:

```ts
import { createLaqu, displayWidth } from "@0disoft/laqu";
```

Focused subpath exports are available for narrower consumers:

```ts
import { LAQU_EVENT_SCHEMA_VERSION } from "@0disoft/laqu/events";
import { compileTheme } from "@0disoft/laqu/theme";
import { displayWidth } from "@0disoft/laqu/width";
import { createTestProgress } from "@0disoft/laqu/testing";
```

### Record and inspect a v3 workflow

```js
import { createLaqu } from "@0disoft/laqu";
const runtime = createLaqu({ format: "ndjson" });
try {
  await runtime.workflow([{ id: "compile", title: "Compile", task: async () => {} }], {
    recordingKey: "ci",
    invocationKey: "linux",
  });
} finally {
  await runtime.close();
}
```

```sh
node build.mjs 2>run.ndjson
laqu inspect run.ndjson --integrity
laqu analyze run.ndjson --critical-path
laqu compare previous.ndjson run.ndjson --policy policy.json --incremental-decisions
```

Use `@0disoft/laqu/events` to read the same lifecycle stream. The decoder verifies order,
task transitions and closing digests. Check the inspection report's `integrity` before using
a recording as a baseline. The v2 event schema ends with `run.finished` even for an empty run.

## Output Contract

By default:

- stdout is reserved for user data such as JSON, NDJSON, CSV, file lists, or binary output.
- stderr is used for progress, status, logs, and machine-readable progress events.
- human live rendering is enabled only when the status stream is a TTY and the environment is not CI.
- one runtime owns a status stream at a time. Creating another runtime with the same stream before the first closes throws `LAQU_OUTPUT_STREAM_IN_USE`; share a runtime's task tree or supply separate streams.
- CI, pipe, dumb terminal, and non-TTY output fall back to plain append rendering unless a different policy is requested.
- plain append rendering preserves task creation and terminal transitions and full sanitized text for retained logs; frequent progress changes may be combined. `maxRows` and terminal-width truncation apply only to live rendering. Live rendering prioritizes failed tasks followed by active tasks, never exceeds the configured or available terminal rows, and redraws from current terminal dimensions when the status stream emits `resize`.
- JSON/NDJSON progress events do not go to stdout unless the caller explicitly passes a separate status stream that points there.

```ts
const progress = createLaqu({
  format: "ndjson",
  progressPolicy: "jsonl",
  retention: { maxLogs: 1000, maxTerminalTasks: 1000 },
  stderr: process.stderr,
});
```

Machine-readable progress events use a versioned schema. `format: "json"` writes one parseable JSON array when the runtime closes; `format: "ndjson"` and `progressPolicy: "jsonl"` write newline-delimited event objects as work progresses.
Plain and machine-readable output preserve task creation, terminal transitions, and retained logs in
mutation order. Pending task and log records are bounded to 4096; exceeding the limit reports
`LAQU_OUTPUT_BUFFER_OVERFLOW` instead of silently dropping task transitions. `retention.maxLogs`
may omit older logs in plain and v1 output. Native lifecycle streams retain all log transitions until delivery or an explicit overflow error.

Synchronous bursts are drained in batches when the status stream can complete writes immediately.
For large loops using asynchronous or backpressured streams, yield regularly so delivery can finish:

```ts
for (let index = 0; index < items.length; index++) {
  progress.createTask(`item ${index}`).succeed();
  if ((index + 1) % 500 === 0) await progress.flush();
}
await progress.close();
```

Plain and machine-readable frames are queued in order while the status stream is backpressured.
The queue is bounded to 4096 pending frames. A write exception, stream termination, drain timeout,
unsupported backpressure contract, or buffer overflow becomes a sticky `LaquOutputError` returned
by `flush()` and `close()`; output is never reported as successfully flushed after such a failure.
Live rendering keeps only the latest screen frame while preserving queued scrollback.

Set `maxPendingOutputBytes: 256 * 1024` on `createLaqu()` to bound pending status payload by UTF-8
bytes. The limit is shared by pending task/log text and formatted output waiting for the stream.
Formatted size includes line breaks, JSON escaping, and terminal control sequences. A held
`Writable` callback or a custom stream's pending `drain` keeps its bytes charged. A single large
record or rendered batch can also hit the limit and raise `LAQU_OUTPUT_BUFFER_OVERFLOW` through
`flush()` and `close()`. Choose a limit that fits the largest expected batch. The existing count
limits still apply. Retained task/log state, temporary renderer allocations, and caller-managed
stream buffers are outside the pending payload limit.

Consumed plain and JSON frames are released immediately. Empty queue slots are periodically
compacted even if continuous backpressure keeps the queue from becoming empty, so already-written
frames do not accumulate across a long-running command.

For Node.js `Writable` status streams, `flush()` and `close()` also wait for completion of the writes
submitted by laqu. A write that does not complete within the output timeout reports
`LAQU_OUTPUT_WRITE_TIMEOUT`. If that write or best-effort cursor cleanup fails after close, its
matching Writable error is handled without replacing the original output failure or leaving a
persistent error listener. Existing caller error listeners and unrelated errors keep their behavior.
Custom `StreamTarget` implementations without Node's write callback
retain the `write()` and `drain` contract; laqu does not close caller-owned streams.

```ts
import { LaquOutputError } from "@0disoft/laqu";

try {
  await progress.close();
} catch (error) {
  if (error instanceof LaquOutputError) {
    console.error(error.code);
  }
  throw error;
}
```

The runtime retains the newest 1000 log records and 1000 terminal task records by default, bounding
record counts for long-running commands. These limits do not cap the bytes in one log or output
frame. Set `retention.maxLogs` or `retention.maxTerminalTasks` to smaller non-negative integers when
only the latest output window should be rendered or emitted. Terminal task pruning affects retained
task rows and task events only after the terminal task has been snapshotted for rendering; summary
events keep lifecycle counts for all tasks created by the runtime.
Task event fields such as `parentId`, `message`, and `detail` are omitted when they are absent.
`task.progress` is the displayed aggregate across children. `task.ownProgress` preserves this task's
direct input: a `determinate` value includes `current` and `total`, while a `counter` includes
`current` without inventing a percentage. Consumers should ignore fields they do not use.
Human output shows `current/total` beside the bar for a standalone determinate task, or its current
count without a percentage when no total is known. Parent task rows keep the child aggregate.
Silent and never-output policies prune completed task records without waiting for an output snapshot.
Their `flush()` calls apply retention and check sticky stream errors without constructing the
task tree snapshot or a rendering frame. Scoped callbacks still preserve their results and errors.

Legacy snapshot example from `@0disoft/laqu/compat/v1`

```json
{
  "schema": "laqu.event",
  "version": 1,
  "type": "task",
  "task": {
    "id": "task-1",
    "title": "download",
    "status": "running",
    "depth": 0,
    "progress": {
      "kind": "ratio",
      "ratio": 0.5,
      "overrun": false
    },
    "ownProgress": {
      "kind": "determinate",
      "current": 50,
      "total": 100,
      "ratio": 0.5,
      "overrun": false
    }
  }
}
```

The root and /events export LAQU_EVENT_SCHEMA_VERSION = 2. The compatibility entrypoint exports 1.

The selection axes are independent:

- `format`: `human`, `json`, or `ndjson`
- `streamCapability`: `tty`, `ci`, `pipe`, or `dumb`
- output target: stderr by default or an explicit `statusStream`
- `progressPolicy`: `auto`, `always`, `never`, `plain`, `jsonl`, or `silent`

## Themes

Themes are token-first:

```ts
const progress = createLaqu({
  theme: {
    successSymbol: "ok",
    runningSymbol: ">",
    progressComplete: "=",
    overflowMarker: "...",
  },
});
```

Theme tokens are semantic: success symbols, running symbols, progress glyphs, indentation, gaps, and overflow markers. Slot-level formatting should return safe renderable segments rather than raw strings with cursor movement.

`dangerouslyRawAnsi()` exists as an escape hatch for callers that need raw ANSI. It can break width measurement, fallback rendering, and reset guarantees if used incorrectly, so keep it isolated.

## Width And ANSI

`laqu` includes a pure TypeScript width engine:

```ts
import { displayWidth, truncateToColumns, wrapToColumns } from "@0disoft/laqu";

displayWidth("\u001b[31m한글\u001b[0m"); // 4
truncateToColumns("👩‍💻 building", 8, { overflowMarker: "..." });
wrapToColumns("abcd한글", 4);
```

ANSI/control sequences are tokenized as zero-width. Text is segmented by grapheme; static East Asian Width ranges handle wide/fullwidth and ambiguous characters, while Node's Unicode properties distinguish marks, default emoji presentation, VS15/VS16, keycaps, flags, and ZWJ clusters. Ambiguous width defaults to one column unless overridden.

`wrapToColumns()` recalculates a tab's stop from column zero when that tab moves to a new line.
If the expanded tab is wider than a line, its spaces are split across lines within the column
budget. ANSI sequences, grapheme boundaries, and explicit newlines remain intact.
Wrapping consumes graphemes incrementally, without an intermediate array containing every
grapheme. The returned lines and input text still require memory proportional to their size.

## View NDJSON Records

The installed package provides a `laqu` executable:

```sh
laqu view events.ndjson
laqu view - --plain
laqu view events.ndjson --require-summary
laqu view events.ndjson --max-rows 8 --max-tasks 2000
laqu view events.ndjson --max-line-bytes 2097152 --max-retained-bytes 33554432
```

`view` accepts one UTF-8 NDJSON file or reads stdin when the file is omitted or `-`. A TTY stdin
requires a file, so accidental interactive invocation does not wait silently. Use `--` before a
filename beginning with a dash. In this repository, run `bun run build` and then
`node dist/cli.js view events.ndjson`. `laqu --help` prints usage to stdout; the viewer itself writes
only to stderr. See [`examples/view.mjs`](examples/view.mjs) for a complete capture-and-view example.

Task hierarchy, logs, byte units, failure details and final counts use the existing renderers.
Live terminals redraw as records arrive and on resize; `--plain`, CI and dumb terminals use
append-only text. ETA, throughput, elapsed and aggregate progress come directly from the recording;
the viewer does not recalculate them using playback speed. It reads available records immediately,
without timestamp delays or file-follow polling. SIGINT/SIGTERM close input and restore the cursor.

The viewer reads both v2 lifecycle streams and v1 snapshots. Legacy inputs contain one schema-v1 run with task/log/summary events. Extra fields are ignored;
older v1 task records without `ownProgress` use the recorded aggregate as a fallback. Invalid JSON,
versions, numeric fields, cyclic/inconsistent trees and records after a final summary fail with
line numbers. Input record contents are not echoed in parse errors. Terminal controls and workflow
command markers in records are sanitized/neutralized when displayed.

The default limits are 1,000 retained tasks, 200 retained logs, 16 MiB of retained task/log source
payload and 1 MiB per line. Set `--max-tasks` for the task count, `--max-retained-bytes` for the
retained payload or `--max-line-bytes` for the UTF-8 line size. Older terminal task rows/logs may
be removed; a final source summary still supplies lifetime counts. If active tasks exceed the
retention limits the viewer exits `2`. Hierarchy depth is limited to 256 and task text fields to
65,536 UTF-16 code units. Without a final summary the output labels retained counts as incomplete.
Use `--require-summary` when a script expects a final summary. The viewer still displays a
valid partial recording, then exits `2` if no summary arrived. Legacy empty and log-only runs may
legitimately omit a summary and remain valid without this option.
In v1 mode pass `{ format: "ndjson", emitEmptySummary: true }` to `createLaqu()` when zero-task runs also need a
final summary. This also works with `progressPolicy: "jsonl"`.

Exit `0` means valid input was viewed, including recordings with failed tasks. Argument, input and
output errors exit `2`; SIGINT/SIGTERM exit `130`/`143`. The CLI does not change recorded task states
or add a public replay API to the library root.

## Inspect NDJSON Records as JSON

Native inputs use v2 reports. The remaining snapshot and policy examples describe the v1 compatibility commands.

```sh
laqu inspect --json events.ndjson
laqu inspect --json - < events.ndjson
laqu inspect --require-summary events.ndjson
laqu inspect --json --max-line-bytes 2097152 --max-retained-bytes 33554432 events.ndjson
```

`inspect` reads one recording and writes one JSON report to stdout after validating the input.
The default limits are 1 MiB per line and 16 MiB of retained task source records. Set
`--max-line-bytes` and `--max-retained-bytes` independently in bytes. Older terminal records are
evicted when needed. If active records still exceed the retained limit, the command reports the
line and limit on stderr and exits `2`.
The report has `schema: "laqu.inspect"` and `version: 1`. `countsSource` is `final-summary` when
`hasFinalSummary` is true. Otherwise, `countsSource` is `retained-tasks` and `tasks` contains
provisional counts for the retained task records. `failedTasks` lists each retained task whose
latest status is failed, including its recorded diagnostic and source location when present.
`retainedTaskCount`, `retainedTasksTruncated`, and `failedTasksTruncated` describe report coverage.

The inspector retains up to 1,000 tasks by default (`--max-tasks` adjusts this) and 16 MiB of task
record payload. It discards log records after validation. An active-task retention overflow, malformed input,
or delivery error exits `2` with a diagnostic on stderr. By default, valid recordings exit `0`
even if they contain failed tasks or lack a final summary. `--require-summary` makes a missing
final summary an error. The command then exits `2`, writes a diagnostic to stderr, and leaves
stdout empty. A complete recording still exits `0` when it contains failed tasks. `inspect`
produces JSON with or without `--json`.

## Compare Two NDJSON Runs

```sh
laqu compare --json baseline.ndjson candidate.ndjson
laqu compare --json baseline.ndjson - < candidate.ndjson
laqu compare --json --by-step baseline.ndjson candidate.ndjson
laqu compare --step-metrics baseline.ndjson candidate.ndjson
laqu compare --fail-on-new-failure baseline.ndjson candidate.ndjson
laqu compare --retain-steps --fail-on-new-failure baseline.ndjson candidate.ndjson
```

`compare` writes one `laqu.compare` v1 JSON report to stdout after reading both recordings.
`baseline` and `candidate` contain one inspection report each, including the source of their
counts and any truncation of their failure lists. `delta` contains candidate counts minus baseline
counts when both runs have a final summary. If either run is partial, `delta` is `null`.

One input may be stdin. The same inspection limits apply to each input independently.
By default, exit `0` means both inputs were valid, including recordings with failures or missing summaries.
Invalid input exits `2` with diagnostics on stderr. Input diagnostics identify the baseline or
candidate.

With `--by-step`, the report also contains `steps.matched` and `steps.unresolved`. Set
`workflow(steps, { recordingKey: "build" })` and give steps IDs such as `id: "compile"` in both
runs. Matching uses these two values even if titles and generated task IDs differ. Both
recordings need final summaries and each matched key needs a unique terminal task on each
side. If retention evicts a keyed task, the report marks that side as truncated and withholds
matches involving it.

Use `--retain-steps` when completed task rows may be evicted before comparison. It tracks task IDs
and keyed step statuses and measurements independently of the retained rows. It implies `--by-step`.
Each input defaults to 10,000 observed task IDs and 4 MiB of UTF-8 task IDs and encoded workflow keys.
Set `--max-step-tasks` or `--max-step-bytes` to adjust these limits and enable this mode. Step evidence
does not extend the limits for task diagnostics or logs. Duplicate keys remain ambiguous, and an
exceeded evidence limit or a keyed ID reappearing after eviction makes that side truncated.

`--step-metrics` implies `--by-step` and adds `metrics` to each matched step. It shows each
side's recorded attempts and times, plus a `delta` computed as candidate minus baseline.
Missing measurements are `null`, and calculating the delta requires measurements on both sides.
The `--step-metrics` flag alone leaves the exit status rules in place.

`--fail-on-new-failure` implies `--by-step` and uses matched workflow steps for the exit status.

- `0` when no matched step newly failed. An existing failure that stays failed passes.
- `1` when a matched step changed from succeeded, skipped, or cancelled to failed.
- `2` when the inputs are invalid or a verdict is unavailable. A verdict requires both final
  summaries, at least one match, no unresolved keyed steps, and no keyed task eviction.

Unkeyed tasks do not affect the verdict. Valid recordings still produce a JSON report even when
the verdict is unavailable. In that case stderr explains why.

### Gate CI on step regressions

Save a JSON policy using the workflow keys and step IDs recorded in both runs.

```json
{
  "version": 1,
  "rules": [
    { "workflowKey": "build", "failOnNewFailure": true },
    {
      "workflowKey": "build",
      "stepId": "compile",
      "failOnNewFailure": true,
      "maxAdditionalAttempts": 1,
      "executionTime": { "maxIncreaseMs": 100, "maxIncreasePercent": 20 }
    }
  ]
}
```

```sh
laqu policy validate laqu-policy.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --decision-json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --explain-json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --explain-json --scoped-evidence
```

A step-specific rule replaces its workflow rule for that step. The compile rule above flags an
increase in execution time only when it exceeds both 100 ms and 20%. A zero-millisecond baseline
uses the millisecond limit alone. Record both runs with `recordStepMetrics: true` for the timing and
attempt checks. Missing metrics, missing scopes, or incomplete evidence produce an indeterminate
decision. Use `--retain-steps` alongside `--policy` to keep step evidence after task-row eviction.

With large recordings and a policy that checks only a subset of steps, use `--scoped-evidence`
with `--decision-json` or `--explain-json`. It keeps step status and measurements only for the
policy's exact steps and whole-workflow rules. The step limits apply to those selected tasks
and their step keys. A separate per-input history covers all task IDs and defaults to 100,000 IDs
and 16 MiB of UTF-8 ID bytes. Adjust it with `--max-step-identities` and
`--max-step-identity-bytes`. If either budget is exhausted or a selected task ID cannot be
disambiguated after eviction, the decision remains indeterminate.

Policy mode exits `0` on pass, `1` on regression or `2` on an indeterminate decision or invalid input.
It normally writes the `laqu.compare` report. `--decision-json` writes a single `laqu.compare-decision`
v1 object with `status`, `issues` and `violations`. Choose `--explain-json` to see that same decision
alongside the check values, thresholds and evidence from each input. For JavaScript or TypeScript,
pass an existing `compareRecordings()` report and the policy object to `evaluateRecordingPolicy()`
or `explainRecordingPolicy()` from `@0disoft/laqu/compat/v1`.

`policy validate` reads the policy file alone. It exits `0` with a `laqu.policy-validation` v1
report containing the rule count and whether the policy needs recorded metrics. Invalid policies
exit `2` with a diagnostic on stderr.

### Reuse timing measurements from repeated runs

Record at least five runs with `recordStepMetrics: true` under the same environment and workload.
Choose a profile name that describes those conditions and pass the same name when comparing a
candidate captured under those conditions.

```sh
laqu baseline create --profile linux-x64/node22 --policy laqu-policy.json \
  run-1.ndjson run-2.ndjson run-3.ndjson run-4.ndjson run-5.ndjson > timing.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json \
  --timing-baseline timing.json --profile linux-x64/node22 --explain-json
```

The timing artifact stores the sample count, median execution time, and median absolute
deviation per workflow step. Each complete recording contributes at most one measurement per
unambiguous, successfully executed step. Copies of the same decoded event sequence count once.
`--policy` is optional when creating the artifact. It restricts collection to steps covered by
execution-time rules, including rule overrides.

Comparison still matches steps across both positional recordings. Execution-time rules use the
artifact's median, with the existing millisecond and percentage thresholds. New-failure and
additional-attempt checks use the positional baseline. The comparison is indeterminate when
a matched timing step has fewer than five samples, is absent from the artifact, or the profile
names differ. Use `--explain-json` to see which measurements and profiles informed the decision.

### Validate and compare repeated runs

Use the same recording key, step IDs and workload for all inputs. Set
`recordingEnvironment: { platform: "linux", nodeMajor: 22, workload: "build" }` in the
runtime options to include those conditions in NDJSON summaries. Set
`recordWaitMetrics: true` on the workflow to distinguish dependency waits, ready queue
time and retry delays. A step can also provide synchronous `shouldRetry` and
`retryDelayMs` callbacks that receive the failed attempt number, error and signal.

```sh
laqu baseline validate timing.json --profile linux-x64/node22 --policy laqu-policy.json --require-ready
laqu compare-timing --baseline timing.json --profile linux-x64/node22 --policy laqu-policy.json candidate-*.ndjson
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --diagnostics-json --summary-file report.md
```

The repeated comparison evaluates execution-time rules only. It deduplicates inputs and
requires at least five distinct measurements on both sides. A failed, absent or otherwise
excluded candidate observation blocks the affected check. Use ordinary `compare` for status,
attempt count and wait-time checks. `--diagnostics-json` reports evidence limits and the first
loss on each input. Choose a new file name for `--summary-file` or use `--github-summary` to
append Markdown to the current GitHub Actions step summary.

```ts
import {
  createRecordingTimingBaseline,
  validateRecordingTimingBaseline,
  explainRecordingPolicy,
  formatRecordingPolicyExplanation,
} from "@0disoft/laqu/compat/v1";

const timingBaseline = await createRecordingTimingBaseline(recordings, { profile, policy });
const validation = validateRecordingTimingBaseline(timingBaseline, { profile });
const explanation = explainRecordingPolicy(report, policy, { timingBaseline, profile });
const markdown = formatRecordingPolicyExplanation(explanation, "markdown");
```

## Decode Event Streams in JavaScript or TypeScript

```ts
import { createReadStream } from "node:fs";
import { readEventRecords } from "@0disoft/laqu/compat/v1";

for await (const { event, line, bytes } of readEventRecords(createReadStream("events.ndjson"))) {
  if (event.type === "summary") console.log({ line, bytes, tasks: event.tasks });
}
```

`readEventRecords()` decodes schema-v1 NDJSON from an async iterable of UTF-8 bytes or strings.
The default line limit is 1 MiB. Set `maxLineBytes` for a different input limit, or use
`maxFieldChars` and `maxTaskDepth` to apply additional field and depth limits. The decoder reports
invalid records by line number and can read a sequence of independently valid events. Use `view`
or `inspect` to validate hierarchy and final summary placement across one recording.

Use `inspectRecording()` when your code needs the same report as the CLI.

```ts
import { createReadStream } from "node:fs";
import { inspectRecording } from "@0disoft/laqu/compat/v1";

const report = await inspectRecording(createReadStream("events.ndjson"));
console.log(report.countsSource, report.tasks.failed);
```

Use `compareRecordings()` for the same comparison report in code.

```ts
import { createReadStream } from "node:fs";
import { compareRecordings, evaluateRecordingComparison } from "@0disoft/laqu/compat/v1";

async function* readRecording(path: string) {
  yield* createReadStream(path);
}

const report = await compareRecordings(
  readRecording("baseline.ndjson"),
  readRecording("candidate.ndjson"),
  { stepMetrics: true },
);
const decision = evaluateRecordingComparison(report);
console.log(decision, report.delta, report.steps?.matched);
```

`evaluateRecordingComparison()` implements the same new-failure check as
`compare --fail-on-new-failure`. Use `byStep: true` or `stepMetrics: true` to include the matching
data. The result has status `pass`, `regression`, or `indeterminate`. An indeterminate result
includes a `reason` code. The evaluator accepts an existing report and leaves its contents intact.
Set `retainSteps: true` or `retainSteps: { maxTasks, maxBytes }` in `compareRecordings()` to use
the same independent step evidence as `compare --retain-steps`.

## GitHub Actions Output

Opt in to GitHub Actions commands while keeping caller stdout clean:

```ts
const progress = createLaqu({ githubActions: true });
const task = progress.createTask("Compile", {
  location: { file: "src/app.ts", line: 12, column: 3 },
});
task.fail(new Error("Missing configuration"));
await progress.close();
```

Human status output becomes append-only on the status stream. One runtime-wide log group encloses
concurrent tasks; each changed failure produces an error annotation with optional source location.
Locations also work on scoped tasks and `trackProcess()` and are preserved in task events.
Annotations do not post PR comments or change your process exit code: applications still own failure exit status.

On close, a Markdown table of task results and elapsed times is appended to `GITHUB_STEP_SUMMARY`
when that environment variable is present. Lifetime counts remain accurate after task retention;
the table retains at most 200 recently observed tasks, with bounded text per cell. Missing summary
paths are skipped; a write failure rejects close with `LAQU_OUTPUT_SUMMARY_FAILED`.

```ts
const progress = createLaqu({
  githubActions: { group: "Build and test", summary: true },
  // group: false disables grouping; summary: false disables the file write.
  // summary: "/path/to/summary.md" overrides the environment path.
});
```

GitHub mode is off by default and is not automatically enabled by `CI`. JSON/NDJSON and silent/never
policies take precedence and do not emit commands or write summaries. Command values/properties
are escaped, and ordinary task/log text neutralizes both current and legacy runner command markers
with zero-width separators. The runner handles status commands from stderr as well as stdout;
see the [runner implementation](https://github.com/actions/runner/blob/main/src/Runner.Worker/Handlers/ScriptHandler.cs)
and [workflow command reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands).
See [`examples/github-actions.mjs`](examples/github-actions.mjs).

## Child Process Output

Attach a freshly spawned process to the task UI while keeping its result out of status logs:

```ts
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["build.mjs"], {
  stdio: ["ignore", "pipe", "pipe"],
});
const result = await progress.trackProcess(child, {
  title: "Build",
  stdout: "capture",
  // stderr defaults to "log"
});
await progress.close();
process.stdout.write(result.stdout!);
```

`stdout` is required: select `"capture"`, `"log"`, or `"ignore"`. `stderr` accepts the same modes
and defaults to `"log"`. Capture returns optional `Buffer` fields in `{ exitCode, signal, stdout?,
stderr? }`, preserving binary bytes. Log mode decodes UTF-8 lines and uses the runtime's coordinated
status stream; ignore mode drains without retaining output. The helper never writes parent stdout.
Both child output streams must be piped. Attach immediately after spawning, before consuming its
output; late attachment after stdio closes and duplicate trackers reject. Compatible Node
`ChildProcess` objects can come from an existing process library; spawning and stdin remain caller-owned.

Exit code zero succeeds only after child close and output consumption. Nonzero exit and external
signal termination reject with exported `LaquProcessError` (`LAQU_PROCESS_EXIT` or
`LAQU_PROCESS_SIGNAL`) and a `result` containing captured output. Native spawn/I/O errors retain
their original identity. `runtime.close()` waits for tracked work and its trailing logs.

`maxBuffer` limits combined captured bytes (default 1 MiB); exceeding it rejects with
`LAQU_PROCESS_OUTPUT_LIMIT` and the partial captured result at the limit. Log lines are split into
fragments of at most `maxLineLength` UTF-16 code units (default 16 KiB, minimum 2), keeping surrogate
pairs together. Log forwarding yields to status delivery in batches; ordinary retention/output
failure policies still apply.

Pass `signal` to cancel: the task becomes cancelled, the promise rejects with `signal.reason`,
and the helper sends SIGTERM to the direct child, followed by SIGKILL after `killTimeoutMs`
(default 1000 ms) if it has not closed. Output/stream failure also stops the direct child.
Process trees, interactive terminal ownership, and application-wide shutdown remain caller-owned.
On failure the helper closes its read ends, including pipes held open by descendants after the
direct child has exited.
Use a caller-controlled abort signal or `AbortSignal.timeout()` for commands with a time budget.
Validation errors leave the supplied child under caller control.

For interactive commands, close the runtime before handing over the terminal or use plain/log
output. The tracked process path uses piped output rather than shared `stdio: "inherit"`.
See [`examples/process.mjs`](examples/process.mjs) for a runnable local example.

## Documentation And Support

- [Public API](docs/library/public-api.md)
- [Compatibility policy](docs/library/compatibility.md)
- [SemVer policy](docs/library/semver.md)
- [Migration guide](docs/library/migration-guide.md)
- [Consumer testing guide](docs/library/testing.md)
- [Changelog](CHANGELOG.md)
- [Architecture and operating documentation](docs/README.md)
- [Contributing](CONTRIBUTING.md)
- [Security policy](SECURITY.md)
- [Issues](https://github.com/0disoft/laqu/issues)

## Development

```sh
bun install
bun run check
bun run pack:check
bun run example:basic
```

`bun run check` runs strict typecheck, OXC lint, OXC format check, Node.js built-in tests, and build output generation.
`bun run pack:check` builds a real package tarball, installs it into a new temporary project without registry access or lifecycle scripts, executes ESM imports, and compiles a strict TypeScript consumer with dependency declaration checks enabled.
CI runs both checks on Ubuntu, Windows, and macOS. The PTY smoke test uses Python 3 on Unix and
Windows PowerShell with ConPTY on Windows. It verifies rendering after resizing the terminal and
cursor visibility on Windows after closing the runtime.
An additional blocking Ubuntu job runs the same package and packed-consumer checks on the minimum
supported runtime, Node.js 22. The three-platform matrix runs on Node.js 24.
`bun run example:basic` builds the package and runs a small live progress demo. Terminal scrollback keeps the final frame; watch the command while it runs to see the bar animate in place.

## Release

GitHub Actions publishes npm releases from maintainer-created version tags. The tag must match
`package.json` exactly, for example `v3.9.0` for version `3.9.0`. Push the release commit to
`main` and wait for its CI checks before creating the tag.

```sh
git push origin main
# After main-branch CI passes
git tag -a v3.9.0 -m "v3.9.0"
git push origin v3.9.0
```

The npm package must define a Trusted Publisher connection for GitHub Actions with organization/user
`0disoft`, repository `laqu`, workflow filename `release.yml`, environment name `npm`, and npm publish
permission. The publish job targets the GitHub `npm` environment and obeys its configured protection
rules. Required reviewers or deployment restrictions, when configured, must be satisfied before it
runs; repository workflow files do not establish those external settings.

Before tagging, wait for main-branch CI, including Node.js 22 and the three-platform checks. On a
matching tag push, the release workflow verifies the tag, package metadata, curated changelog,
tests, build and installed-tarball consumers with read-only repository permissions. After any
configured environment approvals, the publish job repeats package verification on the tagged
commit, packs the release tarball, retains that exact artifact and publishes it with OIDC provenance.
A final job creates the GitHub Release from the matching `CHANGELOG.md` section. Confirm the run,
registry version/dist-tag and published tarball before treating publication as complete.
