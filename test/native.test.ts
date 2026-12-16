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

import {
  compareRecordings,
  evaluateRecordingPolicy,
  incrementalDecisions,
  createRecordingTimingBaseline,
} from "../src/events-entry.js";
import { Readable } from "node:stream";
const source = (text: string) => Readable.from([text]);
test("incremental and aggregate decisions agree and timing data is not reread per step", async () => {
  const text = (await fixture()).stderr.text();
  const baseline = await createRecordingTimingBaseline([source(text)], { profile: "local" });
  let reads = 0;
  const options = {
    profile: "local",
    get timingBaseline() {
      reads++;
      return baseline;
    },
  };
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 1 } }],
  };
  const result = await incrementalDecisions(
    source(text),
    source(text),
    policy,
    async () => {},
    {},
    options,
  );
  assert.equal(reads, 1);
  assert.deepEqual(
    result,
    evaluateRecordingPolicy(await compareRecordings(source(text), source(text)), policy, options),
  );
});

test("coverage distinguishes downstream block from invalid input and preserves indeterminate", async () => {
  const a = await fixture(),
    b = await fixture(true);
  const r = await compareRecordings(source(a.stderr.text()), source(b.stderr.text()), {
    coverage: true,
  });
  assert.equal(r.candidate.integrity, "verified");
  assert.equal(r.candidate.analysis?.steps[1]?.blockedBy, "a");
  assert.equal(r.candidate.analysis?.criticalPath, "unavailable");
  const d = evaluateRecordingPolicy(r, {
    version: 2,
    rules: [{ workflowKey: "ci", failOnNewFailure: true }],
  });
  assert.equal(d.status, "indeterminate");
  assert.deepEqual(d.summary, { confirmedViolations: 1, unresolved: 1 });
});

import { mergeRecordingStreams, mergeRecordings } from "../src/events-entry.js";
test("streaming merge matches one-shot and detects changed input", async () => {
  const text = (await fixture()).stderr.text();
  const inputs = [() => source(text)];
  const out = [];
  for await (const event of mergeRecordingStreams(inputs)) out.push(event);
  assert.deepEqual(out, await mergeRecordings(inputs));
  assertRunFinished(out);
  let pass = 0;
  const other = (await fixture()).stderr.text();
  await assert.rejects(async () => {
    for await (const e of mergeRecordingStreams([() => source(pass++ ? other : text)]))
      assert.notEqual(e.type, "run.finished");
  }, /changed/);
});
