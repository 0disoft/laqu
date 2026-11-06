import { deepStrictEqual, ok } from "node:assert/strict";
import type { LaquEvent, LaquSummaryEvent, LaquTaskEvent } from "./events.js";
import { parseEvent } from "./view-parse.js";

type Task = LaquTaskEvent["task"];
type Selector =
  | { readonly id: string; readonly title?: string }
  | { readonly title: string; readonly id?: string };
export type TaskEventExpectation = Selector &
  Omit<Partial<Task>, "progress" | "ownProgress" | "timing"> & {
    readonly progress?: Partial<Task["progress"]>;
    readonly ownProgress?: Partial<Task["ownProgress"]>;
    readonly timing?: Partial<NonNullable<Task["timing"]>>;
  };

/** Parse a complete NDJSON capture, preserving raw values and ignoring additive v1 fields. */
export function parseEvents(text: string): readonly LaquEvent[] {
  if (typeof text !== "string") throw new TypeError("event capture must be a string");
  const events: LaquEvent[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    try {
      if (Buffer.byteLength(line) > 1_048_576) throw new Error("event line exceeds 1 MiB");
      // Captured library events need schema validation, not the viewer's UI field/depth caps.
      events.push(parseEvent(line, false));
    } catch (error) {
      throw new Error(
        `event line ${index + 1}: ${error instanceof Error ? error.message : "invalid event"}`,
      );
    }
  }
  return events;
}

/** Assert the latest event for one task, never an earlier matching transition. */
export function assertTaskEvent(
  events: readonly LaquEvent[],
  expected: TaskEventExpectation,
): LaquTaskEvent {
  ok(
    typeof expected.id === "string" || typeof expected.title === "string",
    "select a task by id or title",
  );
  const latest = new Map<string, LaquTaskEvent>();
  for (const event of events) {
    if (
      event.type === "task" &&
      (expected.id !== undefined
        ? event.task.id === expected.id
        : event.task.title === expected.title)
    )
      latest.set(event.task.id, event);
  }
  ok(latest.size > 0, "no task event matches the selector");
  ok(latest.size === 1, "multiple tasks match the title; select by id");
  const event = [...latest.values()][0]!;
  for (const [key, value] of Object.entries(expected)) {
    const actual: unknown = event.task[key as keyof Task];
    if ((key === "progress" || key === "ownProgress" || key === "timing") && value !== undefined) {
      ok(
        actual !== null && actual !== undefined && typeof actual === "object",
        `task.${key} is absent`,
      );
      for (const [field, wanted] of Object.entries(value))
        deepStrictEqual(Reflect.get(actual, field), wanted, `task.${key}.${field}`);
    } else deepStrictEqual(actual, value, `task.${key}`);
  }
  return event;
}

export function assertSummaryEvent(
  events: readonly LaquEvent[],
  expected: Partial<LaquSummaryEvent["tasks"]>,
): LaquSummaryEvent {
  const summary = events.findLast((event): event is LaquSummaryEvent => event.type === "summary");
  ok(summary !== undefined, "no summary event was captured; close the runtime first");
  for (const [key, value] of Object.entries(expected))
    deepStrictEqual(summary.tasks[key as keyof LaquSummaryEvent["tasks"]], value, `summary.${key}`);
  return summary;
}
