import { deepStrictEqual, rejects, strictEqual, throws } from "node:assert";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";

import { LaquOutputError } from "../src/index.js";
import {
  assertSummaryEvent,
  assertTaskEvent,
  createTestClock,
  createTestProgress,
  createTestStream,
  parseEvents,
  type TestProgressOptions,
} from "../src/testing-entry.js";

test("test progress captures actual workflow events and leaves supplied stdout clean", async () => {
  const harness = createTestProgress();
  try {
    const original = new Error("compile failed");
    const results = await harness.runtime.workflow(
      [
        {
          title: "compile",
          task: () => {
            throw original;
          },
        },
        { title: "cache", skip: "hit", task: () => {} },
      ],
      { exitOnError: false },
    );
    strictEqual(results[0]!.status, "failed");
    await harness.close();
    assertTaskEvent(harness.events(), {
      title: "compile",
      status: "failed",
      message: "compile failed",
      depth: 1,
    });
    assertTaskEvent(harness.events(), { title: "cache", status: "skipped", message: "hit" });
    assertSummaryEvent(harness.events(), { total: 3, failed: 2, skipped: 1, running: 0 });
    strictEqual(harness.stdout.text(), "");
  } finally {
    await harness.close();
  }
});

test("test clock controls timestamps, ETA, rate and frozen elapsed time without global mocks", async () => {
  const wall = Date.now;
  const monotonic = performance.now;
  const clock = createTestClock(10_000);
  const harness = createTestProgress({ clock, timing: true });
  try {
    const task = harness.runtime.createTask("download", { total: 10 });
    clock.advance(1_000);
    task.advance(2);
    await harness.flush();
    const event = assertTaskEvent(harness.events(), {
      title: "download",
      status: "running",
      ownProgress: { kind: "determinate", current: 2 },
      timing: { elapsedMs: 1_000, ratePerSecond: 2, etaMs: 4_000 },
    });
    strictEqual(event.createdAt, 11_000);
    clock.advance(1_000);
    task.succeed();
    await harness.flush();
    clock.advance(10_000);
    harness.runtime.log("after completion");
    await harness.close();
    const finished = assertTaskEvent(harness.events(), {
      title: "download",
      status: "succeeded",
      timing: { elapsedMs: 2_000 },
    });
    strictEqual(finished.task.timing?.etaMs, undefined);
    strictEqual(harness.events().findLast((entry) => entry.type === "log")!.createdAt, 22_000);
    strictEqual(Date.now, wall);
    strictEqual(performance.now, monotonic);
  } finally {
    await harness.close();
  }
});

