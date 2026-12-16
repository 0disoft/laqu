import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate as nextTurn } from "node:timers/promises";

import { createLaqu as nativeRuntime, getOutputStats } from "@0disoft/laqu";
import {
  inspectRecording as inspectNative,
  analyzeRecording,
  baselineOverview,
  recommendConcurrency,
  simulateStepReduction,
  diffRecordingPolicies,
  recordingPolicyCoverage,
} from "@0disoft/laqu/events";
let nativeText = "";
const native = nativeRuntime({
  outputStats: true,
  format: "ndjson",
  env: {},
  stderr: {
    write(chunk) {
      nativeText += chunk;
      return true;
    },
  },
});
await native.close();
assert.equal(getOutputStats(native).recordedEvents, 2);
assert.equal(
  (await analyzeRecording(Readable.from([nativeText]), { resourceUsage: true })).resourceUsage
    .plans,
  0,
);
for (const fn of [
  baselineOverview,
  recommendConcurrency,
  simulateStepReduction,
  diffRecordingPolicies,
  recordingPolicyCoverage,
])
  assert.equal(typeof fn, "function");
assert.equal(
  (
    await inspectNative(
      (async function* () {
        yield nativeText;
      })(),
    )
  ).integrity,
  "verified",
);
import {
  createLaqu,
  formatBytes,
  LaquOutputError,
  LaquProcessError,
} from "@0disoft/laqu/compat/v1";
import {
  compareRecordings,
  evaluateRecordingComparison,
  evaluateRecordingPolicy,
  explainRecordingPolicy,
  formatRecordingPolicyExplanation,
  createRecordingTimingBaseline,
  validateRecordingTimingBaseline,
  inspectRecording,
  LAQU_EVENT_SCHEMA_VERSION,
  readEventRecords,
} from "@0disoft/laqu/compat/v1";
import { compileTheme } from "@0disoft/laqu/theme";
import { displayWidth } from "@0disoft/laqu/width";
import {
  assertSummaryEvent,
  assertTaskEvent,
  createTestClock,
  createTestProgress,
  createTestStream,
  parseEvents,
} from "@0disoft/laqu/testing";

const testClock = createTestClock(1_000);
const harness = createTestProgress({ timing: true, clock: testClock });
const measured = harness.runtime.createTask("installed testing", { total: 10 });
testClock.advance(1_000);
measured.advance(2);
await harness.flush();
assert.equal(
  assertTaskEvent(harness.events(), {
    title: "installed testing",
    status: "running",
    timing: { elapsedMs: 1_000, ratePerSecond: 2 },
  }).createdAt,
  2_000,
);
measured.succeed();
await harness.close();
assertSummaryEvent(parseEvents(harness.stderr.text()), { total: 1, succeeded: 1 });
const streamed = [];
for await (const record of readEventRecords(Readable.from([harness.stderr.text()]))) {
  assert.equal(Number.isSafeInteger(record.line), true);
  assert.ok(record.bytes > 0);
  streamed.push(record.event);
}
assert.deepEqual(streamed, parseEvents(harness.stderr.text()));
const report = await inspectRecording(Readable.from([harness.stderr.text()]));
assert.equal(report.schema, "laqu.inspect");
assert.equal(report.hasFinalSummary, true);
assert.equal(report.tasks.succeeded, 1);
assert.equal(harness.stdout.text(), "");
const recordedWorkflow = createTestProgress();
await recordedWorkflow.runtime.workflow([{ id: "compile", title: "keyed step", task: () => {} }], {
  recordingKey: "installed workflow",
  cancelRunningOnError: true,
});
await recordedWorkflow.close();
const compareRecordedWorkflow = await compareRecordings(
  Readable.from([recordedWorkflow.stderr.text()]),
  Readable.from([recordedWorkflow.stderr.text()]),
  { retainSteps: true },
);
assert.deepEqual(evaluateRecordingComparison(compareRecordedWorkflow), { status: "pass" });
assert.deepEqual(
  evaluateRecordingPolicy(compareRecordedWorkflow, {
    version: 1,
    rules: [{ workflowKey: "installed workflow", stepId: "compile", failOnNewFailure: true }],
  }),
  { schema: "laqu.compare-decision", version: 1, status: "pass", issues: [], violations: [] },
);
const explanation = explainRecordingPolicy(compareRecordedWorkflow, {
  version: 1,
  rules: [{ workflowKey: "installed workflow", stepId: "compile", failOnNewFailure: true }],
});
assert.equal(explanation.schema, "laqu.compare-explanation");
assert.equal(explanation.decision.status, "pass");
assert.equal(explanation.checks[0].status, "pass");
assert.deepEqual(
  assertTaskEvent(recordedWorkflow.events(), { title: "keyed step", status: "succeeded" }).task
    .workflowStep,
  { workflowKey: "installed workflow", stepId: "compile" },
);
const testStream = createTestStream({ isTTY: true });
testStream.resize(100, 30);
assert.equal(testStream.columns, 100);
assert.equal(testStream.write("test capture"), true);
assert.equal(testStream.text(), "test capture");

