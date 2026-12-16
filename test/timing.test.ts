import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import { EventEmitter } from "node:events";
import test from "node:test";

import { createLaqu, type RuntimeOptions, type TimingColumn } from "../src/compat.js";
import { taskEvent } from "../src/events.js";
import { AnsiLiveRenderer, PlainLogRenderer } from "../src/renderer.js";
import { setCompletedProgress } from "../src/progress.js";
import { TaskStore, type TaskSnapshot } from "../src/task-store.js";
import { createTestRecording } from "../src/testing-entry.js";
import { compileTheme } from "../src/theme.js";
import { formatDuration, ProgressTiming, timingColumns, timingValue } from "../src/timing.js";
import { displayWidth } from "../src/width.js";

const theme = compileTheme({ useColor: false });
const allTiming = ["eta", "rate", "elapsed"] as const;

function fixture() {
  let now = 0;
  const store = new TaskStore({ trackTiming: true, now: () => now });
  const id = store.createTask("download", { total: 100 });
  return {
    store,
    id,
    at(value: number) {
      now = value;
    },
    completed(value: number) {
      store.update(id, { progress: setCompletedProgress(value, store.getProgress(id)) });
    },
    task(): TaskSnapshot {
      return store.snapshot().tasks[0]!;
    },
  };
}

test("cancelled task timing stays frozen when scoped cleanup rethrows the abort reason", async () => {
  const t = createTestRecording({ timing: true });
  const controller = new AbortController();
  const reason = new Error("stop");
  const result = t.runtime.task("copy", { signal: controller.signal, total: 10 }, (task) => {
    t.clock.advance(1000);
    task.advance(5);
    controller.abort(reason);
    t.clock.advance(5000);
    throw reason;
  });
  await rejects(result, (error) => error === reason);
  await t.close();
  const finished = t.events().filter((event) => event.type === "task.finished");
  strictEqual(finished.length, 1);
  strictEqual(finished[0]?.task.status, "cancelled");
  deepStrictEqual(finished[0]?.task.timing, { elapsedMs: 1000, ratePerSecond: 5 });
});

test("timing measures rate and ETA from monotonic samples and freezes on completion", () => {
  const f = fixture();
  deepStrictEqual(f.task().timing, { elapsedMs: 0 });
  f.at(1_000);
  f.completed(25);
  deepStrictEqual(f.task().timing, { elapsedMs: 1_000, ratePerSecond: 25, etaMs: 3_000 });
  f.at(2_000);
  f.completed(50);
  f.store.update(f.id, { status: "succeeded" });
  const terminal = f.task();
  f.at(20_000);
  deepStrictEqual(f.task().timing, terminal.timing);
  deepStrictEqual(terminal.timing, { elapsedMs: 2_000, ratePerSecond: 25 });
});

test("rate uses the recent five seconds, interpolates sparse samples and decays during idle", () => {
  const f = fixture();
  f.at(5_000);
  f.completed(10);
  f.at(6_000);
  f.completed(60);
  strictEqual(f.task().timing?.ratePerSecond, 11.6);
  f.at(11_001);
  deepStrictEqual(f.task().timing, { elapsedMs: 11_001, ratePerSecond: 0 });
});

test("short samples, counter resets and total changes do not produce misleading ETA", () => {
  const f = fixture();
  f.at(100);
  f.completed(1);
  strictEqual(f.task().timing?.etaMs, undefined);
  f.at(1_000);
  f.completed(50);
  ok(f.task().timing?.etaMs !== undefined);
  f.completed(10);
  deepStrictEqual(f.task().timing, { elapsedMs: 1_000 });
  f.at(2_000);
  f.completed(20);
  strictEqual(f.task().timing?.etaMs, 8_000);
  f.store.update(f.id, {
    progress: { kind: "determinate", current: 20, total: 200, ratio: 0.1, overrun: false },
  });
  strictEqual(f.task().timing?.etaMs, undefined);
});

test("unknown totals expose count rate without ETA; ratios and child aggregates expose elapsed only", () => {
  const f = fixture();
  f.store.update(f.id, { progress: { kind: "counter", current: 0 } });
  f.at(1_000);
  f.completed(10);
  deepStrictEqual(f.task().timing, { elapsedMs: 1_000, ratePerSecond: 10 });
  f.store.createTask("child", { total: 5 }, f.id);
  deepStrictEqual(f.task().timing, { elapsedMs: 1_000 });
  const tracker = new ProgressTiming({ kind: "ratio", ratio: 0.5, overrun: false }, () => 10);
  deepStrictEqual(tracker.read(false), { elapsedMs: 0 });
});

