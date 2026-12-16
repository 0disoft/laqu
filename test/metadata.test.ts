import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createTestRecording } from "../src/testing-entry.js";
import { RecordingVerifier, mergeRecordings } from "../src/events-entry.js";
import { exportTraceRecords, type TraceOptions } from "../src/export-entry.js";
import type { JournalEvent } from "../src/journal.js";

function source(events: readonly JournalEvent[]) {
  return Readable.from(events.map((event) => JSON.stringify(event) + "\n"));
}
function reseal(events: readonly JournalEvent[]) {
  const state = new RecordingVerifier();
  for (const event of events) {
    if (event.type === "run.finished") event.contentDigest = state.digest;
    state.seal(event);
    state.apply(event);
  }
}
async function trace(events: readonly JournalEvent[], options?: TraceOptions) {
  const spans = [];
  for await (const span of exportTraceRecords(source(events), options)) spans.push(span);
  return spans;
}
test("only causal identifiers reach recordings, merged origins and trace attributes", async () => {
  const ref = { producerId: "first", sequence: 2, extraLabel: "sample" };
  async function producer(producerId: string) {
    const t = createTestRecording({
      recordingManifest: {
        runId: "build",
        producerId,
        producers: ["first", "second"],
        ...(producerId === "second" && { causes: [ref] }),
      },
    });
    t.runtime.createTask("work").succeed();
    await t.close();
    return t.events();
  }
  const a = await producer("first"),
    b = await producer("second");
  assert.doesNotMatch(JSON.stringify(b), /extraLabel/);
  const head = b[0];
  assert.ok(head?.type === "run.started");
  head.causes = [ref];
  reseal(b);
  const merged = await mergeRecordings([() => source(a), () => source(b)]);
  assert.doesNotMatch(JSON.stringify(merged), /extraLabel/);
  const origin = merged.find(
    (e) => e.type === "task.finished" && e.origin?.producerId === "second",
  )?.origin;
  assert.ok(origin);
  origin.causes = [ref];
  reseal(merged);
  const attr = (await trace(merged))
    .flatMap((s) => s.attributes)
    .find((a) => a.key === "laqu.origin.causes");
  assert.deepEqual(JSON.parse(attr?.value.stringValue ?? "null"), [
    { producerId: "first", sequence: 2 },
  ]);
  origin.sequence = 0;
  await assert.rejects(trace(merged), /invalid producer origin/);
});

test("recorded and exported locations contain only file, line and column", async () => {
  const location = { file: "src/app.ts", line: 2, column: 3 };
  const extended = { ...location, extraLabel: "sample" };
  const t = createTestRecording();
  t.runtime.createTask("work", { location: extended }).succeed();
  await t.close();
  assert.doesNotMatch(t.stderr.text(), /extraLabel/);
  const events = t.events();
  const end = events.find((e) => e.type === "task.finished");
  assert.deepEqual(end?.task.location, location);
  assert.ok(end);
  Object.assign(end.task, { location: extended });
  reseal(events);
  assert.doesNotMatch(JSON.stringify(await trace(events)), /laqu.location|extraLabel/);
  const attr = (await trace(events, { locations: true }))
    .flatMap((s) => s.attributes)
    .find((a) => a.key === "laqu.location");
  assert.deepEqual(JSON.parse(attr?.value.stringValue ?? "null"), location);
});
