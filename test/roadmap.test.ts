import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createTestRecording } from "../src/testing-entry.js";
import * as api from "../src/events-entry.js";
const source = (s: string) => Readable.from([s]);
async function run(fail = false, invocationKey = "linux", duration = 10) {
  const t = createTestRecording();
  const work = t.runtime.workflow(
    ["a", "b", "c"].map((id, i) => ({
      id,
      title: id,
      dependsOn: i === 0 ? [] : [i === 1 ? "a" : "b"],
      task() {
        t.clock.advance(duration);
        if (fail && !i) throw new Error("stop");
      },
    })),
    { recordingKey: "build", invocationKey },
  );
  if (fail) await assert.rejects(work, /stop/);
  else await work;
  await t.close();
  return t.stderr.text();
}
test("declared steps survive fail-fast and missing metrics", async () => {
  const text = await run(true);
  const r = await api.inspectRecording(source(text), { coverage: true });
  assert.deepEqual(r.analysis?.steps[2]?.dependencyChain, ["a", "b", "c"]);
  assert.equal(r.analysis?.observed, 1);
  const b = await api.createRecordingTimingBaseline([source(text)], { profile: "ci" });
  assert.equal(api.inspectTimingBaseline(b).steps.filter((s) => s.notExecuted).length, 2);
});

test("preflight respects exact selectors and optional strict coverage", async () => {
  const text = await run(true);
  const rule = { workflowKey: "build", failOnNewFailure: true };
  const p = { version: 2 as const, rules: [rule] };
  assert.ok((await api.preflightRecordingPolicy(source(text), p)).ready);
  assert.equal(
    (await api.preflightRecordingPolicy(source(text), p, { requireCompleteCoverage: true })).ready,
    false,
  );
  assert.equal(
    (
      await api.preflightRecordingPolicy(source(text), {
        ...p,
        rules: [{ ...rule, invocationKey: "win" }],
      })
    ).ready,
    false,
  );
  await assert.rejects(
    api.preflightRecordingPolicy(source(text), {
      ...p,
      rules: [
        { ...rule, stepId: "a" },
        { ...rule, invocationKey: "win" },
      ],
    }),
    /overlapping/,
  );
});

test("native reader validates fields even without projections", async () => {
  const text = await run();
  await assert.rejects(
    api.inspectRecording(source(text.replace('"title":"a"', '"title":12'))),
    /invalid title/,
  );
  const t = createTestRecording();
  t.runtime.log("hi");
  await t.close();
  await assert.rejects(
    api.inspectRecording(source(t.stderr.text().replace('"message":"hi"', '"message":0'))),
    /invalid message/,
  );
});
