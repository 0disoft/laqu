import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createTestClock, createTestRecording } from "../src/testing-entry.js";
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

test("cancelled first attempts exclude cleanup in new and previously recorded journals", async () => {
  async function cancel(cleanup: number) {
    const t = createTestRecording();
    const controller = new AbortController();
    await assert.rejects(
      t.runtime.workflow(
        [
          {
            id: "a",
            title: "a",
            task() {
              t.clock.advance(7);
              controller.abort(new Error("stop"));
              t.clock.advance(cleanup);
            },
          },
        ],
        { recordingKey: "ci", signal: controller.signal },
      ),
      /stop/,
    );
    await t.close();
    const events = t.events();
    assert.deepEqual(
      events.filter((e) => e.type === "attempt.finished").map((e) => [e.outcome, e.elapsedMs]),
      [["cancelled", 7]],
    );
    return events;
  }
  const encode = (events: Awaited<ReturnType<typeof cancel>>) =>
    source(events.map((e) => JSON.stringify(e)).join("\n"));
  const before = await cancel(0),
    after = await cancel(100);
  const verifier = new api.RecordingVerifier();
  const legacy = after.map((original) => {
    const e = structuredClone(original);
    if (e.type === "attempt.finished") e.elapsedMs = e.createdAt = 107;
    if (e.type === "run.finished") e.contentDigest = verifier.digest;
    verifier.seal(e);
    verifier.apply(e);
    return e;
  });
  for (const events of [after, legacy]) {
    const comparison = await api.compareRecordings(encode(before), encode(events));
    assert.equal(comparison.steps.matched[0]?.metrics?.candidate?.firstAttemptMs, 7);
    assert.equal(
      api.evaluateRecordingPolicy(comparison, {
        version: 2,
        rules: [{ workflowKey: "ci", failOnNewFailure: true }],
        attemptPolicy: { maxFirstAttemptIncreasePercent: 10 },
      }).status,
      "pass",
    );
  }
});

test("incremental and preflight decisions retain the validated attempt thresholds", async () => {
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "build", stepId: "a", failOnNewFailure: true }],
    attemptPolicy: { maxFirstAttemptIncreasePercent: 10 },
  };
  const rows: object[] = [];
  const decision = await api.incrementalDecisions(
    source(await run()),
    source(await run(false, "linux", 20)),
    policy,
    async (row) => {
      rows.push(row);
      policy.attemptPolicy.maxFirstAttemptIncreasePercent = 200;
    },
  );
  assert.equal(rows.length, 2);
  for (const row of rows) assert.ok("status" in row && row.status === "regression");
  assert.equal(decision.attemptChecks[0]?.limit, 11);

  const t = createTestRecording();
  await t.runtime.workflow([{ id: "a", title: "a", skip: true, task() {} }], {
    recordingKey: "build",
  });
  await t.close();
  const pending = api.preflightRecordingPolicy(source(t.stderr.text()), policy);
  Reflect.deleteProperty(policy, "attemptPolicy");
  const result = await pending;
  assert.equal(result.ready, false);
  assert.equal(result.missingAttempts.length, 1);
});

test("first-attempt policy allows the exact percentage limit", async () => {
  const baseline = await run(false, "linux", 100);
  for (const duration of [114, 115, 116]) {
    const comparison = await api.compareRecordings(
      source(baseline),
      source(await run(false, "linux", duration)),
    );
    const decision = api.evaluateRecordingPolicy(comparison, {
      version: 2,
      rules: [{ workflowKey: "build", stepId: "a", failOnNewFailure: true }],
      attemptPolicy: { maxFirstAttemptIncreasePercent: 15 },
    });
    assert.equal(decision.attemptChecks.length, 1);
    assert.equal(decision.attemptChecks[0]?.limit, 115);
    assert.equal(decision.status, duration > 115 ? "regression" : "pass");
  }
});

