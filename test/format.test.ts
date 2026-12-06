import { deepStrictEqual, ok, strictEqual, throws } from "node:assert";
import test from "node:test";
import { formatBytes, type TaskOptions } from "../src/index.js";
import { formatCount, formatTiming } from "../src/format.js";
import { taskEvent } from "../src/events.js";
import { AnsiLiveRenderer, PlainLogRenderer } from "../src/renderer.js";
import { TaskStore } from "../src/task-store.js";
import { compileTheme } from "../src/theme.js";
import { displayWidth } from "../src/width.js";

const theme = compileTheme({ useColor: false });

test("bytes format decimal/binary units, boundary rounding and finite extremes", () => {
  strictEqual(formatBytes(0), "0 B");
  strictEqual(formatBytes(12_400_000), "12.4 MB");
  strictEqual(formatBytes(80_000_000), "80 MB");
  strictEqual(formatBytes(1024 * 1024, 1024), "1 MiB");
  strictEqual(formatBytes(999_999), "1 MB");
  ok(!formatBytes(Number.MAX_VALUE).includes("Infinity"));
  for (const value of [-1, NaN, Infinity]) throws(() => formatBytes(value), RangeError);
  throws(() => formatBytes(1, 42 as 1000), TypeError);
});

test("task count/rate formatting leaves original event counts and units intact", () => {
  let now = 0;
  const store = new TaskStore({ trackTiming: true, now: () => now });
  const id = store.createTask("download", { unit: "bytes", total: 80_000_000 });
  now = 4_000;
  store.update(id, {
    progress: {
      kind: "determinate",
      current: 12_400_000,
      total: 80_000_000,
      ratio: 0.155,
      overrun: false,
    },
  });
  const snapshot = store.snapshot().tasks[0]!;
  strictEqual(formatCount(snapshot), "12.4 MB / 80 MB");
  strictEqual(formatTiming(snapshot, "rate"), "3.1 MB/s");
  const event = taskEvent(snapshot);
  strictEqual(event.task.unit, "bytes");
  strictEqual(event.task.byteBase, 1000);
  strictEqual(event.task.timing?.ratePerSecond, 3_100_000);
  strictEqual(
    event.task.ownProgress.kind === "determinate" && event.task.ownProgress.current,
    12_400_000,
  );
  strictEqual(event.version, 1);
});

test("binary bytes, custom units and unknown totals format without inventing totals", () => {
  const store = new TaskStore();
  store.createTask("binary", { unit: "bytes", byteBase: 1024, completed: 1024 });
  store.createTask("rows", { unit: "rows", total: 10, completed: 2 });
  const tasks = store.snapshot().tasks;
  strictEqual(formatCount(tasks[0]!), "1 KiB");
  strictEqual(formatCount(tasks[1]!), "2 / 10 rows");
  strictEqual(
    formatTiming({ ...tasks[1]!, timing: { elapsedMs: 1000, ratePerSecond: 2 } }, "rate"),
    "2 rows/s",
  );
});

test("COUNT/RATE callbacks receive raw typed values and are human-output only", () => {
  const store = new TaskStore();
  const contexts: unknown[] = [];
  store.createTask("custom", {
    total: 10,
    completed: 2,
    unit: "rows",
    formatters: {
      count: (context) => {
        contexts.push(context);
        return `${context.current} of ${context.total}`;
      },
      rate: (context) => `${context.ratePerSecond} rows each second`,
    },
  });
  const task = { ...store.snapshot().tasks[0]!, timing: { elapsedMs: 1000, ratePerSecond: 2 } };
  strictEqual(formatCount(task), "2 of 10");
  deepStrictEqual(contexts, [{ current: 2, total: 10, unit: "rows", byteBase: 1000 }]);
  strictEqual(formatTiming(task, "rate"), "2 rows each second");
  contexts.length = 0;
  const event = taskEvent(task);
  deepStrictEqual(contexts, []);
  strictEqual(JSON.stringify(event).includes("formatters"), false);
});

