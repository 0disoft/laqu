# Consumer Testing Guide

Use `@0disoft/laqu/testing` to test an application's real progress behavior without taking over a
terminal. Pass the harness runtime into application code, or supply a captured stream to code that
constructs its own runtime. Utilities use Node built-ins and standard assertion errors; they do not
require a particular test runner or add dependencies to production root imports.

## Task and Timing Assertions

```ts
import { assertSummaryEvent, assertTaskEvent, createTestProgress } from "@0disoft/laqu/testing";

const harness = createTestProgress({ timing: true });
try {
  const task = harness.runtime.createTask("Download", { total: 10 });
  harness.clock.advance(1_000);
  task.advance(2);
  await harness.flush();
  assertTaskEvent(harness.events(), {
    id: task.id,
    status: "running",
    ownProgress: { current: 2 },
    timing: { elapsedMs: 1_000, ratePerSecond: 2, etaMs: 4_000 },
  });
  task.succeed();
  await harness.close();
  assertSummaryEvent(harness.events(), { total: 1, succeeded: 1, running: 0 });
} finally {
  await harness.close();
}
```

Default mode is `ndjson`. Await harness `flush()` before reading task events, and `close()` before
summary assertions. `events()` parses captured output each time; it does not subscribe to or alter
the event producer. Assertions inspect the latest state, so a previous running/failed event cannot
satisfy an expectation after the task has moved on. Select by title only when unique; repeated
titles require an `id`. Progress/timing and summary expectations can specify selected fields.

`clock.advance(ms)` changes wall timestamps and monotonic measurements. It does not run application
timers, promises, or runtime redraw timers. Use explicit harness flush to sample the new time.
`createTestClock(initialTimeMs?)` supplies a reusable clock, with wall time starting at the given
value (default zero) and monotonic time starting at zero. No global clock functions are replaced.

## Text, Resize and Backpressure

Choose `mode: "plain"` for stable text assertions. Choose `mode: "live"`, `columns`, and `rows` to
exercise the live renderer against a fake TTY. `events()` is available only in NDJSON mode.

```ts
const harness = createTestProgress({ mode: "live", columns: 100, rows: 18 });
try {
  harness.runtime.createTask("Compile", { total: 10 });
  await harness.flush();
  harness.stderr.resize(40, 8);
  await harness.flush();
  const rawWrites = harness.stderr.text();
  // Assert the behavior your CLI needs; live writes include cursor-control sequences.
  void rawWrites;
} finally {
  await harness.close();
}
```

Captured streams expose raw `text()`, snapshot `chunks`, `byteLength`, and `clear()`. They are not
terminal screen emulators. Prefer task/event assertions to a full ANSI snapshot unless screen
details are the behavior under test. `resize()` emits a resize event. `block()` accepts writes but
returns false; `drain()` resumes delivery. Start flush, call drain, then await flush when testing
backpressure. `fail(error)` emits a stream error; without a listener it follows EventEmitter rules.
Output failures still reject explicit flush/close calls and release runtime listeners on cleanup.

## Injecting Application Output

`createTestStream({ isTTY?, columns?, rows?, maxBytes? })` can be passed directly as an application's
status/data stream. The harness supplies separate `stdout` and `stderr`, but does not intercept
writes made directly to `process.stdout` or `process.stderr`. An application must use the injected
runtime/streams for its output to be captured.

Harnesses disable update checks, global process handlers, and external CI summary writes, and do
not modify process environment or global streams. Independent harnesses can run concurrently.
Always close in `finally`; close drains accepted scoped tasks/workflows, so cancellation remains
cooperative and callbacks must observe their supplied signals.

## Capture and Parsing Limits

Each stream retains at most `maxBytes` UTF-8 bytes (default 1 MiB). Overflow throws rather than
truncating evidence. `clear()` releases retained writes without resetting the runtime's renderer
or task state. Set a larger cap when intentionally testing large output.

`parseEvents(text)` parses complete v1 NDJSON, including CRLF and blank lines. It validates known
fields, ignores additive fields, and applies legacy direct-progress fallback. It preserves numeric
and text values without the viewer's display field/depth caps; each input line is limited to 1 MiB.
Errors identify the line without echoing its contents. These helpers do not validate cross-record
hierarchy or aggregate multiple runs; use separate captures per runtime.