test("policy specificity isolates path, invocation and step regardless of declaration order", async () => {
  async function record(ms: number) {
    const t = createTestRecording();
    const scopes = [
      ["ci", "linux"],
      ["ci", "win"],
      ["local", "linux"],
    ] as const;
    for (const [path, invocationKey] of scopes) {
      await t.runtime.workflow(
        ["a", "b"].map((id) => ({
          id,
          title: id,
          task() {
            t.clock.advance(ms);
          },
        })),
        { recordingKey: "build", workflowPath: [path], invocationKey },
      );
    }
    await t.close();
    return source(t.stderr.text());
  }
  const comparison = await api.compareRecordings(await record(10), await record(20));
  const threshold = (maxIncreaseMs: number) => ({
    workflowKey: "build",
    executionTime: { maxIncreaseMs, maxIncreasePercent: 0 },
  });
  const path = { workflowPath: ["ci"] },
    invocation = { ...path, invocationKey: "linux" };
  const rules = [
    threshold(11),
    { ...path, ...threshold(1) },
    { ...invocation, ...threshold(12) },
    { ...invocation, stepId: "a", ...threshold(2) },
  ];
  for (const ordered of [rules, [...rules].reverse()]) {
    const result = api.explainRecordingPolicy(comparison, { version: 2, rules: ordered });
    assert.equal(result.decision.status, "regression");
    assert.deepEqual(result.decision.issues, []);
    assert.equal(result.checks.length, 6);
    for (const [pathName, invocationKey, stepId, limit, status] of [
      ["ci", "linux", "a", 2, "regression"],
      ["ci", "linux", "b", 12, "pass"],
      ["ci", "win", "a", 1, "regression"],
      ["ci", "win", "b", 1, "regression"],
      ["local", "linux", "a", 11, "pass"],
      ["local", "linux", "b", 11, "pass"],
    ] as const) {
      const check = result.checks.find(
        (c) =>
          c.workflowPath?.[0] === pathName &&
          c.invocationKey === invocationKey &&
          c.stepId === stepId,
      );
      assert.ok(check?.check === "execution-time");
      assert.equal(check.maxIncreaseMs, limit);
      assert.equal(
        check.rule,
        ordered.findIndex((r) => r.executionTime.maxIncreaseMs === limit) + 1,
      );
      assert.equal(check.status, status);
    }
    assert.equal(result.decision.violations.length, 3);
  }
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

test("message deltas restore sampled direct progress before the task finishes", async () => {
  for (const detail of ["balanced", "lifecycle"] as const) {
    const t = createTestRecording({ recording: { detail, minRatioChange: 0.9 } });
    const task = t.runtime.createTask("copy", { total: 100 });
    task.advance(10);
    task.setMessage("sent");
    task.succeed();
    await t.close();
    const updates = [];
    for await (const { event, projection } of api.readEventRecords(source(t.stderr.text()))) {
      if (event.type !== "task.updated") continue;
      assert.ok(projection?.type === "task");
      const { message, progress, ownProgress } = projection.task;
      assert.ok(progress.kind === "ratio" && ownProgress.kind === "determinate");
      updates.push([message, progress.ratio, ownProgress.ratio, ownProgress.current]);
    }
    assert.deepEqual(updates, [["sent", 0.1, 0.1, 10]]);
  }
});

test("balanced recording measures time and ratio from the last emitted update", async () => {
  const t = createTestRecording({
    recording: { detail: "balanced", minIntervalMs: 80, minRatioChange: 0.25 },
  });
  const task = t.runtime.createTask("copy", { total: 16 });
  t.clock.advance(79);
  task.setCompleted(1);
  t.clock.advance(1);
  task.setCompleted(2);
  t.clock.advance(10);
  task.setCompleted(5);
  task.setCompleted(6);
  task.setCompleted(3);
  task.setCompleted(2);
  t.clock.advance(79);
  task.setCompleted(3);
  t.clock.advance(1);
  task.setCompleted(4);
  task.setRatio(0.25);
  task.setIndeterminate();
  task.setRatio(0.5);
  task.setRatio(0.5625);
  task.succeed();
  await t.close();

  const events = t.events();
  const updates = events
    .filter((e) => e.type === "task.updated")
    .map((e) => {
      const p = e.changes.ownProgress;
      assert.ok(p);
      return [e.elapsedMs, p.kind, "ratio" in p ? p.ratio : null];
    });
  assert.deepEqual(updates, [
    [80, "determinate", 0.125],
    [90, "determinate", 0.375],
    [90, "determinate", 0.125],
    [170, "determinate", 0.25],
    [170, "ratio", 0.25],
    [170, "indeterminate", null],
    [170, "ratio", 0.5],
  ]);
  const end = events.find((e) => e.type === "task.finished");
  assert.deepEqual(end?.task.ownProgress, { kind: "ratio", ratio: 0.5625, overrun: false });
});

test("recording detail preserves the terminal snapshot and messages", async () => {
  for (const detail of ["full", "balanced", "lifecycle"] as const) {
    const t = createTestRecording({ recording: { detail } });
    const job = t.runtime.createTask("copy", { total: 1000 });
    for (let i = 0; i < 1000; i++) job.advance(1);
    job.setMessage("done");
    job.succeed();
    await t.close();
    const events = t.events();
    const count = events.filter((e) => e.type === "task.updated").length;
    assert.ok(
      detail === "full"
        ? count === 1001
        : detail === "balanced"
          ? count > 50 && count < 105
          : count === 1,
    );
    const end = events.find((e) => e.type === "task.finished");
    assert.equal(end?.task.message, "done");
    assert.equal(end?.task.ownProgress.kind, "determinate");
    assert.equal(
      (await api.inspectRecording(source(t.stderr.text()))).recording?.detail ?? "full",
      detail,
    );
  }
  assert.throws(() =>
    createTestRecording({ recording: { detail: "balanced", minIntervalMs: -1 } }),
  );
});

import { mkdtemp, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { publish, withSpool } from "../src/artifacts.js";
test("merged headers follow causal order independent of input order and deduplicate as one sample", async () => {
  async function producer(producerId: string, start: number) {
    const t = createTestRecording({
      clock: createTestClock(start),
      recordingManifest: {
        runId: "same",
        producerId,
        producers: ["a", "z"],
        ...(producerId === "a" && { causes: [{ producerId: "z", sequence: 2 }] }),
      },
    });
    t.runtime.log(producerId);
    await t.close();
    return () => source(t.stderr.text());
  }
  const first = await producer("z", 100),
    second = await producer("a", 500);
  const merged = await api.mergeRecordings([first, second]);
  const reversed = [];
  for await (const event of api.mergeRecordingStreams([second, first])) reversed.push(event);
  assert.equal(reversed[0]?.createdAt, 100);
  assert.equal(reversed[1]?.origin?.producerId, "z");
  assert.deepEqual(reversed, merged);
  const baseline = await api.createRecordingTimingBaseline(
    [merged, reversed].map((events) => source(events.map((e) => JSON.stringify(e)).join("\n"))),
    { profile: "ci" },
  );
  assert.equal(baseline.recordingCount, 1);
  assert.equal(baseline.duplicatesIgnored, 1);
});

test("portable publication is exclusive and one-shot inputs are bounded", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-file-"));
  try {
    const path = join(dir, "out");
    await withSpool(source("abc"), 3, async (p) => publish(path, [await readFile(p)], true));
    const reads = t.mock.method(fs, "createReadStream");
    syncBuiltinESMExports();
    try {
      await assert.rejects(publish(path, ["new"], true), /EEXIST/);
      assert.equal(reads.mock.callCount(), 0);
    } finally {
      reads.mock.restore();
      syncBuiltinESMExports();
    }
    await assert.rejects(
      withSpool(source("abc"), 2, async () => {}),
      /limit/,
    );
    assert.equal(await readFile(path, "utf8"), "abc");
    assert.deepEqual(await readdir(dir), ["out"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import { inspectIndex, writeIndex, seekInput } from "../src/seek.js";
test("streamed indexes cross pages, detect staleness and rebuild", async () => {
  const d = await mkdtemp(join(tmpdir(), "laqu-index-"));
  try {
    const t = createTestRecording();
    for (let i = 0; i < 300; i++) t.runtime.log("msg" + i);
    await t.close();
    const path = join(d, "run"),
      text = t.stderr.text();
    await writeFile(path, text);
    await writeIndex(path, 1, 1000000);
    assert.equal((await inspectIndex(path)).status, "valid");
    for (const end of [126, 127, 128, 134]) {
      const target = { field: "sequence" as const, value: 125, end };
      assert.deepEqual(
        await seekInput(path, source("bad"), target).toArray(),
        await seekInput(undefined, source(text), target).toArray(),
      );
    }
    await writeFile(path, text + "\n");
    assert.equal((await inspectIndex(path)).status, "stale");
    await writeIndex(path, 2, 1000000, true);
    assert.equal((await inspectIndex(path)).status, "valid");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("timing trends keep provenance and distinguish incomplete windows", async () => {
  const rows = [];
  for (const duration of [1, 3, 5, 7]) rows.push(source(await run(false, "linux", duration)));
  const b = await api.createRecordingTimingBaseline(rows, { profile: "ci" });
  assert.equal(api.baselineSamples(b)[0]?.startedAt, 0);
  assert.equal(api.timingTrend(b, "build", "a", 2)[0]?.deltaMs, 4);
  assert.equal(api.timingTrend(b, "build", "a", 3)[0]?.trend, "insufficient");
});

test("concurrency estimates wait for every branch and stop at the critical path", async () => {
  const t = createTestRecording();
  const step = (id: string, ms: number, dependsOn: string[] = []) => ({
    id,
    title: id,
    dependsOn,
    task() {
      t.clock.advance(ms);
    },
  });
  await t.runtime.workflow(
    [
      step("join", 5, ["left", "right", "long"]),
      step("left", 6, ["start"]),
      step("right", 6, ["start"]),
      step("long", 9, ["start"]),
      step("start", 4),
    ],
    { recordingKey: "pipeline", concurrency: 1 },
  );
  await t.close();
  const [plan] = await api.simulateConcurrency(source(t.stderr.text()), [1, 2, 3, 8]);
  assert.ok(plan?.available);
  // At two slots both 6 ms branches finish at t=10, then the 9 ms branch runs.
  // At three or more slots the longest branch runs from t=4 to t=13.
  assert.deepEqual(
    plan.estimates.map((e) => [e.concurrency, e.elapsedMs]),
    [
      [1, 30],
      [2, 24],
      [3, 18],
      [8, 18],
    ],
  );
  const failed = await run(true);
  const [incomplete] = await api.simulateConcurrency(source(failed), [2]);
  assert.equal(incomplete?.available, false);
  assert.ok(incomplete && !("estimates" in incomplete));
  await assert.rejects(
    api.simulateConcurrency(source(failed.trim().split("\n").slice(0, -1).join("\n")), [2]),
    /complete verified evidence required/,
  );
});

test("simulation uses the validated levels even when the caller reuses the array", async () => {
  const text = await run();
  const levels = [2, 1, 2];
  const pending = api.simulateConcurrency(source(text), levels);
  levels.splice(0, levels.length, 0);
  const [result] = await pending;
  assert.ok(result?.available);
  assert.deepEqual(
    result.estimates.map((estimate) => estimate.concurrency),
    [2, 1],
  );

  const sparse: number[] = [];
  sparse[1] = 2;
  const input = source(text);
  await assert.rejects(
    api.simulateConcurrency(input, sparse),
    /positive concurrency levels required/,
  );
  assert.equal(input.readableDidRead, false);
});

test("simulation includes retry occupancy without counting queue twice", async () => {
  async function trial() {
    const t = createTestRecording();
    await t.runtime.workflow(
      ["a", "b"].map((id) => ({
        id,
        title: id,
        retry: 1,
        task: ({ attempt }: { attempt: number }) => {
          t.clock.advance(10);
          if (id === "a" && attempt === 1) throw new Error("retry");
        },
      })),
      { recordingKey: "w" },
    );
    await t.close();
    return source(t.stderr.text());
  }
  const [result] = await api.simulateConcurrency(await trial(), [1, 2]);
  assert.ok(result?.available);
  assert.deepEqual(
    result.estimates.map((s) => s.elapsedMs),
    [30, 20],
  );
  assert.equal((await api.retryCost(await trial())).recoveryRate, 1);
  const b = await api.createRecordingTimingBaseline([await trial(), await trial()], {
    profile: "ci",
  });
  assert.ok(api.baselineStability(b).steps.some((s) => s.repeatedRetries));
});

import { exportTraceBatches, traceJson, type TraceSpan } from "../src/export-entry.js";
test("OTLP batches honor exact UTF-8 byte limits without losing or duplicating spans", async () => {
  const t = createTestRecording();
  for (const message of ["\uD55C\uAE00", "second", "third"]) t.runtime.log(message);
  await t.close();
  const text = t.stderr.text();
  let json = "";
  for await (const chunk of traceJson(source(text), { logs: true })) json += chunk;
  const reference = JSON.parse(json);
  const expected: TraceSpan[] = reference.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(expected.length, 4);
  assert.equal(new Set(expected.map((s) => s.spanId)).size, 4);
  const compact = JSON.stringify(reference);
  const limit = Buffer.byteLength(compact);
  assert.ok(limit > compact.length);
  async function batches(maxBytes: number) {
    const groups: TraceSpan[][] = [];
    for await (const request of exportTraceBatches(source(text), { logs: true, maxBytes })) {
      assert.ok(Buffer.byteLength(JSON.stringify(request)) <= maxBytes);
      const spans = request.resourceSpans[0]!.scopeSpans[0]!.spans;
      assert.ok(spans.length > 0);
      groups.push(spans);
    }
    return groups;
  }
  assert.deepEqual(await batches(limit), [expected]);
  const split = await batches(limit - 1);
  assert.deepEqual(
    split.map((group) => group.length),
    [3, 1],
  );
  assert.deepEqual(split.flat(), expected);
  const largest = Math.max(
    ...expected.map((span) => {
      const single = structuredClone(reference);
      single.resourceSpans[0].scopeSpans[0].spans = [span];
      return Buffer.byteLength(JSON.stringify(single));
    }),
  );
  assert.deepEqual((await batches(largest)).flat(), expected);
  await assert.rejects(batches(largest - 1), /single span exceeds byte limit/);
});

test("OTLP request limits and merged origin survive export", async () => {
  const text = await run();
  const merged = (await api.mergeRecordings([() => source(text)]))
    .map((e) => JSON.stringify(e))
    .join("\n");
  let count = 0;
  for await (const b of exportTraceBatches(source(merged), { maxSpans: 2, maxBytes: 2000 })) {
    assert.ok(Buffer.byteLength(JSON.stringify(b)) <= 2000);
    const spans = b.resourceSpans[0]!.scopeSpans[0]!.spans;
    assert.ok(spans.length <= 2);
    assert.ok(spans.every((s) => s.attributes.some((a) => a.key === "laqu.timeline")));
    count += spans.length;
  }
  assert.equal(count, 8);
  await assert.rejects(exportTraceBatches(source(text), { maxBytes: 1 }).next(), /span exceeds/);
});

test("suite uses the same selected sections for both inputs and the final report", async () => {
  const text = await run();
  const include: ("comparison" | "coverage" | "criticalPath")[] = ["comparison"];
  const first = api.analyzeRecordingSuite({
    baseline: source(text),
    candidate: source(text),
    include,
  });
  include.splice(0, 1, "coverage", "criticalPath");
  const second = api.analyzeRecordingSuite({
    baseline: source(text),
    candidate: source(text),
    include,
  });
  include.length = 0;
  const comparison = await first;
  assert.ok(comparison.comparison);
  assert.ok(!("coverage" in comparison));
  assert.ok(!("criticalPath" in comparison));
  const details = await second;
  assert.ok(!("comparison" in details));
  assert.ok(details.coverage?.baseline);
  assert.deepEqual(details.coverage.candidate, details.coverage.baseline);
  assert.deepEqual(
    details.criticalPath,
    await api.compareCriticalPaths(source(text), source(text)),
  );
});

test("suite consumes each input once and preserves decisions and provenance", async () => {
  const a = await run(),
    b = await run(false, "linux", 20);
  let opens = 0;
  function once(text: string) {
    return {
      [Symbol.asyncIterator]() {
        opens++;
        return source(text)[Symbol.asyncIterator]();
      },
    };
  }
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "build", executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 5 } }],
  };
  const report = await api.analyzeRecordingSuite({ baseline: once(a), candidate: once(b), policy });
  assert.equal(opens, 2);
  assert.deepEqual(report.criticalPath, await api.compareCriticalPaths(source(a), source(b)));
  assert.deepEqual(
    report.explanation?.decision,
    api.evaluateRecordingPolicy(await api.compareRecordings(source(a), source(b)), policy),
  );
  assert.equal(report.explanation?.decision.status, "regression");
  assert.equal(report.provenance.policyDigest?.length, 64);
  assert.match(api.formatRecordingSuite(report), /Laqu CI report/);
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("report CLI gates identical recordings against historical samples and rejects insufficient evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-report-gate-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    await writeFile(join(dir, "current"), await run(false, "linux", 30));
    await writeFile(
      join(dir, "policy"),
      JSON.stringify({
        version: 2,
        rules: [
          {
            workflowKey: "build",
            stepId: "a",
            executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 5 },
          },
        ],
      }),
    );
    const history = [];
    for (const duration of [8, 9, 10, 11, 12]) history.push(await run(false, "linux", duration));
    for (const count of [4, 5]) {
      const baseline = await api.createRecordingTimingBaseline(
        history.slice(0, count).map(source),
        { profile: "ci" },
      );
      await writeFile(join(dir, "base" + count), JSON.stringify(baseline));
    }
    function report(code: number, ...options: string[]) {
      const result = spawnSync(
        process.execPath,
        [cli, "report", "current", "current", "--policy", "policy", ...options],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(result.status, code, result.stderr);
      if (code === 2) assert.match(result.stderr, /indeterminate comparison/);
      return JSON.parse(result.stdout);
    }
    const direct = report(0);
    assert.equal(direct.explanation.decision.status, "pass");
    assert.equal(direct.explanation.checks[0].baseline, 30);
    const historical = report(1, "--timing-baseline", "base5", "--profile", "ci");
    assert.equal(historical.provenance.sampleCount, 5);
    assert.equal(historical.explanation.decision.status, "regression");
    assert.deepEqual(
      historical.explanation.decision.violations.map(
        (v: { stepId: string; baseline: number; candidate: number }) => [
          v.stepId,
          v.baseline,
          v.candidate,
        ],
      ),
      [["a", 10, 30]],
    );
    for (const [file, profile, reason] of [
      ["base4", "ci", "insufficient-timing-samples"],
      ["base5", "other", "timing-baseline-profile-mismatch"],
    ] as const) {
      const blocked = report(2, "--timing-baseline", file, "--profile", profile);
      assert.equal(blocked.explanation.decision.status, "indeterminate");
      assert.equal(blocked.explanation.decision.issues[0].reason, reason);
      assert.equal(blocked.explanation.checks[0].status, "blocked");
      assert.deepEqual(blocked.explanation.decision.violations, []);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("report CLI, bounded spooling, index and baseline commands", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-suite-"));
  try {
    const text = await run(),
      cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const write = (n: string, s: string) => writeFile(join(dir, n), s);
    function execute(args: string, status = 0, input = "") {
      const r = spawnSync(process.execPath, [cli, ...args.split(" ")], {
        cwd: dir,
        encoding: "utf8",
        input,
      });
      assert.equal(r.status, status, args + " " + r.stderr);
      return r.stdout;
    }
    await write("a", text);
    await write("b", await run(false, "linux", 30));
    await write(
      "p",
      JSON.stringify({
        version: 2,
        rules: [
          {
            workflowKey: "build",
            invocationKey: "linux",
            executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 5 },
          },
        ],
      }),
    );
    execute("merge - --spool --max-spool-bytes 1000000 --copy-output --output merged", 0, text);
    execute("merge - --spool --max-spool-bytes 10 --output rejected", 2, text);
    execute("index merged --interval 2");
    assert.equal(JSON.parse(execute("index inspect merged")).status, "valid");
    execute("index rebuild merged");
    execute("baseline create a --profile ci --max-baseline-bytes 10 --output large", 2);
    const command = "baseline create --v2 a --profile ci::release";
    const stdout = execute(command);
    assert.equal(JSON.parse(stdout).profile, "ci::release");
    assert.ok(stdout.includes("\\u003a\\u003a"));
    const bytes = Buffer.byteLength(stdout);
    assert.equal(execute(command + " --max-baseline-bytes " + bytes), stdout);
    assert.equal(execute(command + " --max-baseline-bytes " + (bytes - 1), 2), "");
    execute(command + " --max-baseline-bytes " + (bytes - 1) + " --output unescaped");
    assert.deepEqual(
      JSON.parse(await readFile(join(dir, "unescaped"), "utf8")),
      JSON.parse(stdout),
    );
    execute("baseline create a --profile ci --output initial");
    const update = "baseline update --baseline initial --window 3";
    for (const [files, duplicates] of [
      ["b b", 1],
      ["b a b a", 3],
    ] as const) {
      const updated = JSON.parse(execute(update + " " + files));
      assert.equal(updated.duplicatesIgnored, duplicates);
      assert.deepEqual(
        updated,
        JSON.parse(execute("baseline create --v2 --profile ci a " + files)),
      );
    }
    execute("baseline update --baseline initial --window 1 b b --output rolling");
    const rolling = JSON.parse(execute("baseline inspect rolling --quality"));
    assert.equal(rolling.recordingCount, 1);
    assert.equal(rolling.duplicatesIgnored, 1);
    execute("baseline create a b --profile ci --output base");
    assert.equal(JSON.parse(execute("baseline samples base")).length, 2);
    assert.equal(
      JSON.parse(execute("baseline trend base --workflow build --step a --window 1"))[0].deltaMs,
      20,
    );
    execute("baseline stability base");
    execute("analyze a --simulate-concurrency 1,2");
    execute("analyze a --retry-cost");
    execute("policy validate p --recording a --require-complete-coverage");
    execute("report a b --policy p --format markdown --output report.md", 1);
    assert.match(await readFile(join(dir, "report.md"), "utf8"), /regression/);
    assert.equal(JSON.parse(execute("report a -", 0, text)).integrity.candidate, "verified");
    assert.ok((await readdir(dir)).every((n) => n !== "large" && n !== "rejected"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("balanced recording keeps each one-percent change in both directions", async () => {
  for (const mode of ["completed", "ratio"]) {
    const t = createTestRecording({ recording: { detail: "balanced" } });
    const task = t.runtime.createTask("copy", { total: 100 });
    const expected: number[] = [];
    for (let i = 1; i <= 200; i++) {
      const n = i <= 100 ? i : 200 - i;
      if (mode === "completed") task.setCompleted(n);
      else {
        if (i === 3) task.setRatio(0.029999999999999995);
        task.setRatio(n / 100);
      }
      expected.push(n / 100);
    }
    task.succeed();
    await t.close();
    const updates = t
      .events()
      .filter((e) => e.type === "task.updated")
      .map((e) => {
        const p = e.changes.ownProgress;
        assert.ok(p && "ratio" in p);
        return p.ratio;
      });
    assert.deepEqual(updates, expected);
  }
});

test("balanced recording keeps the last emission time across unchanged updates", async () => {
  for (const repeat of ["progress", "message"]) {
    const t = createTestRecording({ recording: { detail: "balanced" } });
    const task = t.runtime.createTask("copy", { total: 1000 });
    task.setMessage("start");
    t.clock.advance(100);
    if (repeat === "progress") task.setCompleted(0);
    else task.setMessage("start");
    t.clock.advance(1);
    task.setCompleted(1);
    task.succeed();
    await t.close();
    const updates = t.events().filter((e) => e.type === "task.updated");
    assert.deepEqual(
      updates.map((e) => e.elapsedMs),
      [0, 101],
    );
    const progress = updates[1]?.changes.ownProgress;
    assert.ok(progress?.kind === "determinate");
    assert.equal(progress.ratio, 0.001);
  }
});

test("balanced recording skips subthreshold changes rounded up to the limit", async () => {
  const t = createTestRecording({ recording: { detail: "balanced", minRatioChange: 0.5 } });
  const task = t.runtime.createTask("copy");
  task.setRatio(1e-17);
  task.setRatio(0.5);
  task.setRatio(0.51);
  task.succeed();
  await t.close();
  const ratios = t
    .events()
    .filter((e) => e.type === "task.updated")
    .map((e) => {
      const progress = e.changes.ownProgress;
      assert.ok(progress?.kind === "ratio");
      return progress.ratio;
    });
  assert.deepEqual(ratios, [1e-17, 0.51]);
});
