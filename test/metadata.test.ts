import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createTestRecording } from "../src/testing-entry.js";
import {
  RecordingVerifier,
  createRecordingTimingBaseline,
  baselineSamples,
  baselineStability,
  inspectTimingBaseline,
  mergeTimingBaselines,
  validateRecordingTimingBaseline,
  mergeRecordings,
  mergeRecordingStreams,
  compareRecordings,
  workflowProfiles,
} from "../src/events-entry.js";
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
test("rejected run headers cannot leak metadata into a corrected recording", async () => {
  const t = createTestRecording();
  await t.close();
  const events = t.events();
  const head = events[0];
  assert.ok(head?.type === "run.started");
  const state = new RecordingVerifier();
  const digest = state.digest;
  assert.throws(
    () =>
      state.apply({
        ...head,
        runId: "rejected",
        producerId: "other",
        producers: ["other"],
        createdAt: 123,
        recording: { detail: "balanced" },
        environment: { concurrency: 0 },
      }),
    /invalid numeric recording environment field/,
  );
  assert.equal(state.sequence, 0);
  assert.equal(state.digest, digest);
  assert.equal(state.startedAt, 0);
  assert.equal(state.runId, "");
  assert.equal(state.producerId, "");
  assert.equal(state.recording, undefined);
  for (const event of events) state.apply(event);
  assert.equal(state.integrity, "verified");
  assert.equal(state.runId, head.runId);
  assert.equal(state.recording, undefined);
});

test("a rejected finish preserves the active task for a corrected event", async () => {
  const t = createTestRecording();
  t.runtime.createTask("compile").succeed();
  await t.close();
  const verifier = new RecordingVerifier();
  for (const event of t.events()) {
    if (event.type === "task.finished") {
      const before = verifier.checkpoint();
      const digest = verifier.digest;
      const changed = { ...event, task: { ...event.task, title: "changed" } };
      assert.throws(() => verifier.apply(changed), /changed task identity/);
      assert.throws(() => verifier.apply(event, { id: 1 }), { message: "invalid id" });
      assert.equal(verifier.sequence, event.sequence - 1);
      assert.equal(verifier.digest, digest);
      assert.equal(verifier.activeTasks, 1);
      assert.deepEqual(verifier.checkpoint(), before);
    }
    verifier.apply(event);
  }
  assert.equal(verifier.activeTasks, 0);
  assert.equal(verifier.integrity, "verified");
});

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

test("comparison, critical path and trace outputs restrict external step metrics", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      {
        id: "a",
        title: "a",
        task() {
          t.clock.advance(10);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const events = t.events();
  const step = events.find((e) => e.type === "task.finished" && e.task.workflowStep);
  assert.ok(step?.type === "task.finished" && step.task.workflowStepMetrics);
  Object.assign(step.task.workflowStepMetrics, { extraLabel: 42, extraNote: "sample" });
  reseal(events);
  const report = await compareRecordings(source(events), source(events));
  const profiles = await workflowProfiles(source(events));
  const spans = await trace(events);
  assert.equal(report.steps.matched[0]?.metrics?.candidate?.executionMs, 10);
  assert.equal(profiles[0]?.steps[0]?.executionMs, 10);
  assert.ok(
    spans.some((s) =>
      s.attributes.some((a) => a.key === "laqu.executionMs" && a.value.doubleValue === 10),
    ),
  );
  assert.doesNotMatch(JSON.stringify([report, profiles, spans]), /extraLabel|extraNote/);
});

test("baseline validation rejects sparse workflow paths before a JSON round trip", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      { id: "a", title: "a", task() {} },
      { id: "b", title: "b", skip: true, task() {} },
    ],
    { recordingKey: "ci", workflowPath: ["main"] },
  );
  await t.close();
  const base = await createRecordingTimingBaseline([source(t.events())], { profile: "ci" });
  assert.deepEqual(validateRecordingTimingBaseline(JSON.parse(JSON.stringify(base))), base);
  const row = base.samples[0]!;
  const workflowPath: string[] = [];
  workflowPath.length = 1;
  for (const field of ["measurements", "excluded", "retryEvidence"] as const) {
    const entries = row[field];
    assert.ok(entries?.length);
    const changed = {
      ...base,
      samples: [{ ...row, [field]: entries.map((entry) => ({ ...entry, workflowPath })) }],
      steps:
        field === "measurements"
          ? base.steps.map((step) => ({ ...step, workflowPath }))
          : base.steps,
    };
    assert.throws(
      () => validateRecordingTimingBaseline(changed),
      /expected nonblank recording key/,
    );
    assert.throws(() => mergeTimingBaselines([changed]), /expected nonblank recording key/);
  }
});

