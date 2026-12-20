import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTestRecording } from "../src/testing-entry.js";
import * as api from "../src/events-entry.js";
const source = (text: string) => Readable.from([text]);
async function sample(ms = 10, runId = "r") {
  const t = createTestRecording({
    recordingManifest: { runId, producerId: "p", producers: ["p"] },
  });
  for (const invocationKey of ["linux", "win"])
    await t.runtime.workflow(
      ["build", "test"].map((id) => ({
        id,
        title: id,
        task() {
          t.clock.advance(id === "build" ? ms : 5);
        },
      })),
      { recordingKey: "ci", invocationKey },
    );
  await t.close();
  return t.stderr.text();
}
function cli(args: string[], input = "", status = 0) {
  const r = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
    { input, encoding: "utf8" },
  );
  assert.equal(r.status, status, r.stderr);
  return r.stdout;
}
test("report details distinguish invocation keys", async () => {
  const report = await api.analyzeRecordingSuite({
    baseline: source(await sample()),
    candidate: source(await sample(20)),
    include: ["comparison"],
  });
  const text = api.formatRecordingSuite(report, "text", "full");
  assert.match(text, /ci \/ linux \/ build/);
  assert.match(text, /ci \/ win \/ test/);
  assert.match(cli(["report", "--help"]), /--include/);
  cli(["report", "a", "b", "--include", "bad"], "", 2);
});
test("combined analysis reads once and matches independent calculations", async () => {
  const text = await sample();
  let reads = 0;
  const r = await api.analyzeRecording(
    {
      async *[Symbol.asyncIterator]() {
        assert.equal(++reads, 1);
        yield text;
      },
    },
    { concurrency: [1, 2] },
  );
  assert.equal(reads, 1);
  assert.deepEqual(r.criticalPath, await api.criticalPaths(source(text)));
  assert.deepEqual(r.retryCost, await api.retryCost(source(text)));
  assert.deepEqual(r.simulation, await api.simulateConcurrency(source(text), [1, 2]));
  assert.equal(r.parallelism?.length, 2);
  const result = JSON.parse(cli(["analyze", "-", "--include", "retry-cost,coverage"], text));
  assert.equal(result.coverage.observed, 4);
  assert.ok(!("criticalPath" in result));
});
test("independent budgets reject required evidence loss and label optional profiles", async () => {
  const text = await sample();
  for (const limits of [{ maxPlans: 1 }, { maxDeclaredSteps: 3 }, { maxAnalysisBytes: 1 }])
    await assert.rejects(api.analyzeRecording(source(text), { limits }), /analysis exceeded/);
  const r = await api.analyzeRecording(source(text), { limits: { maxProfileSteps: 3 } });
  assert.equal(r.resourceUsage?.declaredSteps, 4);
  assert.equal(r.resourceUsage?.analysisStatus["criticalPath"]?.reason, "profile-step-limit");
  assert.equal(r.criticalPath, null);
  assert.equal(r.retryCost?.complete, true);
  const suite = await api.analyzeRecordingSuite({
    baseline: source(text),
    candidate: source(text),
    limits: { maxStepTasks: 1 },
    resourceUsage: true,
  });
  assert.equal(suite.resourceUsage?.candidate.analysisStatus["retryCost"]?.status, "partial");
  assert.equal(suite.resourceUsage?.candidate.analysisStatus["criticalPath"]?.status, "complete");
  assert.equal(JSON.parse(cli(["analyze", "-", "--resource-usage"], text)).resourceUsage.plans, 2);
});
import { getOutputStats } from "../src/index.js";
test("journal diagnostics count bytes without changing recorded events", async () => {
  const t = createTestRecording({ outputStats: true, recording: { detail: "lifecycle" } });
  const task = t.runtime.createTask("build");
  task.advance(1);
  task.advance(1);
  task.succeed();
  await t.close();
  const stats = getOutputStats(t.runtime);
  assert.ok(stats);
  assert.equal(stats.progressUpdates, 2);
  assert.equal(stats.skippedProgress, 2);
  assert.equal(stats.recordedEvents, t.events().length);
  assert.equal(
    Object.values(stats.eventBytes).reduce((a, b) => a + b, 0),
    Buffer.byteLength(t.stderr.text()),
  );
  assert.equal(stats.pendingBytes, 0);
  const off = createTestRecording();
  await off.close();
  assert.equal(getOutputStats(off.runtime), undefined);
});
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeIndex, seekInput, type SeekInfo } from "../src/seek.js";
test("paged seek visits only consumed pages and verifies cross-page ranges", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-pages-"));
  try {
    const t = createTestRecording();
    for (let i = 0; i < 400; i++) t.runtime.log("row" + i);
    await t.close();
    const path = join(dir, "run"),
      text = t.stderr.text();
    await writeFile(path, text);
    await writeIndex(path, 1, 1000000);
    for (const end of [20, 127, 128, 129, 134, 256, 400]) {
      const target = { field: "sequence" as const, value: 10, end };
      const info: SeekInfo = { format: "", pages: 0, offset: 0, restored: 0, reason: null };
      assert.deepEqual(
        await seekInput(path, source("bad"), target, undefined, info).toArray(),
        await seekInput(undefined, source(text), target).toArray(),
      );
      assert.equal(info.pages, Math.ceil(end / 128));
      assert.equal(info.format, "LQ3");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("policy coverage and diff use actual selector priority on identical evidence", async () => {
  const text = await sample(),
    candidate = await sample(20);
  const old = { version: 2 as const, rules: [{ workflowKey: "ci", failOnNewFailure: true }] };
  const next = {
    version: 2 as const,
    rules: [
      ...old.rules,
      {
        workflowKey: "ci",
        stepId: "build",
        executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 5 },
      },
    ],
  };
  const coverage = await api.recordingPolicyCoverage(source(text), next);
  assert.deepEqual(coverage.steps[0]?.shadowed, [1]);
  assert.equal(coverage.steps[0]?.rule, 2);
  const report = await api.compareRecordings(source(text), source(candidate));
  const diff = api.diffRecordingPolicies(report, old, next);
  assert.deepEqual(diff.before, api.evaluateRecordingPolicy(report, old));
  assert.deepEqual(diff.after, api.evaluateRecordingPolicy(report, next));
  assert.equal(diff.steps.filter((s) => s.changed).length, 2);
  assert.equal(diff.after.status, "regression");
});
test("windowed baselines preserve order, duplicate counts and conflicts after eviction", async () => {
  const a = await sample(11, "a"),
    b = await sample(22, "b"),
    c = await sample(33, "c");
  const inputs = [a, b, c, a, c];
  const result = await api.createRecordingTimingBaseline(inputs.map(source), {
    profile: "ci",
    window: 2,
  });
  const expected = await api.createRecordingTimingBaseline([b, c].map(source), { profile: "ci" });
  assert.deepEqual(result, { ...expected, duplicatesIgnored: 2 });
  assert.equal(api.baselineOverview([result, expected]).length, 2);
  await assert.rejects(
    api.createRecordingTimingBaseline([a, b, await sample(12, "a")].map(source), {
      profile: "ci",
      window: 1,
    }),
    /conflicting sample/,
  );
  const dir = await mkdtemp(join(tmpdir(), "laqu-base-"));
  try {
    const path = join(dir, "base");
    await writeFile(
      path,
      cli(["baseline", "create", "--v2", "--window", "1", "--profile", "ci", "-"], a),
    );
    assert.equal(JSON.parse(cli(["baseline", "overview", path]))[0].recordingCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("simulation recalculates queues and critical paths without changing base estimates", async () => {
  const text = await sample();
  const [r] = await api.recommendConcurrency(source(text), [4, 2, 1]);
  assert.ok(r?.available);
  assert.equal(r.recommended, 2);
  assert.equal(r.estimates[1]?.savedMs, 5);
  const [s] = await api.simulateStepReduction(source(text), {
    stepId: "build",
    reducePercent: 80,
    concurrency: 2,
  });
  assert.ok(s?.available);
  assert.equal(s.savedMs, 5);
  assert.equal(s.pathChanged, true);
  assert.deepEqual(s.after.criticalPath, ["test"]);
  assert.equal(
    JSON.parse(
      cli(
        ["analyze", "-", "--what-if-step", "build", "--reduce-percent", "50", "--concurrency", "1"],
        text,
      ),
    )[0].after.elapsedMs,
    10,
  );
  assert.equal(
    JSON.parse(
      cli(["analyze", "-", "--simulate-concurrency", "1,2,4", "--recommend-concurrency"], text),
    )[0].recommended,
    2,
  );
});
test("diagnosis ranks scoped policy changes and reuses each stream", async () => {
  const before = await sample(),
    after = await sample(30);
  const policy = {
    version: 2 as const,
    rules: [
      {
        workflowKey: "ci",
        stepId: "build",
        executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 1 },
      },
    ],
  };
  let reads = 0;
  const once = (text: string) => ({
    async *[Symbol.asyncIterator]() {
      reads++;
      yield text;
    },
  });
  const r = await api.analyzeRecordingSuite({
    baseline: once(before),
    candidate: once(after),
    policy,
    diagnose: true,
    top: 1,
    include: [],
  });
  assert.equal(reads, 2);
  assert.ok(r.diagnosis?.evidenceComplete);
  assert.equal(r.diagnosis.changes.length, 1);
  assert.equal(r.diagnosis.changes[0]?.executionMs, 20);
  assert.equal(r.explanation?.decision.status, "regression");
  assert.match(api.formatRecordingSuite(r, "text"), /ci \/ linux \/ build/);
  assert.ok(r.diagnosis.simulations?.[0]?.available);
  const dir = await mkdtemp(join(tmpdir(), "laqu-report-"));
  try {
    const a = join(dir, "a"),
      b = join(dir, "b"),
      p = join(dir, "policy");
    await writeFile(a, before);
    await writeFile(b, after);
    await writeFile(p, JSON.stringify(policy));
    const args = ["report", a, b, "--policy", p, "--diagnose", "--top", "1"];
    assert.equal(JSON.parse(cli(args, "", 1)).diagnosis.changes.length, 1);
    assert.match(cli([...args, "--format", "markdown"], "", 1), /Measured changes/);
    cli([...args, "--top", "0"], "", 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("CLI shares retention limits across analysis and report and checks policy differences", async () => {
  const a = await sample(),
    b = await sample(40);
  const analysis = JSON.parse(
    cli(["analyze", "-", "--include", "coverage", "--max-step-tasks", "1", "--resource-usage"], a),
  );
  assert.equal(analysis.coverage.workflow, "partial");
  const dir = await mkdtemp(join(tmpdir(), "laqu-policies-"));
  try {
    const left = join(dir, "before"),
      right = join(dir, "after"),
      p = join(dir, "old"),
      q = join(dir, "new");
    await writeFile(left, a);
    await writeFile(right, b);
    await writeFile(
      p,
      JSON.stringify({ version: 2, rules: [{ workflowKey: "ci", failOnNewFailure: true }] }),
    );
    await writeFile(
      q,
      JSON.stringify({
        version: 2,
        rules: [{ workflowKey: "ci", executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 5 } }],
      }),
    );
    assert.equal(JSON.parse(cli(["policy", "coverage", p, "--recording", left])).steps.length, 4);
    const diff = JSON.parse(
      cli(["policy", "diff", p, q, "--baseline", left, "--candidate", right]),
    );
    assert.equal(diff.before.status, "pass");
    assert.equal(diff.after.status, "regression");
    const args = [
      "report",
      left,
      right,
      "--include",
      "comparison",
      "--detail",
      "full",
      "--format",
      "text",
    ];
    assert.match(cli(args), /win \/ build/);
    cli([...args, "--max-plans", "1"], "", 2);
    cli(["report", left, right, "--diagnose", "--top", "0"], "", 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("limited diagnostics distinguish missing profiles from unchanged paths", async () => {
  const text = await sample();
  const r = await api.analyzeRecordingSuite({
    baseline: source(text),
    candidate: source(text),
    diagnose: true,
    limits: { maxProfileSteps: 1 },
  });
  assert.equal(r.diagnosis?.evidenceComplete, false);
  assert.equal(r.diagnosis?.pathChanges, null);
  const p = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "view",
      "-",
      "--plain",
      "--from-sequence",
      "1",
      "--seek-info",
    ],
    { input: text, encoding: "utf8" },
  );
  assert.equal(p.status, 0);
  assert.match(p.stderr, /"reason":"stdin"/);
  assert.equal(p.stdout, "");
});
import { EventEmitter } from "node:events";
import { createLaqu } from "../src/index.js";
test("output diagnostics observe a blocked status stream and settle on drain", async () => {
  class Sink extends EventEmitter {
    writes = 0;
    write() {
      return ++this.writes !== 1;
    }
  }
  const sink = new Sink();
  const runtime = createLaqu({ format: "ndjson", env: {}, stderr: sink, outputStats: true });
  runtime.log("first");
  const flushed = runtime.flush();
  try {
    assert.equal(getOutputStats(runtime)?.drainCount, 1);
  } finally {
    sink.emit("drain");
    await flushed;
    await runtime.close();
  }
  const stats = getOutputStats(runtime);
  assert.ok(stats);
  assert.equal(stats.pendingFrames, 0);
  assert.ok(stats.drainWaitMs >= 0);
});

test("policy diff cannot pass a step when an unmatched rule blocks attempt checks", async () => {
  const report = await api.compareRecordings(source(await sample()), source(await sample(20)));
  const before = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", stepId: "build", failOnNewFailure: true }],
    attemptPolicy: { maxFirstAttemptIncreasePercent: 10 },
  };
  const diff = api.diffRecordingPolicies(report, before, {
    ...before,
    rules: [...before.rules, { workflowKey: "missing", failOnNewFailure: true }],
  });
  assert.equal(diff.after.status, "indeterminate");
  assert.deepEqual(diff.after.attemptChecks, []);
  const builds = diff.steps.filter((s) => s.stepId === "build");
  assert.equal(builds.length, 2);
  for (const step of builds) {
    assert.equal(step.before.status, "regression");
    assert.equal(step.after.status, "indeterminate");
  }
  assert.equal(diff.steps.find((s) => s.stepId === "test")?.after.status, "unselected");
});

test("concurrency recommendation includes the exact 15 percent boundary", async () => {
  for (const extra of [14, 15, 16]) {
    const t = createTestRecording();
    await t.runtime.workflow(
      ["build", "test"].map((id) => ({
        id,
        title: id,
        task() {
          t.clock.advance(id === "build" ? 100 : extra);
        },
      })),
      { recordingKey: "ci" },
    );
    await t.close();
    const [row] = await api.recommendConcurrency(source(t.stderr.text()), [2, 1], 15);
    assert.ok(row?.available);
    assert.deepEqual(
      row.estimates.map((e) => e.elapsedMs),
      [100 + extra, 100],
    );
    assert.equal(row.recommended, extra <= 15 ? 1 : 2);
  }
});

test("policy evaluation rejects a missing path segment before matching steps", async () => {
  const text = await sample();
  const report = await api.compareRecordings(source(text), source(text));
  const workflowPath: string[] = [];
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", workflowPath, failOnNewFailure: true }],
  };
  assert.equal(api.evaluateRecordingPolicy(report, policy).status, "pass");
  workflowPath.length = 1;
  assert.throws(() => api.evaluateRecordingPolicy(report, policy), {
    message: "policy.rules[0].workflowPath must be a non-empty string",
  });
});

test("step reduction releases simultaneous completions before scheduling queued work", async () => {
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
    [step("a", 100), step("b", 10), step("c", 10, ["b"]), step("d", 10, ["b"]), step("e", 100)],
    { recordingKey: "ci", concurrency: 1 },
  );
  await t.close();
  const [result] = await api.simulateStepReduction(source(t.stderr.text()), {
    stepId: "a",
    reducePercent: 90,
    concurrency: 2,
  });
  assert.ok(result?.available);
  assert.equal(result.before.elapsedMs, 130);
  // Both slots free at 10 ms. C and D precede E, so E starts at 20 ms.
  assert.equal(result.after.elapsedMs, 120);
  assert.equal(result.savedMs, 10);
});

test("fractional execution limits agree with the explained percentage at equality", async () => {
  const policy = {
    version: 2 as const,
    rules: [
      {
        workflowKey: "ci",
        stepId: "build",
        executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 0.7 },
      },
    ],
  };
  const baseline = await sample(1000);
  for (const [ms, percent, status] of [
    [1006, 0.6, "pass"],
    [1007, 0.7, "pass"],
    [1008, 0.8, "regression"],
  ] as const) {
    const report = await api.compareRecordings(source(baseline), source(await sample(ms)));
    const decision = api.evaluateRecordingPolicy(report, policy);
    assert.equal(decision.status, status);
    const explanation = api.explainRecordingPolicy(report, policy);
    assert.deepEqual(explanation.decision, decision);
    assert.equal(explanation.checks.length, 2);
    for (const check of explanation.checks) {
      assert.ok(check.check === "execution-time");
      assert.equal(check.increasePercent, percent);
      assert.equal(check.status, status);
    }
  }
});

test("single and repeated comparisons require a strict increase beyond fractional MAD limits", async () => {
  const profile = "ci";
  async function baseline(center: number, spread: number) {
    const runs = await Promise.all(
      [-2, -1, 0, 1, 2].map((i) => sample(center + i * spread, "run-" + i)),
    );
    return api.createRecordingTimingBaseline(runs.map(source), { profile });
  }
  const timingBaseline = await baseline(1000, 100);
  const policy = {
    version: 2 as const,
    rules: [
      {
        workflowKey: "ci",
        stepId: "build",
        executionTime: { maxIncreaseMs: 0, maxIncreasePercent: 0, madMultiplier: 0.29 },
      },
    ],
  };
  const original = await sample(1000);
  for (const [ms, expected] of [
    [1028, "pass"],
    [1029, "pass"],
    [1030, "regression"],
  ] as const) {
    const report = await api.compareRecordings(source(original), source(await sample(ms)));
    assert.equal(
      api.evaluateRecordingPolicy(report, policy, { timingBaseline, profile }).status,
      expected,
    );
    assert.equal(
      api.compareTimingBaselines(timingBaseline, await baseline(ms, 1), policy).status,
      expected,
    );
  }
});

test("bounded replay checks only pages intersecting the inclusive range", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-page-end-"));
  try {
    const t = createTestRecording();
    for (let i = 1; i <= 140; i++) {
      t.clock.advance(1);
      t.runtime.log("row" + i);
    }
    await t.close();
    const path = join(dir, "run");
    const text = t.stderr.text();
    await writeFile(path, text);
    await writeIndex(path, 1, 1000000);
    const index = await readFile(path + ".laqu-index");
    const offset = index.indexOf('"sequence":129');
    assert.ok(offset >= 0);
    index.write('"sequence":139', offset);
    await writeFile(path + ".laqu-index", index);
    for (const field of ["sequence", "elapsedMs"] as const) {
      const end = field === "sequence" ? 128 : 127;
      const target = { field, value: 10, end };
      assert.deepEqual(
        await seekInput(path, source("bad"), target).toArray(),
        await seekInput(undefined, source(text), target).toArray(),
      );
      await assert.rejects(
        seekInput(path, source("bad"), { ...target, end: end + 1 }).toArray(),
        /invalid directory page/,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
