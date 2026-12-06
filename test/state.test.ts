import { deepStrictEqual, ok, strictEqual, throws } from "node:assert";
import test from "node:test";

import {
  advanceProgress,
  ratioProgress,
  setCompletedProgress,
  setTotalProgress,
} from "../src/progress.js";
import { TaskStore, type TaskSnapshot } from "../src/task-store.js";

test("progress math clamps overrun without throwing", () => {
  const progress = setCompletedProgress(12, setTotalProgress(10, 0));

  deepStrictEqual(progress, {
    kind: "determinate",
    current: 12,
    total: 10,
    ratio: 1,
    overrun: true,
  });
});

test("advance is explicit delta and setCompleted is explicit absolute", () => {
  const base = setTotalProgress(10, 2);
  const advanced = advanceProgress(3, base);
  const completed = setCompletedProgress(3, base);

  strictEqual(advanced.kind, "determinate");
  strictEqual(completed.kind, "determinate");
  if (advanced.kind === "determinate" && completed.kind === "determinate") {
    strictEqual(advanced.current, 5);
    strictEqual(completed.current, 3);
  }
});

test("weighted child aggregate is derived from children", () => {
  const store = new TaskStore();
  const parent = store.createTask("parent");
  store.createTask("one", { ratio: 0.25, weight: 1 }, parent);
  store.createTask("two", { ratio: 1, weight: 3 }, parent);

  const snapshot = store.snapshot();
  const task = snapshot.tasks[0];
  strictEqual(task?.aggregate.kind, "ratio");
  if (task?.aggregate.kind === "ratio") {
    strictEqual(task.aggregate.ratio, 0.8125);
  }
});

test("large child aggregate stays deterministic under task volume", () => {
  const store = new TaskStore();
  const parent = store.createTask("parent");
  let expectedRatio = 0;

  for (let index = 1; index <= 1000; index += 1) {
    const ratio = index / 1000;
    expectedRatio += ratio;
    store.createTask(`child-${index}`, { ratio }, parent);
  }

  const task = store.snapshot().tasks[0];
  strictEqual(task?.children.length, 1000);
  strictEqual(task?.aggregate.kind, "ratio");
  if (task?.aggregate.kind === "ratio") {
    ok(Math.abs(task.aggregate.ratio - expectedRatio / 1000) < 1e-12);
  }
});

test("indeterminate child produces mixed aggregate instead of false percentage", () => {
  const store = new TaskStore();
  const parent = store.createTask("parent");
  store.createTask("known", { ratio: 0.5 }, parent);
  const unknown = store.createTask("unknown", {}, parent);
  store.update(unknown, { progress: { kind: "indeterminate" } });

  strictEqual(store.snapshot().tasks[0]?.aggregate.kind, "mixed");
});

test("zero-weight unknown children do not poison weighted aggregate", () => {
  const store = new TaskStore();
  const parent = store.createTask("parent");
  store.createTask("known", { ratio: 0.5, weight: 1 }, parent);
  store.createTask("unknown", { weight: 0 }, parent);

  const task = store.snapshot().tasks[0];

  strictEqual(task?.aggregate.kind, "ratio");
  if (task?.aggregate.kind === "ratio") {
    strictEqual(task.aggregate.ratio, 0.5);
  }
});

test("ratio progress clamps negative and overrun values", () => {
  deepStrictEqual(ratioProgress(-1), { kind: "ratio", ratio: 0, overrun: false });
  deepStrictEqual(ratioProgress(2), { kind: "ratio", ratio: 1, overrun: true });
});

test("terminal task status cannot be overwritten", () => {
  const store = new TaskStore();
  const id = store.createTask("terminal");

  store.update(id, { status: "cancelled", message: "aborted" });
  store.update(id, { status: "succeeded", message: "done" });
  store.update(id, { progress: setTotalProgress(10, 10), detail: "late" });

  const task = store.snapshot().tasks[0];
  strictEqual(task?.status, "cancelled");
  strictEqual(task?.message, "aborted");
  strictEqual(task?.progress.kind, "none");
  strictEqual(task?.detail, undefined);
});

test("task creation rejects non-finite completed values", () => {
  const store = new TaskStore();

  throws(() => store.createTask("bad completed", { completed: Number.NaN }), {
    name: "TypeError",
    message: "completed must be a finite non-negative number",
  });
});

test("task creation rejects invalid aggregate weights", () => {
  const store = new TaskStore();

  throws(() => store.createTask("bad weight", { weight: Number.POSITIVE_INFINITY }), {
    name: "TypeError",
    message: "weight must be a finite non-negative number",
  });
  throws(() => store.createTask("negative weight", { weight: -1 }), {
    name: "TypeError",
    message: "weight must be a finite non-negative number",
  });
});

test("log retention keeps only the newest records", () => {
  const store = new TaskStore({ maxLogs: 2 });

  store.addLog("one");
  store.addLog("two");
  store.addLog("three");

  const logs = store.snapshot().logs;
  deepStrictEqual(
    logs.map((log) => log.message),
    ["two", "three"],
  );
  deepStrictEqual(
    logs.map((log) => log.sequence),
    [2, 3],
  );
});