test("baseline validation rejects undeclared sample fields before listing or merging", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      { id: "a", title: "a", task() {} },
      { id: "b", title: "b", skip: true, task() {} },
      { id: "c", title: "c", dependsOn: ["b"], task() {} },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const base = await createRecordingTimingBaseline([source(t.events())], { profile: "ci" });
  assert.deepEqual(validateRecordingTimingBaseline(base), base);
  assert.ok(
    baselineSamples(base)[0]?.excluded?.some((e) => "blockedBy" in e && e.blockedBy === "b"),
  );
  for (const field of ["sample", "measurements", "excluded", "retryEvidence"] as const) {
    const changed = structuredClone(base);
    const row = changed.samples[0]!;
    const target = field === "sample" ? row : row[field]?.[0];
    assert.ok(target);
    Object.assign(target, { extraLabel: "sample" });
    assert.throws(() => validateRecordingTimingBaseline(changed), /invalid timing sample fields/);
    assert.throws(() => baselineSamples(changed), /invalid timing sample fields/);
    assert.throws(() => mergeTimingBaselines([changed]), /invalid timing sample fields/);
  }
});

test("a sparse workflow path cannot enter a verified recording", async () => {
  const t = createTestRecording();
  await t.runtime.workflow([{ id: "build", title: "Build", task() {} }], { recordingKey: "ci" });
  await t.close();
  const verifier = new RecordingVerifier();
  const events = t.events();
  assert.ok(events.some((event) => event.type === "workflow.declared"));
  for (const event of events) {
    if (event.type === "workflow.declared") {
      assert.deepEqual(event.workflowPath, []);
      const workflowPath: string[] = [];
      workflowPath.length = 1;
      const sparse = { ...event, workflowPath };
      verifier.seal(sparse);
      assert.throws(() => verifier.apply(sparse), /expected nonblank recording key/);
      assert.equal(verifier.sequence, event.sequence - 1);
    }
    verifier.apply(event);
  }
  assert.equal(verifier.integrity, "verified");
});