test("formatter exceptions/invalid results fall back and escape sequences cannot control the terminal", () => {
  const store = new TaskStore();
  store.createTask("safe", {
    completed: 2,
    formatters: {
      count: () => "\u001b[2J2\nitems",
      rate: () => {
        throw new Error("formatter failed");
      },
    },
  });
  const task = { ...store.snapshot().tasks[0]!, timing: { elapsedMs: 1000, ratePerSecond: 2 } };
  strictEqual(formatCount(task), "2 items");
  strictEqual(formatTiming(task, "rate"), "2.0/s");
  strictEqual(
    formatCount({ ...task, formatters: { count: (() => null) as unknown as () => string } }),
    "2",
  );
});

test("long formatted COUNT/RATE cells fit responsive widths and are readable in wide ledgers", () => {
  const store = new TaskStore();
  store.createTask("Download", { unit: "bytes", total: 80_000_000, completed: 12_400_000 });
  const source = store.snapshot();
  const snapshot = {
    ...source,
    tasks: source.tasks.map((task) => ({
      ...task,
      timing: { elapsedMs: 4000, ratePerSecond: 3_100_000, etaMs: 22_000 },
    })),
  };
  for (const columns of [1, 32, 40, 63, 64, 80, 100, 120, 160]) {
    const frame = new AnsiLiveRenderer(theme, columns, 7, ["eta", "rate", "elapsed"]).render(
      snapshot,
    );
    if (frame.kind !== "live") throw new Error("expected live");
    ok(
      frame.lines.every((line) => displayWidth(line) <= columns),
      `${columns}: ${frame.lines.join("\n")}`,
    );
    if (columns >= 120) {
      ok(frame.lines[3]?.includes("12.4 MB / 80 MB"));
      ok(frame.lines[3]?.includes("3.1 MB/s"));
    }
  }
  const plain = new PlainLogRenderer(theme, undefined, undefined, ["rate"]).render(snapshot);
  if (plain.kind !== "plain") throw new Error("expected plain");
  ok(plain.lines[0]?.includes("12.4 MB / 80 MB"));
  ok(plain.lines[0]?.includes("RATE 3.1 MB/s"));
});

test("live ledger layout and rows share one count and rate formatter result", () => {
  let now = 0;
  let countCalls = 0;
  let rateCalls = 0;
  const store = new TaskStore({ trackTiming: true, now: () => now });
  const id = store.createTask("Fetch", {
    total: 20,
    formatters: {
      count: ({ current, total }) => {
        countCalls++;
        return `${current} of ${total}`;
      },
      rate: ({ ratePerSecond }) => {
        rateCalls++;
        return `${ratePerSecond} rows/s`;
      },
    },
  });
  now = 2_000;
  store.update(id, {
    progress: { kind: "determinate", total: 20, current: 4, ratio: 0.2, overrun: false },
  });
  const snapshot = store.snapshot();
  const withRate = new AnsiLiveRenderer(theme, 160, 7, ["rate"]).render(snapshot);
  if (withRate.kind !== "live") throw new Error("expected live frame");
  ok(withRate.lines.some((line) => line.includes("4 of 20") && line.includes("2 rows/s")));
  deepStrictEqual([countCalls, rateCalls], [1, 1]);

  const withoutRate = new AnsiLiveRenderer(theme, 160, 7).render(snapshot);
  if (withoutRate.kind !== "live") throw new Error("expected live frame");
  ok(withoutRate.lines.some((line) => line.includes("4 of 20")));
  ok(!withoutRate.lines.some((line) => line.includes("2 rows/s")));
  deepStrictEqual([countCalls, rateCalls], [2, 1]);
});

test("aggregate parents never present child counts as the parent's configured unit", () => {
  const store = new TaskStore();
  const id = store.createTask("parent", { unit: "bytes", total: 1_000, completed: 50 });
  store.createTask("child", { total: 10, completed: 2 }, id);
  strictEqual(formatCount(store.snapshot().tasks[0]!), "");
});

test("invalid formatter options fail before creating a task", () => {
  const store = new TaskStore();
  for (const options of [
    { unit: "" },
    { unit: 1 },
    { byteBase: 42 },
    { formatters: null },
    { formatters: { count: "oops" } },
  ]) {
    throws(() => store.createTask("invalid", options as unknown as TaskOptions), TypeError);
  }
  strictEqual(store.createTask("valid"), "task-1");
});