if (typeof createLaqu !== "function") {
  throw new TypeError("createLaqu export is not callable");
}
assert.equal(formatBytes(1_048_576, 1024), "1 MiB");

const wrappers = createLaqu({ progressPolicy: "silent", stderr: { write: () => true } });
const workflowContext = { count: 0 };
const workflow = await wrappers.workflow(
  [
    { title: "installed dependent", dependsOn: ["prepare"], task: ({ context }) => context.count },
    { title: "installed skip", skip: "cache hit", task: () => {} },
    {
      id: "prepare",
      title: "installed prerequisite",
      retry: 1,
      retryDelayMs: 1,
      task: ({ context, attempt }) => {
        if (attempt === 1) throw new Error("temporary");
        return ++context.count;
      },
    },
  ],
  { context: workflowContext, concurrency: 2 },
);
assert.deepEqual(workflow, [
  { status: "succeeded", attempts: 1, value: 1 },
  { status: "skipped", attempts: 0, message: "cache hit" },
  { status: "succeeded", attempts: 2, value: 1 },
]);
const trackedChild = spawn(process.execPath, ["-e", "process.stdout.write('installed process')"], {
  stdio: ["ignore", "pipe", "pipe"],
});
const processResult = await wrappers.trackProcess(trackedChild, { stdout: "capture" });
assert.equal(processResult.stdout.toString(), "installed process");
assert.equal(
  new LaquProcessError("LAQU_PROCESS_EXIT", "probe", processResult).code,
  "LAQU_PROCESS_EXIT",
);
const wrappedValues = [];
for await (const value of wrappers.iterate([Promise.resolve(1), Promise.resolve(2)]))
  wrappedValues.push(value);
assert.deepEqual(wrappedValues, [1, 2]);
const metered = [];
await pipeline(
  Readable.from([Buffer.from("installed wrapper")]),
  wrappers.meter(wrappers.createTask("installed meter")),
  new Writable({
    write(chunk, _encoding, callback) {
      metered.push(chunk);
      callback();
    },
  }),
);
assert.equal(Buffer.concat(metered).toString(), "installed wrapper");
await wrappers.close();
const emptyRecording = createTestStream();
await createLaqu({
  statusStream: emptyRecording,
  progressPolicy: "jsonl",
  emitEmptySummary: true,
  env: {},
}).close();
assert.equal(JSON.parse(emptyRecording.text()).tasks.total, 0);

if (new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "probe").code !== "LAQU_OUTPUT_WRITE_FAILED") {
  throw new Error("LaquOutputError export is not functional");
}

if (LAQU_EVENT_SCHEMA_VERSION !== 1) {
  throw new Error("unexpected laqu event schema version");
}

if (displayWidth("한") !== 2) {
  throw new Error("width subpath export is not functional");
}

if (compileTheme({ useColor: false }).tokens.successSymbol.length === 0) {
  throw new Error("theme subpath export is not functional");
}

const liveChunks = [];
const live = createLaqu({
  stderr: {
    isTTY: true,
    columns: 120,
    write: (chunk) => {
      liveChunks.push(chunk);
      return true;
    },
  },
  env: {},
  checkForUpdates: false,
  timing: true,
  theme: { useColor: false },
});
live.createTask("package version", { ratio: 0.5 });
live.createTask("byte surface", { unit: "bytes", total: 80_000_000, completed: 12_400_000 });
await live.close();
const metadata = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.resolve("@0disoft/laqu")), "utf8"),
);
assert.ok(liveChunks.join("").includes(`laqu ${metadata.version}`));
assert.ok(liveChunks.join("").includes("12.4 MB / 80 MB"));
for (const column of ["ETA", "RATE", "ELAPSED"]) assert.ok(liveChunks.join("").includes(column));