test("separate test runtimes have isolated clocks, streams and task ids", async () => {
  const first = createTestProgress({ timing: true });
  const second = createTestProgress({ timing: true });
  try {
    first.runtime.createTask("first");
    second.runtime.createTask("second");
    first.clock.advance(1_000);
    second.clock.advance(3_000);
    await Promise.all([first.flush(), second.flush()]);
    assertTaskEvent(first.events(), { id: "task-1", title: "first", timing: { elapsedMs: 1_000 } });
    assertTaskEvent(second.events(), {
      id: "task-1",
      title: "second",
      timing: { elapsedMs: 3_000 },
    });
    strictEqual(first.stderr.text().includes("second"), false);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test("fake TTY supports live resize and removes stream listeners on close", async () => {
  const harness = createTestProgress({ mode: "live", columns: 100, rows: 18 });
  const task = harness.runtime.createTask("wide terminal task", { total: 10 });
  await harness.flush();
  strictEqual(harness.stderr.isTTY, true);
  strictEqual(harness.stderr.listenerCount("resize"), 1);
  strictEqual(harness.stderr.text().includes("TASK"), true);
  harness.stderr.clear();
  harness.stderr.resize(40, 5);
  await harness.flush();
  strictEqual(harness.stderr.columns, 40);
  strictEqual(harness.stderr.rows, 5);
  strictEqual(harness.stderr.text().includes("wide terminal task"), true);
  task.succeed();
  await harness.close();
  strictEqual(harness.stderr.text().includes("\u001b[?25h"), true);
  strictEqual(harness.stderr.listenerCount("resize"), 0);
  strictEqual(harness.stderr.listenerCount("error"), 0);
  throws(() => harness.events(), /NDJSON mode/u);
});

test("plain harness captures stable text without ANSI or event parsing", async () => {
  const harness = createTestProgress({ mode: "plain" });
  await harness.runtime.task("build", () => 42);
  await harness.close();
  strictEqual(harness.stderr.text().includes("build"), true);
  strictEqual(harness.stderr.text().includes("\u001b"), false);
  strictEqual(harness.stdout.text(), "");
  throws(() => harness.events(), TypeError);
});

test("event assertions examine latest state and reject ambiguous task titles", async () => {
  const harness = createTestProgress();
  const first = harness.runtime.createTask("same");
  await harness.flush();
  first.succeed();
  await harness.flush();
  assertTaskEvent(harness.events(), { title: "same", status: "succeeded" });
  throws(
    () => assertTaskEvent(harness.events(), { title: "same", status: "running" }),
    /task.status/u,
  );
  harness.runtime.createTask("same").skip("duplicate");
  await harness.close();
  throws(() => assertTaskEvent(harness.events(), { title: "same" }), /multiple tasks/u);
  assertTaskEvent(harness.events(), { id: first.id, status: "succeeded" });
  throws(() => assertTaskEvent(harness.events(), { title: "missing" }), /no task/u);
});

test("summary assertions select the latest counts rather than a historical match", async () => {
  const harness = createTestProgress();
  harness.runtime.createTask("first").succeed();
  await harness.flush();
  harness.runtime.createTask("second").fail("failure");
  await harness.close();
  assertSummaryEvent(harness.events(), { total: 2, succeeded: 1, failed: 1 });
  throws(() => assertSummaryEvent(harness.events(), { total: 1 }), /summary.total/u);
  throws(() => assertSummaryEvent([], {}), /no summary/u);
});

test("NDJSON parser handles blank lines and CRLF and rejects malformed captures without echoing input", async () => {
  const harness = createTestProgress();
  harness.runtime.log("message");
  await harness.close();
  const text = harness.stderr.text();
  deepStrictEqual(parseEvents(`\n${text.replaceAll("\n", "\r\n")}\n`), harness.events());
  deepStrictEqual(parseEvents("\n \r\n"), []);
  throws(
    () => parseEvents(`${text}private-not-json`),
    (error: unknown) => {
      strictEqual(error instanceof Error, true);
      strictEqual((error as Error).message.includes("private-not-json"), false);
      return /event line \d+/u.test((error as Error).message);
    },
  );
  const event = harness.events()[0]!;
  throws(() => parseEvents(JSON.stringify({ ...event, version: 2 })), /version/u);
  throws(() => parseEvents(JSON.stringify({ ...event, createdAt: -1 })), /createdAt/u);
  throws(() => parseEvents(`{"private":"${"x".repeat(1_048_576)}"}`), /1 MiB/u);
});

test("event parser preserves library text and hierarchy beyond viewer display caps", async () => {
  const harness = createTestProgress();
  const title = "x".repeat(70_000);
  harness.runtime.createTask(title).succeed();
  await harness.close();
  const original = assertTaskEvent(harness.events(), { title, status: "succeeded" });
  const [parsed] = parseEvents(
    JSON.stringify({ ...original, task: { ...original.task, depth: 300 } }),
  );
  strictEqual(parsed?.type === "task" && parsed.task.depth, 300);
});

test("test stream bounds UTF-8 capture, returns independent chunk arrays and clears explicitly", () => {
  const stream = createTestStream({ maxBytes: 6 });
  strictEqual(stream.write("한"), true);
  const snapshot = stream.chunks;
  stream.write("글");
  strictEqual(stream.byteLength, 6);
  deepStrictEqual(snapshot, ["한"]);
  throws(() => stream.write("!"), RangeError);
  strictEqual(stream.text(), "한글");
  stream.clear();
  strictEqual(stream.byteLength, 0);
  stream.write("next");
  strictEqual(stream.text(), "next");
});

test("test stream simulates backpressure and keeps accepted writes until drain", async () => {
  const harness = createTestProgress();
  harness.stderr.block();
  harness.runtime.createTask("blocked").succeed();
  let flushed = false;
  const flushing = harness.flush().then(() => {
    flushed = true;
  });
  await turn();
  strictEqual(flushed, false);
  strictEqual(harness.stderr.byteLength > 0, true);
  harness.stderr.drain();
  await flushing;
  await harness.close();
  assertTaskEvent(harness.events(), { title: "blocked", status: "succeeded" });
  strictEqual(harness.stderr.listenerCount("drain"), 0);
});

test("test stream failures and capture overflow remain observable output errors", async () => {
  for (const overflow of [false, true]) {
    const harness = createTestProgress({ maxBytes: overflow ? 1 : 1_048_576 });
    const original = new Error("broken status stream");
    if (!overflow) harness.stderr.fail(original);
    harness.runtime.createTask("failure");
    await rejects(harness.flush(), (error: unknown) => error instanceof LaquOutputError);
    await rejects(harness.close(), (error: unknown) => error instanceof LaquOutputError);
    strictEqual(harness.stderr.listenerCount("error"), 0);
  }
});

test("clock advance is atomic on invalid values and does not schedule application timers", () => {
  const clock = createTestClock(500);
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
  }, 10_000);
  try {
    clock.advance(20_000);
    strictEqual(fired, false);
    strictEqual(clock.now(), 20_500);
    strictEqual(clock.monotonicNow(), 20_000);
    for (const value of [-1, NaN, Infinity]) throws(() => clock.advance(value), RangeError);
    strictEqual(clock.now(), 20_500);
    const large = createTestClock(Number.MAX_VALUE);
    throws(() => large.advance(Number.MAX_VALUE), RangeError);
    strictEqual(large.monotonicNow(), 0);
    strictEqual(large.now(), Number.MAX_VALUE);
  } finally {
    clearTimeout(timer);
  }
});

test("test helpers reject invalid settings before acquiring a runtime", () => {
  for (const options of [{ mode: "wrong" }, { clock: {} }, { columns: 0 }, { maxBytes: 0 }])
    throws(() => createTestProgress(options as TestProgressOptions), TypeError);
  throws(() => createTestStream({ rows: Infinity }), TypeError);
  throws(() => createTestClock(-1), RangeError);
});
