import { strictEqual } from "node:assert";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RecordingState } from "../dist/recording-state.js";

const maxTasks = 10_000;
const recordCount = 100_000;
const baselinePath = process.argv[2];
const Baseline =
  baselinePath === undefined
    ? undefined
    : (await import(pathToFileURL(resolve(baselinePath)).href)).ViewState;

// Build a repeatable mix of active and terminal tasks before timing the record application.
const records = Array.from({ length: recordCount }, (_, index) => {
  const id = `task-${index}`;
  const event = {
    schema: "laqu.event",
    version: 1,
    type: "task",
    createdAt: index,
    task: {
      id,
      title: id,
      depth: 0,
      status: index % 25 === 0 ? "running" : index % 7 === 0 ? "failed" : "succeeded",
      progress: { kind: "none" },
      ownProgress: { kind: "none" },
    },
  };
  return { line: index + 1, bytes: Buffer.byteLength(JSON.stringify(event)), event };
});

function measure(state) {
  const samples = new Float64Array(recordCount - maxTasks);
  for (const record of records) {
    if (record.line <= maxTasks) {
      state.applyRecord(record);
      continue;
    }
    const start = performance.now();
    state.applyRecord(record);
    samples[record.line - maxTasks - 1] = performance.now() - start;
  }
  samples.sort();
  return {
    p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
    report: JSON.stringify(state.inspect()),
  };
}

const baselineP95Ms = [];
const indexedP95Ms = [];
for (let sample = 0; sample < 3; sample++) {
  const makeBaseline = () => measure(new Baseline({ maxTasks, captureOutput: false }));
  const baselineFirst = Baseline !== undefined && sample % 2 === 0 ? makeBaseline() : undefined;
  const indexed = measure(new RecordingState({ maxTasks }));
  indexedP95Ms.push(indexed.p95Ms);
  if (Baseline !== undefined) {
    const baseline = baselineFirst ?? makeBaseline();
    strictEqual(indexed.report, baseline.report);
    baselineP95Ms.push(baseline.p95Ms);
  }
}
process.stdout.write(
  `${JSON.stringify({
    recordCount,
    maxTasks,
    ...(Baseline === undefined ? {} : { baselineP95Ms, identicalReports: true }),
    indexedP95Ms,
  })}\n`,
);