test("zero log retention drops log records", () => {
  const store = new TaskStore({ maxLogs: 0 });

  store.addLog("hidden");

  strictEqual(store.snapshot().logs.length, 0);
});

for (const maxLogs of [1, 3]) {
  test(`log retention preserves order and prior snapshots across repeated windows (${maxLogs})`, () => {
    const store = new TaskStore({ maxLogs });
    const retainedSnapshots = [];
    for (let sequence = 1; sequence <= 20; sequence += 1) {
      store.addLog(`log-${sequence}`);
      const logs = store.snapshot().logs;
      const expected = Array.from(
        { length: Math.min(sequence, maxLogs) },
        (_, offset) => Math.max(1, sequence - maxLogs + 1) + offset,
      );
      deepStrictEqual(
        logs.map((log) => log.sequence),
        expected,
      );
      deepStrictEqual(
        logs.map((log) => log.message),
        expected.map((id) => `log-${id}`),
      );
      retainedSnapshots.push({ logs, expected });
    }
    for (const { logs, expected } of retainedSnapshots) {
      deepStrictEqual(
        logs.map((log) => log.sequence),
        expected,
      );
    }
  });
}

test("log retention filters pending output across repeated windows and record compaction", () => {
  const store = new TaskStore({ maxLogs: 3, recordOutput: true });
  const id = store.createTask("retained transition");
  for (let sequence = 1; sequence <= 5_000; sequence += 1) {
    store.addLog(`log-${sequence}`);
    if (sequence === 2_000) store.update(id, { status: "succeeded" });
  }
  const snapshot = store.snapshot();
  strictEqual(snapshot.outputOverflowed, false);
  deepStrictEqual(
    snapshot.logs.map((log) => log.sequence),
    [4_998, 4_999, 5_000],
  );
  deepStrictEqual(
    snapshot.outputRecords?.map((record) =>
      record.kind === "task" ? record.task.status : record.log.sequence,
    ),
    ["running", "succeeded", 4_998, 4_999, 5_000],
  );
  deepStrictEqual(store.snapshot().outputRecords, []);
});

test("task creation rejects invalid log retention limits", () => {
  throws(() => new TaskStore({ maxLogs: -1 }), {
    name: "TypeError",
    message: "maxLogs must be a safe non-negative integer",
  });
  throws(() => new TaskStore({ maxLogs: 1.5 }), {
    name: "TypeError",
    message: "maxLogs must be a safe non-negative integer",
  });
});

