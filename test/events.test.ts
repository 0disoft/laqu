import { deepStrictEqual, strictEqual } from "node:assert";
import test from "node:test";

import {
  LAQU_EVENT_SCHEMA,
  LAQU_EVENT_SCHEMA_VERSION,
  taskEvent,
  type LaquEvent,
} from "../src/events.js";
import { createLaqu } from "../src/compat.js";
import { TaskStore } from "../src/task-store.js";
import { createTestStream, parseEvents } from "../src/testing-entry.js";

test("machine output escapes display controls and preserves parsed task and log values", async () => {
  const label = "작업 \u200f완료";
  const notice = "다음 기록\u0085두 번째 줄\u2028끝";
  for (const format of ["json", "ndjson"] as const) {
    const statusStream = createTestStream();
    const runtime = createLaqu({ env: {}, statusStream, format });
    runtime.createTask(label).succeed();
    runtime.log(notice);
    await runtime.close();
    const wire = statusStream.text();
    strictEqual(/[\u0085\u2028\u200f]/u.test(wire), false, format);
    const events: readonly LaquEvent[] = format === "json" ? JSON.parse(wire) : parseEvents(wire);
    strictEqual(events.find((event) => event.type === "log")?.message, notice);
    strictEqual(events.find((event) => event.type === "task")?.task.title, label);
  }
});

test("task event schema is versioned and nests task payload", () => {
  const store = new TaskStore();
  const id = store.createTask("evented", { ratio: 0.5 });
  const snapshot = store.snapshot().tasks[0];

  strictEqual(id, "task-1");
  strictEqual(snapshot?.id, id);
  if (snapshot === undefined) {
    throw new Error("missing task snapshot");
  }

  const event = taskEvent(snapshot);

  strictEqual(event.schema, LAQU_EVENT_SCHEMA);
  strictEqual(event.version, LAQU_EVENT_SCHEMA_VERSION);
  strictEqual(event.type, "task");
  deepStrictEqual(event.task.progress, { kind: "ratio", ratio: 0.5, overrun: false });
  deepStrictEqual(event.task.ownProgress, { kind: "ratio", ratio: 0.5, overrun: false });
});

test("task event progress preserves overrun separately from clamped ratio", () => {
  const store = new TaskStore();
  store.createTask("overrun", { total: 1, completed: 2 });
  const snapshot = store.snapshot().tasks[0];
  if (snapshot === undefined) {
    throw new Error("missing task snapshot");
  }

  deepStrictEqual(taskEvent(snapshot).task.progress, { kind: "ratio", ratio: 1, overrun: true });
  deepStrictEqual(taskEvent(snapshot).task.ownProgress, {
    kind: "determinate",
    current: 2,
    total: 1,
    ratio: 1,
    overrun: true,
  });
});

test("task event keeps direct counter progress separate from child aggregation", () => {
  const store = new TaskStore();
  const parentId = store.createTask("parent", { completed: 42 });
  store.createTask("child", { total: 100, completed: 25 }, parentId);
  const parent = store.snapshot().tasks[0];
  if (parent === undefined) {
    throw new Error("missing parent snapshot");
  }

  const event = taskEvent(parent);
  deepStrictEqual(event.task.progress, { kind: "ratio", ratio: 0.25, overrun: false });
  deepStrictEqual(event.task.ownProgress, { kind: "counter", current: 42 });
});

test("task event omits absent optional task fields", () => {
  const store = new TaskStore();
  store.createTask("root");
  const snapshot = store.snapshot().tasks[0];
  if (snapshot === undefined) {
    throw new Error("missing task snapshot");
  }

  const event = taskEvent(snapshot);
  const wire = JSON.parse(JSON.stringify(event)) as {
    readonly task?: Record<string, unknown>;
  };

  strictEqual(Object.hasOwn(event.task, "parentId"), false);
  strictEqual(Object.hasOwn(event.task, "message"), false);
  strictEqual(Object.hasOwn(event.task, "detail"), false);
  strictEqual(Object.hasOwn(wire.task ?? {}, "parentId"), false);
  strictEqual(Object.hasOwn(wire.task ?? {}, "message"), false);
  strictEqual(Object.hasOwn(wire.task ?? {}, "detail"), false);
});

test("task event includes present optional task fields", () => {
  const store = new TaskStore();
  const parentId = store.createTask("parent");
  store.createTask("child", { message: "ready", detail: "chunk 1" }, parentId);
  const child = store.snapshot().tasks[0]?.children[0];
  if (child === undefined) {
    throw new Error("missing child task snapshot");
  }

  const event = taskEvent(child);

  strictEqual(event.task.parentId, parentId);
  strictEqual(event.task.message, "ready");
  strictEqual(event.task.detail, "chunk 1");
  strictEqual(Object.hasOwn(event.task, "parentId"), true);
  strictEqual(Object.hasOwn(event.task, "message"), true);
  strictEqual(Object.hasOwn(event.task, "detail"), true);
});