test("baseline inspection and stability reject contradictory retry evidence", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      {
        id: "build",
        title: "build",
        task() {
          t.clock.advance(10);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const base = await createRecordingTimingBaseline([source(t.events())], { profile: "ci" });
  const row = base.samples[0];
  const retry = row?.retryEvidence?.[0];
  assert.ok(row && retry);
  assert.equal(inspectTimingBaseline(base).steps[0]?.accepted, 1);
  assert.equal(baselineStability(base).steps[0]?.failed, 0);
  for (const patch of [
    { succeeded: false },
    { failedAttempts: 1 },
    { failedAttemptTimeMs: 4 },
    { stepId: "other" },
  ]) {
    const excluded = [
      {
        workflowKey: "ci",
        workflowPath: [],
        invocationKey: "default",
        stepId: "other",
        reason: "failed" as const,
      },
    ];
    const changed = {
      ...base,
      samples: [{ ...row, excluded, retryEvidence: [{ ...retry, ...patch }] }],
    };
    assert.throws(() => inspectTimingBaseline(changed), /retry evidence/);
    assert.throws(() => baselineStability(changed), /retry evidence/);
  }
  const legacy = { ...row };
  delete legacy.retryEvidence;
  assert.equal(baselineStability({ ...base, samples: [legacy] }).unknownSamples, 1);
});

test("verification requires failure before retry and success before step success", async () => {
  for (const retry of [0, 1]) {
    const t = createTestRecording();
    await t.runtime.workflow(
      [
        {
          id: "build",
          title: "build",
          retry,
          task({ attempt }) {
            t.clock.advance(4);
            if (retry && attempt === 1) throw new Error("retry");
          },
        },
      ],
      { recordingKey: "ci" },
    );
    await t.close();
    const original = t.events();
    reseal(original);
    for (const outcome of ["failed", "succeeded", "cancelled"] as const) {
      const events = structuredClone(original);
      const first = events.find((e) => e.type === "attempt.finished");
      assert.ok(first);
      if (first.outcome === outcome) continue;
      first.outcome = outcome;
      assert.throws(
        () => reseal(events),
        retry ? /invalid event lifecycle/ : /successful final attempt/,
      );
    }
  }
});

test("verification waits for prerequisites to finish before a dependent starts", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      { id: "a", title: "A", task() {} },
      { id: "b", title: "B", task() {} },
    ],
    { recordingKey: "ci", concurrency: 1 },
  );
  await t.close();
  const events = t.events();
  function withDependency(dependent: string, prerequisite: string) {
    return events.map((event) =>
      event.type === "workflow.declared"
        ? {
            ...event,
            steps: event.steps.map((step) =>
              step.id === dependent ? { ...step, dependsOn: [prerequisite] } : step,
            ),
          }
        : event,
    );
  }
  assert.throws(() => reseal(withDependency("a", "b")), /unfinished step dependency/);
  const ordered = withDependency("b", "a");
  reseal(ordered);
  const verifier = new RecordingVerifier();
  for (const event of ordered) {
    if (event.type === "task.finished" && event.task.workflowStep?.stepId === "a") {
      const next = ordered.find(
        (e) => e.type === "task.started" && e.task.workflowStep?.stepId === "b",
      );
      assert.ok(next);
      assert.throws(
        () => verifier.apply({ ...next, sequence: event.sequence }),
        /unfinished step dependency/,
      );
      return;
    }
    verifier.apply(event);
  }
  assert.fail("missing prerequisite finish");
});

