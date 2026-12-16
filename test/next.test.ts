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
import { mkdtemp, writeFile, rm } from "node:fs/promises";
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
    for (const end of [20, 134, 400]) {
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