const chunks = [];
const stderr = {
  write(chunk) {
    chunks.push(chunk);
    return true;
  },
};
const runtime = createLaqu({
  timing: true,
  stderr,
  env: {},
  format: "ndjson",
  retention: { maxTerminalTasks: 0 },
});
const original = new Error("consumer failure after manual success");
try {
  await assert.rejects(
    runtime.task("late consumer failure", async (task) => {
      task.succeed();
      await runtime.flush();
      await runtime.flush();
      throw original;
    }),
    (error) => error === original,
  );
  let reads = 0;
  const getterError = new Error();
  Object.defineProperty(getterError, "message", {
    get: () => (++reads === 1 ? "consumer getter failure" : {}),
  });
  await assert.rejects(
    runtime.task("getter consumer failure", () => {
      throw getterError;
    }),
    (error) => error === getterError,
  );
  assert.equal(reads, 1);
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  let rejected = false;
  await runtime
    .task("proxy consumer failure", () => {
      throw revoked.proxy;
    })
    .then(
      () => {},
      (error) => {
        rejected = true;
        assert.equal(error, revoked.proxy);
      },
    );
  assert.equal(rejected, true);
  assert.equal(await runtime.task("next consumer task", () => 42), 42);
} finally {
  await runtime.close();
}
const events = chunks
  .join("")
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const terminal = events
  .filter((event) => event.type === "task" && event.task.title === "late consumer failure")
  .at(-1);
assert.equal(terminal.task.status, "failed");
assert.equal(terminal.task.message, original.message);
assert.equal(typeof terminal.task.timing.elapsedMs, "number");
assert.ok(Number.isFinite(terminal.task.timing.elapsedMs));
assert.deepEqual(events.find((event) => event.type === "summary").tasks, {
  total: 4,
  running: 0,
  succeeded: 1,
  failed: 3,
  cancelled: 0,
  skipped: 0,
});
await createLaqu({ stderr, env: {}, progressPolicy: "silent" }).close();

let completeWrite;
const delayedStatus = new Writable({
  write(_chunk, _encoding, callback) {
    completeWrite = callback;
  },
});
const delayedRuntime = createLaqu({ stderr: delayedStatus, env: {}, format: "ndjson" });
delayedRuntime.createTask("delayed output").succeed();
const writeFailure = new Error("delayed consumer write failed");
let deliveryError;
const flushing = assert.rejects(delayedRuntime.flush(), (error) => {
  deliveryError = error;
  return (
    error instanceof LaquOutputError &&
    error.code === "LAQU_OUTPUT_WRITE_FAILED" &&
    error.cause === writeFailure
  );
});
const closing = assert.rejects(delayedRuntime.close(), (error) => error === deliveryError);
await nextTurn();
assert.equal(deliveryError, undefined);
assert.equal(typeof completeWrite, "function");
completeWrite(writeFailure);
await Promise.all([flushing, closing]);
await createLaqu({ stderr: delayedStatus, env: {}, progressPolicy: "silent" }).close();

const output = createLaqu({ env: {}, format: "ndjson", retention: { maxTerminalTasks: 0 } });
const outputTask = output.createTask("packed output contract");
output.log("between creation and completion");
outputTask.succeed();
await Promise.all([output.close(), output.close()]);
process.stdout.write(Buffer.from([0x00, 0x0a, 0x0d, 0xff]));

assert.match(formatRecordingPolicyExplanation(explanation, "markdown"), /Laqu comparison/u);
assert.equal(typeof createRecordingTimingBaseline, "function");
assert.equal(typeof validateRecordingTimingBaseline, "function");

import { exportTraceRecords } from "@0disoft/laqu/export";
const spans = [];
for await (const span of exportTraceRecords(
  (async function* () {
    yield nativeText;
  })(),
))
  spans.push(span);
assert.equal(spans[0].name, "laqu.run");
