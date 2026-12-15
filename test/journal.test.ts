import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createLaqu, type LaquEvent, type RuntimeOptions } from "../src/index.js";
import { inspectRecording } from "../src/events-entry.js";
async function capture(options: RuntimeOptions = {}) {
  let text = "";
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    ...options,
    stderr: {
      write(chunk) {
        text += chunk;
        return true;
      },
    },
  });
  return {
    runtime,
    async finish() {
      await runtime.close();
      return text;
    },
  };
}
const source = (text: string) => Readable.from([text]);
const events = (text: string): LaquEvent[] =>
  text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
async function sample(options: RuntimeOptions = {}) {
  const { runtime, finish } = await capture(options);
  await runtime.workflow(
    [
      {
        id: "a",
        title: "A",
        retry: 1,
        task: async ({ attempt }) => {
          if (attempt === 1) throw new Error("retry");
        },
      },
      { id: "b", dependsOn: ["a"], title: "B", task: async () => {} },
    ],
    { recordingKey: "build" },
  );
  return finish();
}
test("v2 journals seal empty runs and actual retry transitions", async () => {
  const empty = await (await capture({ format: "json" })).finish();
  assert.deepEqual(
    JSON.parse(empty).map((e: LaquEvent) => e.type),
    ["run.started", "run.finished"],
  );
  const text = await sample();
  assert.equal((await inspectRecording(source(text))).integrity, "verified");
  assert.deepEqual(
    events(text)
      .filter((e) => e.type === "attempt.finished")
      .map((e) => e.outcome),
    ["failed", "succeeded", "succeeded"],
  );
  await assert.rejects(
    inspectRecording(source(text.replace('"title":"A"', '"title":"X"'))),
    /identity|digest/,
  );
  await assert.rejects(
    inspectRecording(source(text.replace('"succeeded":3', '"succeeded":4'))),
    /summary/,
  );
});
test("scoped failure supersedes early success and updates are captured", async () => {
  const { runtime, finish } = await capture();
  await assert.rejects(
    runtime.task("scope", async (t) => {
      t.setMessage("hello");
      t.succeed();
      throw new Error("late");
    }),
  );
  const text = await finish();
  assert.equal((await inspectRecording(source(text))).tasks.failed, 1);
  assert.equal(events(text).filter((e) => e.type === "task.finished").length, 1);
  assert.ok(events(text).some((e) => e.type === "task.updated"));
});
