import { createRuntime } from "./runtime.js";
import { createTestClock, type TestClock } from "./testing-clock.js";
import { parseEvents } from "./testing-events.js";
import { createTestStream, type TestStream } from "./testing-stream.js";
import type { LaquEvent } from "./events.js";
import type { ProgressRuntime, RuntimeOptions } from "./types.js";

export { createTestClock, type TestClock } from "./testing-clock.js";
export { createTestStream, type TestStream, type TestStreamOptions } from "./testing-stream.js";
export {
  parseEvents,
  assertTaskEvent,
  assertSummaryEvent,
  type TaskEventExpectation,
} from "./testing-events.js";

export interface TestProgressOptions extends Pick<
  RuntimeOptions,
  "outputStats" | "timing" | "retention" | "maxRows" | "theme"
> {
  readonly mode?: "ndjson" | "plain" | "live";
  readonly clock?: TestClock;
  readonly columns?: number;
  readonly rows?: number;
  readonly maxBytes?: number;
}

export interface TestProgress {
  readonly runtime: ProgressRuntime;
  readonly stdout: TestStream;
  readonly stderr: TestStream;
  readonly clock: TestClock;
  /** Read complete captured events after awaiting flush() or close(); NDJSON mode only. */
  events(): readonly LaquEvent[];
  flush(): Promise<void>;
  close(): Promise<void>;
}

export function createTestProgress(options: TestProgressOptions = {}): TestProgress {
  return harness(options, false);
}
function harness(options: TestProgressOptions, native: boolean): TestProgress {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("test progress options must be an object");
  const {
    mode = "ndjson",
    clock = createTestClock(),
    columns = 80,
    rows = 24,
    maxBytes = 1_048_576,
    ...runtimeOptions
  } = options;
  if (!["ndjson", "plain", "live"].includes(mode))
    throw new TypeError("test progress mode must be ndjson, plain or live");
  if (
    clock === null ||
    typeof clock !== "object" ||
    typeof clock.now !== "function" ||
    typeof clock.monotonicNow !== "function" ||
    typeof clock.advance !== "function"
  )
    throw new TypeError("test progress clock must be a TestClock");
  const stdout = createTestStream({ maxBytes });
  const stderr = createTestStream({ isTTY: mode === "live", columns, rows, maxBytes });
  const runtime = createRuntime(
    {
      ...runtimeOptions,
      stdout,
      stderr,
      statusStream: stderr,
      env: {},
      streamCapability: mode === "live" ? "tty" : "pipe",
      format: mode === "ndjson" ? "ndjson" : "human",
      progressPolicy: mode === "plain" ? "plain" : "auto",
      theme: { ...options.theme, useColor: options.theme?.useColor ?? false },
      manageProcessLifecycle: false,
      checkForUpdates: false,
      githubActions: false,
    },
    clock,
    native,
  );
  return {
    runtime,
    stdout,
    stderr,
    clock,
    events: () => {
      if (mode !== "ndjson") throw new TypeError("events() requires NDJSON mode");
      return parseEvents(stderr.text());
    },
    flush: async () => {
      // A background render may already hold a snapshot from before clock.advance().
      // Drain it, then explicitly sample the clock at the caller's current time.
      await runtime.flush();
      await runtime.flush();
    },
    close: () => runtime.close(),
  };
}

import { Verifier } from "./verify.js";
import { deepStrictEqual, ok } from "node:assert/strict";
import type { JournalEvent } from "./journal.js";
export function createTestRecording(
  options: Omit<TestProgressOptions, "mode"> &
    Pick<RuntimeOptions, "recordingManifest" | "recordingEnvironment" | "recording"> = {},
) {
  const context = harness({ ...options, mode: "ndjson" }, true);
  return {
    ...context,
    events(): readonly JournalEvent[] {
      const state = new Verifier();
      return context.stderr
        .text()
        .split("\n")
        .filter((l) => l.trim())
        .map((line) => {
          const e: JournalEvent = JSON.parse(line);
          state.apply(e);
          return e;
        });
    },
  };
}
export function assertRunFinished(events: readonly JournalEvent[]) {
  const state = new Verifier();
  for (const event of events) state.apply(event);
  const last = events.at(-1);
  ok(last?.type === "run.finished" && state.integrity === "verified", "expected verified run");
  return last;
}
export function assertAttemptSequence(
  events: readonly JournalEvent[],
  id: string,
  outcomes: readonly Extract<JournalEvent, { type: "attempt.finished" }>["outcome"][],
) {
  const state = new Verifier();
  const actual = [];
  for (const e of events) {
    state.apply(e);
    if (e.type === "attempt.finished" && e.id === id) actual.push(e.outcome);
  }
  ok(
    events.some((e) => e.type === "task.finished" && e.task.id === id),
    "expected terminal task",
  );
  deepStrictEqual(actual, outcomes);
}
