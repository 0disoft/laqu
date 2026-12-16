import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTestRecording,
  assertRunFinished,
  assertAttemptSequence,
} from "../src/testing-entry.js";
import { recordingArgs } from "../src/cli-options.js";
async function fixture(fail = false) {
  const t = createTestRecording();
  const run = t.runtime.workflow(
    [
      {
        id: "a",
        title: "A",
        retry: 1,
        task: ({ attempt }) => {
          t.clock.advance(10);
          if (attempt === 1 || fail) throw new Error("stop");
        },
      },
      {
        id: "b",
        title: "B",
        dependsOn: ["a"],
        task: () => {
          t.clock.advance(5);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  if (fail) await assert.rejects(run, /stop/);
  else await run;
  await t.close();
  return t;
}
test("native testing helpers verify retry and closing contracts", async () => {
  const t = await fixture(),
    events = t.events();
  assert.equal(assertRunFinished(events).tasks.succeeded, 3);
  assertAttemptSequence(events, "task-2", ["failed", "succeeded"]);
  assert.throws(() => assertAttemptSequence(events, "task-2", ["succeeded"]));
  assert.throws(() => assertRunFinished(events.slice(0, -1)));
  assert.deepEqual(recordingArgs(["compare", "--profile", "ci", "a", "b"]).rest, ["a", "b"]);
  assert.throws(() => recordingArgs(["inspect", "--json", "--json"]));
});

test("batched digest survives flushes, progress deltas and display escaping", async () => {
  const t = createTestRecording();
  const task = t.runtime.createTask("x", { total: 10 });
  task.advance(3);
  task.setMessage("한글\u2028");
  await t.flush();
  task.setDetail("detail");
  task.succeed();
  await t.close();
  const events = t.events();
  assertRunFinished(events);
  assert.ok(
    events.some(
      (e) =>
        e.type === "task.updated" &&
        e.changes.ownProgress?.kind === "determinate" &&
        e.changes.ownProgress.current === 3,
    ),
  );
});