test("overrun, zero total and extreme finite values stay finite in timing events", () => {
  for (const total of [0, 100, Number.MAX_VALUE]) {
    const f = fixture();
    f.store.update(f.id, {
      progress: { kind: "determinate", current: 0, total, ratio: 0, overrun: false },
    });
    f.at(250);
    f.completed(Number.MAX_VALUE);
    const event = taskEvent(f.task());
    ok(Object.values(event.task.timing ?? {}).every(Number.isFinite));
    ok(!JSON.stringify(event).includes("null"));
  }
});

test("timing is optional and snapshots/events refresh elapsed without a progress mutation", () => {
  const disabled = new TaskStore();
  disabled.createTask("original");
  const original = disabled.snapshot().tasks[0]!;
  strictEqual(original.timing, undefined);
  strictEqual(taskEvent(original).task.timing, undefined);
  const f = fixture();
  f.at(2_000);
  const first = f.task();
  f.at(3_000);
  const second = f.task();
  strictEqual(first.timing?.elapsedMs, 2_000);
  strictEqual(taskEvent(second).task.timing?.elapsedMs, 3_000);
  strictEqual(taskEvent(second).version, 1);
});

test("responsive timing columns preserve row budgets and prioritize ETA on smaller terminals", () => {
  const f = fixture();
  f.at(1_000);
  f.completed(25);
  const snapshot = f.store.snapshot();
  for (const columns of [1, 24, 32, 40, 63, 64, 80, 100, 120, 160]) {
    const frame = new AnsiLiveRenderer(theme, columns, 7, allTiming).render(snapshot);
    if (frame.kind !== "live") throw new Error("expected live frame");
    ok(frame.lines.length <= 7);
    ok(
      frame.lines.every((line) => displayWidth(line) <= columns),
      `${columns}: ${frame.lines.join("\n")}`,
    );
    if (columns === 80) {
      ok(frame.lines[1]?.includes("ETA"));
      strictEqual(frame.lines[1]?.includes("RATE"), false);
    }
    if (columns >= 120)
      for (const label of ["ETA", "RATE", "ELAPSED"]) ok(frame.lines[1]?.includes(label));
    if (columns === 40) ok(frame.lines[0]?.includes("ETA 3s"));
  }
  const elapsed = new AnsiLiveRenderer(theme, 120, 7, ["elapsed"]).render(snapshot);
  if (elapsed.kind !== "live") throw new Error("expected live frame");
  ok(elapsed.lines[1]?.includes("ELAPSED"));
  strictEqual(elapsed.lines[1]?.includes("ETA"), false);
  const plain = new PlainLogRenderer(theme, undefined, undefined, allTiming).render(snapshot);
  if (plain.kind !== "plain") throw new Error("expected plain frame");
  ok(plain.lines[0]?.includes("ETA 3s · RATE 25.0/s · ELAPSED 1s"));
});

test("timing options validate and deduplicate before acquiring the status stream", async () => {
  deepStrictEqual(timingColumns(true), allTiming);
  deepStrictEqual(timingColumns(["rate", "rate"]), ["rate"]);
  const stream = { write: () => true };
  for (const timing of [null, "eta", ["unknown"], 1] as unknown as RuntimeOptions["timing"][]) {
    throws(
      () => createLaqu({ timing: timing as readonly TimingColumn[], stderr: stream }),
      TypeError,
    );
  }
  await createLaqu({ timing: false, stderr: stream }).close();
});

test("duration formats support seconds, minutes, hours and days", () => {
  deepStrictEqual(
    [0, 1_001, 62_000, 3_720_000, 90_000_000].map((value) => formatDuration(value)),
    ["0s", "1s", "1m02s", "1h02m", "1d1h"],
  );
  strictEqual(timingValue({ elapsedMs: 100, etaMs: 100 }, "elapsed"), "0s");
  strictEqual(timingValue({ elapsedMs: 100, etaMs: 100 }, "eta"), "1s");
});

test("live timing refreshes idle tasks every second and removes the ticker on close", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  class Terminal extends EventEmitter {
    isTTY = true;
    columns = 120;
    rows = 10;
    chunks: string[] = [];
    write(chunk: string) {
      this.chunks.push(chunk);
      return true;
    }
  }
  const stderr = new Terminal();
  const runtime = createLaqu({
    stderr,
    env: {},
    timing: true,
    checkForUpdates: false,
    theme: { useColor: false },
  });
  runtime.createTask("idle", { total: 10 });
  await runtime.flush();
  const initial = stderr.chunks.length;
  now = 2_000;
  t.mock.timers.tick(2_000);
  await runtime.flush();
  ok(stderr.chunks.length > initial);
  ok(stderr.chunks.join("").includes("2s"));
  await runtime.close();
  const closed = stderr.chunks.length;
  now = 10_000;
  t.mock.timers.tick(8_000);
  await runtime.flush();
  strictEqual(stderr.chunks.length, closed);
});