test("verification rejects a skipped workflow step with recorded attempts", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      { id: "cached", title: "Cached", skip: true, task() {} },
      {
        id: "build",
        title: "Build",
        task() {
          t.clock.advance(4);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const events = t.events();
  reseal(events);
  const verifier = new RecordingVerifier();
  let checked = false;
  for (const event of events) {
    if (event.type === "task.finished" && event.task.workflowStep?.stepId === "build") {
      const changed: JournalEvent = { ...event, task: { ...event.task, status: "skipped" } };
      verifier.seal(changed);
      assert.throws(() => verifier.apply(changed), /skipped step cannot have attempts/);
      checked = true;
    }
    verifier.apply(event);
  }
  assert.ok(checked);
  assert.equal(verifier.integrity, "verified");
});

test("verification enforces prerequisite outcomes and the declared blocker", async () => {
  for (const status of ["failed", "skipped", "succeeded"]) {
    const t = createTestRecording();
    await t.runtime.workflow(
      [
        {
          id: "a",
          title: "A",
          skip: status === "skipped",
          task() {
            if (status === "failed") throw new Error("fail");
          },
        },
        { id: "b", title: "B", skip: status === "succeeded", task() {} },
      ],
      { recordingKey: "ci", exitOnError: false, concurrency: 1 },
    );
    await t.close();
    const events = t.events();
    reseal(events);
    const changed = events.map((event): JournalEvent => {
      if (event.type === "workflow.declared")
        return {
          ...event,
          steps: event.steps.map((step) =>
            step.id === "b" ? { ...step, dependsOn: ["a"] } : step,
          ),
        };
      if (
        status === "succeeded" &&
        event.type === "task.started" &&
        event.task.workflowStep?.stepId === "b"
      )
        return {
          ...event,
          task: { ...event.task, workflowStep: { ...event.task.workflowStep, blockedBy: "a" } },
        };
      return event;
    });
    assert.throws(
      () => reseal(changed),
      status === "succeeded"
        ? /incorrect blocking dependency/
        : /blocked step cannot start an attempt/,
    );
  }
});

test("task creation requires an active parent and matching depth before trace export", async () => {
  const t = createTestRecording();
  const parent = t.runtime.createTask("parent");
  const child = parent.child("child");
  child.succeed();
  parent.succeed();
  const next = t.runtime.createTask("next");
  next.succeed();
  await t.close();
  const events = t.events();
  const verifier = new RecordingVerifier();
  for (const event of events) {
    if (event.type === "task.started") {
      const reject = (patch: { parentId?: string; depth?: number }, reason: RegExp) => {
        assert.throws(
          () => verifier.apply({ ...event, task: { ...event.task, ...patch } }),
          reason,
        );
      };
      if (event.task.id === parent.id) reject({ depth: 1 }, /invalid root task depth/);
      if (event.task.id === child.id) {
        reject({ parentId: child.id }, /inactive task parent/);
        reject({ parentId: "task-99" }, /inactive task parent/);
        reject({ depth: 2 }, /invalid child task depth/);
      }
      if (event.task.id === next.id)
        reject({ parentId: parent.id, depth: 1 }, /inactive task parent/);
    }
    verifier.apply(event);
  }
  assert.equal(verifier.integrity, "verified");
  const invalid = events.map((event): JournalEvent =>
    event.type === "task.started" && event.task.id === child.id
      ? { ...event, task: { ...event.task, parentId: child.id } }
      : event,
  );
  await assert.rejects(trace(invalid), /inactive task parent/);
  const spans = await trace(events);
  const findTask = (id: string) =>
    spans.find((span) =>
      span.attributes.some((a) => a.key === "laqu.task.id" && a.value.stringValue === id),
    );
  const childSpan = findTask(child.id),
    parentSpan = findTask(parent.id);
  assert.ok(childSpan && parentSpan);
  assert.equal(childSpan.parentSpanId, parentSpan.spanId);
});

test("merged runs without inner events retain synthetic trace timing", async () => {
  const producers = ["a", "b"];
  const inputs = await Promise.all(
    producers.map(async (producerId) => {
      const t = createTestRecording({ recordingManifest: { runId: "ci", producerId, producers } });
      t.clock.advance(producerId === "a" ? 10 : 20);
      await t.close();
      const events = t.events();
      const [original] = await trace(events);
      assert.ok(original);
      assert.equal(
        original.attributes.some((a) => a.key === "laqu.timeline"),
        false,
      );
      return () => source(events);
    }),
  );
  const merged = await mergeRecordings(inputs);
  const streamed = [];
  for await (const event of mergeRecordingStreams(inputs)) streamed.push(event);
  assert.deepEqual(streamed, merged);
  assert.equal(merged.length, 2);
  const spans = await trace(merged);
  assert.equal(spans.length, 1);
  const [run] = spans;
  assert.ok(run);
  assert.equal(BigInt(run.endTimeUnixNano) - BigInt(run.startTimeUnixNano), 30000000n);
  assert.deepEqual(run.attributes.find((a) => a.key === "laqu.timeline")?.value, {
    stringValue: "synthetic",
  });
});

test("merge remaps identity fields repeated in verified task updates", async () => {
  const producers = ["a", "b"];
  async function producer(producerId: string) {
    const t = createTestRecording({ recordingManifest: { runId: "ci", producerId, producers } });
    await t.runtime.workflow(
      [
        {
          id: "build",
          title: "build",
          task({ task }) {
            task.setMessage("processing");
          },
        },
      ],
      { recordingKey: "ci" },
    );
    await t.close();
    return t.events();
  }
  const a = await producer("a"),
    b = await producer("b");
  const start = b.find((e) => e.type === "task.started" && e.task.workflowStep);
  assert.ok(start?.type === "task.started");
  const { id, parentId, workflowStep } = start.task;
  assert.ok(parentId && workflowStep);
  const update = b.find((e) => e.type === "task.updated" && e.id === id);
  assert.ok(update?.type === "task.updated");
  update.changes = { ...update.changes, id, parentId, workflowStep };
  reseal(b);
  const inputs = [() => source(a), () => source(b)];
  const merged = await mergeRecordings(inputs);
  const streamed = [];
  for await (const e of mergeRecordingStreams(inputs)) streamed.push(e);
  assert.deepEqual(streamed, merged);
  const step = merged.find(
    (e) => e.origin?.producerId === "b" && e.type === "task.started" && e.task.workflowStep,
  );
  assert.ok(step?.type === "task.started");
  assert.notEqual(step.task.id, id);
  const delta = merged.find((e) => e.type === "task.updated" && e.id === step.task.id);
  assert.ok(delta?.type === "task.updated");
  assert.equal(delta.changes.id, step.task.id);
  assert.equal(delta.changes.parentId, step.task.parentId);
  assert.deepEqual(delta.changes.workflowStep, step.task.workflowStep);
  assert.equal(delta.changes.message, "processing");
});

test("steps without attempts can accumulate queue time but not execution or retry time", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      {
        id: "build",
        title: "Build",
        task() {
          t.clock.advance(10);
        },
      },
      { id: "cached", title: "Cached", skip: true, task() {} },
    ],
    { recordingKey: "ci", concurrency: 1 },
  );
  await t.close();
  const events = t.events();
  const [profile] = await workflowProfiles(source(events));
  assert.ok(profile?.complete);
  assert.equal(profile.durationMs, 10);
  assert.equal(profile.steps.find((step) => step.id === "cached")?.queueWaitMs, 10);
  const verifier = new RecordingVerifier();
  let checked = false;
  for (const event of events) {
    if (event.type === "task.finished" && event.task.status === "skipped") {
      const metrics = event.task.workflowStepMetrics;
      assert.ok(metrics);
      assert.equal(metrics.attempts, 0);
      for (const field of ["executionMs", "retryWaitMs"]) {
        const changed: JournalEvent = {
          ...event,
          task: { ...event.task, workflowStepMetrics: { ...metrics, [field]: 100 } },
        };
        verifier.seal(changed);
        assert.throws(() => verifier.apply(changed), /execution or retry time without an attempt/);
      }
      checked = true;
    }
    verifier.apply(event);
  }
  assert.ok(checked);
  assert.equal(verifier.integrity, "verified");
});