test("terminal task retention prunes old terminal leaf tasks after they are snapshotted", () => {
  const store = new TaskStore({ maxTerminalTasks: 2 });

  for (let index = 1; index <= 4; index += 1) {
    const id = store.createTask(`done-${index}`);
    store.update(id, { status: "succeeded" });
    store.snapshot();
  }

  const retained = store.snapshot();

  deepStrictEqual(
    retained.tasks.map((task) => task.title),
    ["done-3", "done-4"],
  );
  deepStrictEqual(retained.summary, {
    total: 4,
    running: 0,
    succeeded: 4,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
});

test("zero terminal task retention prunes after the retained task is resnapshotted", () => {
  const store = new TaskStore({ maxTerminalTasks: 0 });
  const id = store.createTask("short-lived");
  store.update(id, { status: "succeeded" });

  const first = store.snapshot();
  const second = store.snapshot();
  const third = store.snapshot();

  strictEqual(first.tasks.length, 1);
  strictEqual(second.tasks.length, 1);
  strictEqual(third.tasks.length, 0);
  deepStrictEqual(third.summary, {
    total: 1,
    running: 0,
    succeeded: 1,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
  throws(() => store.update(id, { status: "failed" }), {
    message: `Unknown task id: ${id}`,
  });
});

test("pruning completed children does not change their parent's weighted progress", () => {
  const store = new TaskStore({ maxTerminalTasks: 0 });
  const parent = store.createTask("parent");
  const completed = store.createTask("completed", { total: 1, completed: 1 }, parent);
  const active = store.createTask("active", { total: 1 }, parent);
  store.update(completed, { status: "succeeded" });

  const before = store.snapshot().tasks[0]?.aggregate;
  store.snapshot();
  const after = store.snapshot().tasks[0]?.aggregate;
  deepStrictEqual(before, { kind: "ratio", ratio: 0.5, overrun: false });
  deepStrictEqual(after, before);
  strictEqual(store.snapshot().tasks[0]?.aggregateFromChildren, true);
  strictEqual(store.retentionStats().retainedTerminalTasks, 0);

  store.update(active, { progress: setCompletedProgress(1, store.getProgress(active)) });
  deepStrictEqual(store.snapshot().tasks[0]?.aggregate, {
    kind: "ratio",
    ratio: 1,
    overrun: false,
  });
});

test("terminal retention releases per-task bookkeeping over repeated lifecycles", () => {
  const store = new TaskStore({ maxTerminalTasks: 0 });

  for (let index = 0; index < 5_000; index += 1) {
    const id = store.createTask(`short-lived-${index}`);
    store.update(id, { status: "succeeded" });
    store.snapshot();
    store.snapshot();
  }

  deepStrictEqual(store.retentionStats(), {
    retainedTasks: 0,
    retainedTerminalTasks: 0,
    pendingTerminalSnapshots: 0,
    pendingPruneCandidates: 0,
  });
});

test("terminal retention can prune silent work without rendering snapshots", () => {
  const store = new TaskStore({ maxTerminalTasks: 0 });
  const parent = store.createTask("parent");

  for (let index = 0; index < 100; index += 1) {
    const child = store.createTask(`child-${index}`, { total: 1, completed: 1 }, parent);
    store.update(child, { status: "succeeded" });
    store.pruneWithoutOutput();
  }

  deepStrictEqual(store.retentionStats(), {
    retainedTasks: 1,
    retainedTerminalTasks: 0,
    pendingTerminalSnapshots: 0,
    pendingPruneCandidates: 0,
  });
  deepStrictEqual(store.snapshot().tasks[0]?.aggregate, {
    kind: "ratio",
    ratio: 1,
    overrun: false,
  });
  strictEqual(store.snapshot().tasks[0]?.aggregateFromChildren, true);
});

test("task creation rejects terminal parents", () => {
  const store = new TaskStore();
  const parent = store.createTask("parent");
  store.update(parent, { status: "succeeded" });

  throws(() => store.createTask("late child", {}, parent), {
    message: `Cannot create child task under terminal task: ${parent}`,
  });
  deepStrictEqual(store.snapshot().summary, {
    total: 1,
    running: 0,
    succeeded: 1,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
});

test("task creation rejects pruned terminal parents without changing summary", () => {
  const store = new TaskStore({ maxTerminalTasks: 0 });
  const parent = store.createTask("parent");
  store.update(parent, { status: "succeeded" });
  store.snapshot();
  store.snapshot();

  throws(() => store.createTask("late child", {}, parent), {
    message: `Unknown task id: ${parent}`,
  });

  const snapshot = store.snapshot();
  strictEqual(snapshot.tasks.length, 0);
  deepStrictEqual(snapshot.summary, {
    total: 1,
    running: 0,
    succeeded: 1,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
});

test("task store rejects non-string public text fields", () => {
  const store = new TaskStore();
  const id = store.createTask("valid");

  throws(() => store.createTask(123 as never), {
    name: "TypeError",
    message: "title must be a string",
  });
  throws(() => store.addLog(123 as never), {
    name: "TypeError",
    message: "message must be a string",
  });
  throws(() => store.update(id, { message: 123 as never }), {
    name: "TypeError",
    message: "message must be a string",
  });
});

for (const invalid of [{ message: 123 as never }, { detail: 123 as never }, { weight: -1 }]) {
  test(`rejected ${Object.keys(invalid)[0]} updates preserve the entire task state`, () => {
    const store = new TaskStore({ recordOutput: true, maxTerminalTasks: 0 });
    const id = store.createTask("original", { total: 10, message: "before", detail: "before" });
    const before = store.snapshot();

    throws(
      () =>
        store.update(id, {
          title: "changed",
          status: "succeeded",
          progress: ratioProgress(1),
          message: "changed",
          detail: "changed",
          ...invalid,
        }),
      TypeError,
    );
    const after = store.snapshot();
    deepStrictEqual(after.tasks, before.tasks);
    deepStrictEqual(after.summary, before.summary);
    deepStrictEqual(after.outputRecords, []);
    strictEqual(store.retentionStats().retainedTerminalTasks, 0);
  });
}

test("rejected forced terminal updates preserve the previous status and summary", () => {
  const store = new TaskStore({ recordOutput: true });
  const id = store.createTask("work");
  store.update(id, { status: "succeeded" });
  const before = store.snapshot();

  throws(
    () => store.forceTerminalUpdate(id, { status: "failed", message: 123 as never }),
    TypeError,
  );
  const after = store.snapshot();
  deepStrictEqual(after.tasks, before.tasks);
  deepStrictEqual(after.summary, before.summary);
  deepStrictEqual(after.outputRecords, []);
});

test("task creation rejects invalid terminal task retention limits", () => {
  throws(() => new TaskStore({ maxTerminalTasks: -1 }), {
    name: "TypeError",
    message: "maxTerminalTasks must be a safe non-negative integer",
  });
  throws(() => new TaskStore({ maxTerminalTasks: 1.5 }), {
    name: "TypeError",
    message: "maxTerminalTasks must be a safe non-negative integer",
  });
});

test("deep task snapshots are built without recursive traversal", () => {
  const store = new TaskStore();
  let parent = store.createTask("root");

  for (let depth = 1; depth <= 5000; depth += 1) {
    parent = store.createTask(`child-${depth}`, { ratio: 1 }, parent);
  }

  const root = store.snapshot().tasks[0];
  strictEqual(root?.aggregate.kind, "ratio");
  let current: TaskSnapshot | undefined = root;
  let depth = 0;
  while (current !== undefined) {
    depth += 1;
    current = current.children[0];
  }

  strictEqual(depth, 5001);
});