test("retry waits require a failure, including when cancelled during the first delay", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      {
        id: "build",
        title: "build",
        task() {
          t.clock.advance(10);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const changed = t.events().map((event): JournalEvent => {
    if (event.type !== "task.finished" || !event.task.workflowStepMetrics) return event;
    return {
      ...event,
      task: {
        ...event.task,
        workflowStepMetrics: { ...event.task.workflowStepMetrics, retryWaitMs: 100 },
      },
    };
  });
  assert.throws(() => reseal(changed), /retry wait without a failed attempt/);

  const retry = createTestRecording();
  const controller = new AbortController();
  const run = retry.runtime.workflow(
    [
      {
        id: "build",
        title: "build",
        retry: 1,
        retryDelayMs() {
          queueMicrotask(() => {
            retry.clock.advance(25);
            controller.abort(new Error("stop"));
          });
          return 4000;
        },
        task() {
          throw new Error("retry");
        },
      },
    ],
    { recordingKey: "ci", signal: controller.signal },
  );
  await assert.rejects(run, /stop/);
  await retry.close();
  const [profile] = await workflowProfiles(source(retry.events()));
  const step = profile?.steps[0];
  assert.equal(step?.attempts, 1);
  assert.equal(step?.retryWaitMs, 25);
});

test("baseline retry counts require a failure for each subsequent attempt", async () => {
  const t = createTestRecording();
  await t.runtime.workflow(
    [
      {
        id: "build",
        title: "build",
        retry: 2,
        task({ attempt }) {
          if (attempt < 3) throw new Error("retry");
        },
      },
    ],
    { recordingKey: "ci" },
  );
  await t.close();
  const base = await createRecordingTimingBaseline([source(t.events())], { profile: "ci" });
  const row = base.samples[0];
  const retry = row?.retryEvidence?.[0];
  assert.ok(row && retry);
  assert.equal(retry.failedAttempts, 2);
  assert.equal(baselineStability(base).steps[0]?.recovered, 1);
  for (const patch of [
    { attempts: 2, failedAttempts: 0 },
    { attempts: 3, failedAttempts: 1 },
    { attempts: 1, failedAttempts: 0, recovered: false, retryWaitMs: 100 },
  ]) {
    const changed = { ...base, samples: [{ ...row, retryEvidence: [{ ...retry, ...patch }] }] };
    assert.throws(() => baselineStability(changed), /invalid retry evidence/);
  }
});
