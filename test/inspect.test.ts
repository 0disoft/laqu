import { deepStrictEqual, match, rejects, strictEqual } from "node:assert";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";

import { createLaqu } from "../src/compat.js";
import { logEvent, summaryEvent, type LaquEvent, type LaquTaskEvent } from "../src/events.js";
import {
  compareRecordings,
  evaluateRecordingComparison,
  inspectRecording,
  readEventRecords,
  type RecordingComparisonDecision,
} from "../src/legacy-events.js";
import { runCompareCommand, runInspectCommand } from "../src/inspect-cli.js";
import { createTestStream } from "../src/testing-stream.js";
import { runViewCommand } from "../src/view-cli.js";

function task(
  id: string,
  status: LaquTaskEvent["task"]["status"],
  fields: Partial<LaquTaskEvent["task"]> = {},
): LaquTaskEvent {
  return {
    schema: "laqu.event",
    version: 1,
    createdAt: 1,
    type: "task",
    task: {
      id,
      status,
      title: id,
      depth: 0,
      progress: { kind: "none" },
      ownProgress: { kind: "none" },
      ...fields,
    },
  };
}

function input(...events: LaquEvent[]) {
  return Readable.from(events.map(ndjsonLine));
}

function ndjsonLine(event: LaquEvent): string {
  return `${JSON.stringify(event)}\n`;
}

function io(stdin: Readable = Readable.from([])) {
  return { stdin, stdout: createTestStream(), stderr: createTestStream(), env: {} };
}

test("inspect emits one versioned JSON report and preserves the final counts and raw diagnostics", async () => {
  const final = { total: 4, running: 0, succeeded: 2, failed: 2, cancelled: 0, skipped: 0 };
  const diagnostic = "原因 ::error:: ##[error] ##vso[task.logissue]\n\u001b[2J\u009b\u2028";
  const target = io(
    input(
      task("old", "failed"),
      task("new", "failed", {
        message: diagnostic,
        detail: "retry \u200fexhausted",
        location: { file: "src/app.ts", line: 3 },
      }),
      logEvent("not part of the report", 3),
      summaryEvent(final, 4),
    ),
  );
  strictEqual(await runInspectCommand(["inspect", "--json", "-", "--max-tasks", "1"], target), 0);
  const text = target.stdout.text();
  strictEqual(text.split("\n").length, 2);
  strictEqual(text.includes("\u009b"), false);
  strictEqual(text.includes("\u200f"), false);
  strictEqual(text.includes("\u001b"), false);
  strictEqual(text.includes("::error::"), false);
  strictEqual(text.includes("##"), false);
  strictEqual(target.stderr.text(), "");
  deepStrictEqual(JSON.parse(text), {
    schema: "laqu.inspect",
    version: 1,
    hasFinalSummary: true,
    countsSource: "final-summary",
    tasks: final,
    retainedTaskCount: 1,
    retainedTasksTruncated: true,
    failedTasksTruncated: true,
    failedTasks: [
      {
        id: "new",
        title: "new",
        message: diagnostic,
        detail: "retry \u200fexhausted",
        location: { file: "src/app.ts", line: 3 },
      },
    ],
  });
});

test("the public inspector streams records and returns the same report as the CLI", async () => {
  const record = task("分片", "failed", { message: "raw ::error::" });
  const old = task("old", "failed");
  const final = summaryEvent(
    { total: 2, running: 0, succeeded: 0, failed: 2, cancelled: 0, skipped: 0 },
    2,
  );
  const bytes = Buffer.from(ndjsonLine(record));
  const position = bytes.indexOf(Buffer.from("分")) + 1;
  async function* chunks() {
    yield ndjsonLine(old);
    yield bytes.subarray(0, position);
    yield bytes.subarray(position);
    yield ndjsonLine(final);
  }
  const report = await inspectRecording(chunks(), { maxTasks: 1 });
  strictEqual(report.hasFinalSummary, true);
  strictEqual(report.failedTasksTruncated, true);
  deepStrictEqual(report.failedTasks, [{ id: "分片", title: "分片", message: "raw ::error::" }]);
  const target = io(input(old, record, final));
  strictEqual(await runInspectCommand(["inspect", "--max-tasks", "1"], target), 0);
  deepStrictEqual(JSON.parse(target.stdout.text()), report);
});

test("inspect only requires a final summary when requested", async () => {
  const empty = summaryEvent(
    { total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 },
    2,
  );
  const failed = summaryEvent(
    { total: 1, running: 0, succeeded: 0, failed: 1, cancelled: 0, skipped: 0 },
    2,
  );
  for (const events of [[empty], [task("failed", "failed"), failed]]) {
    const normal = io(input(...events));
    const strict = io(input(...events));
    strictEqual(await runInspectCommand(["inspect"], normal), 0);
    strictEqual(await runInspectCommand(["inspect", "--require-summary", "-"], strict), 0);
    strictEqual(strict.stdout.text(), normal.stdout.text());
    strictEqual(strict.stderr.text(), "");
  }

  for (const events of [[], [logEvent("log only", 0)], [task("unfinished", "running")]]) {
    const normal = io(input(...events));
    const strict = io(input(...events));
    strictEqual(await runInspectCommand(["inspect"], normal), 0);
    strictEqual(JSON.parse(normal.stdout.text()).countsSource, "retained-tasks");
    strictEqual(await runInspectCommand(["inspect", "--require-summary"], strict), 2);
    strictEqual(strict.stdout.text(), "");
    strictEqual(strict.stderr.text(), "laqu: recording is missing a final summary\n");
    strictEqual(strict.stdin.destroyed, true);
  }

  const trailing = io(input(empty, logEvent("late", 3)));
  strictEqual(await runInspectCommand(["inspect", "--require-summary"], trailing), 2);
  strictEqual(trailing.stdout.text(), "");
  match(trailing.stderr.text(), /^laqu: line 2: events after the final summary/u);

  const compare = io();
  strictEqual(await runCompareCommand(["compare", "--require-summary"], compare), 2);
  strictEqual(compare.stderr.text(), "laqu: unknown option --require-summary\n");
});

test("the public inspector validates aggregate state, closes iteration on errors, and observes abort", async () => {
  const final = summaryEvent(
    { total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 },
    1,
  );
  let closed = false;
  async function* afterFinal() {
    try {
      yield ndjsonLine(final);
      yield ndjsonLine(logEvent("late", 2));
      throw new Error("must stop before pulling another chunk");
    } finally {
      closed = true;
    }
  }
  await rejects(inspectRecording(afterFinal()), /line 2: events after the final summary/u);
  strictEqual(closed, true);
  await rejects(inspectRecording(input(), { maxTasks: 0 }), /maxTasks/u);
  await rejects(inspectRecording(input(), { maxRetainedBytes: NaN }), /maxRetainedBytes/u);
  await rejects(inspectRecording(input(), { maxLineBytes: 0 }), /maxLineBytes/u);

  const controller = new AbortController();
  const reason = new Error("stopped reading");
  async function* aborting() {
    yield ndjsonLine(logEvent("started", 1));
    controller.abort(reason);
    yield ndjsonLine(final);
  }
  await rejects(
    inspectRecording(aborting(), { signal: controller.signal }),
    (err) => err === reason,
  );
  await rejects(inspectRecording(input(), { signal: controller.signal }), (err) => err === reason);
});

test("inspect marks partial counts as provisional and uses each retained task's latest status", async () => {
  const target = io(
    input(
      task("old", "failed"),
      task("retry", "failed"),
      task("retry", "succeeded"),
      task("next", "running"),
    ),
  );
  strictEqual(await runInspectCommand(["inspect", "--max-tasks", "2"], target), 0);
  deepStrictEqual(JSON.parse(target.stdout.text()), {
    schema: "laqu.inspect",
    version: 1,
    hasFinalSummary: false,
    countsSource: "retained-tasks",
    tasks: { total: 2, running: 1, succeeded: 1, failed: 0, cancelled: 0, skipped: 0 },
    retainedTaskCount: 2,
    retainedTasksTruncated: true,
    failedTasksTruncated: true,
    failedTasks: [],
  });
  strictEqual(target.stderr.text(), "");
});

test("inspect can read long producer titles while the existing viewer keeps its display cap", async () => {
  const title = "t".repeat(70_000);
  const event = task("long", "failed", { title });
  const inspection = io(input(event));
  strictEqual(await runInspectCommand(["inspect", "--json"], inspection), 0);
  strictEqual(JSON.parse(inspection.stdout.text()).failedTasks[0].title, title);
  const view = io(input(event));
  strictEqual(await runViewCommand(["view", "--plain"], view), 2);
  match(view.stderr.text(), /line 1: invalid title/u);
  strictEqual(view.stdout.text(), "");
});

test("inspect can opt into larger producer records without raising the default line limit", async () => {
  const recording = createTestStream({ maxBytes: 4_194_304 });
  const runtime = createLaqu({ statusStream: recording, format: "ndjson", env: {} });
  runtime.createTask("x".repeat(1_048_576)).succeed();
  await runtime.close();
  const defaultLimits = io(Readable.from([recording.text()]));
  strictEqual(await runInspectCommand(["inspect"], defaultLimits), 2);
  match(
    defaultLimits.stderr.text(),
    /line 1: record exceeds 1048576 bytes; increase --max-line-bytes/u,
  );
  strictEqual(defaultLimits.stdout.text(), "");

  const raisedLimits = io(Readable.from([recording.text()]));
  strictEqual(await runInspectCommand(["inspect", "--max-line-bytes", "2097152"], raisedLimits), 0);
  const report = JSON.parse(raisedLimits.stdout.text());
  strictEqual(report.hasFinalSummary, true);
  strictEqual(report.tasks.succeeded, 1);
});

test("inspect retains only current task bytes and reports when active records exceed the byte limit", async () => {
  const active = task("active", "running", { detail: "🙂".repeat(32) });
  const bytes = Buffer.byteLength(JSON.stringify(active));
  const overflow = io(input(logEvent("ignored", 1), active));
  strictEqual(
    await runInspectCommand(["inspect", "--max-retained-bytes", String(bytes - 1)], overflow),
    2,
  );
  match(
    overflow.stderr.text(),
    new RegExp(`line 2: .*retained bytes exceed ${bytes - 1}, increase --max-retained-bytes`, "u"),
  );
  strictEqual(overflow.stdout.text(), "");

  const accepted = io(input(active, active));
  strictEqual(
    await runInspectCommand(["inspect", "--max-retained-bytes", String(bytes)], accepted),
    0,
  );
  strictEqual(JSON.parse(accepted.stdout.text()).tasks.running, 1);
});

test("inspect evicts by retained insertion order across reactivation and reinsertion", async () => {
  const target = io(
    input(
      task("first", "running"),
      task("second", "failed"),
      task("first", "failed"),
      task("third", "running"),
      task("second", "running"),
      task("third", "failed"),
      task("fourth", "running"),
      task("fourth", "failed"),
      task("first", "failed"),
      task("second", "failed"),
      task("fifth", "failed"),
    ),
  );
  strictEqual(await runInspectCommand(["inspect", "--max-tasks", "2"], target), 0);
  const report = JSON.parse(target.stdout.text());
  deepStrictEqual(
    report.failedTasks.map(({ id }: { id: string }) => id),
    ["first", "fifth"],
  );
  strictEqual(report.retainedTasksTruncated, true);
  strictEqual(report.failedTasksTruncated, true);
});

test("opt-in zero-task NDJSON summaries make empty and log-only recordings complete", async () => {
  for (const log of [false, true]) {
    for (const emitEmptySummary of [false, true]) {
      const recording = createTestStream();
      const runtime = createLaqu({
        format: "ndjson",
        emitEmptySummary,
        statusStream: recording,
        env: {},
      });
      if (log) runtime.log("nothing to do");
      await runtime.close();
      await runtime.close();
      const types = recording
        .text()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line).type);
      deepStrictEqual(types, [...(log ? ["log"] : []), ...(emitEmptySummary ? ["summary"] : [])]);
      const viewer = io(Readable.from([recording.text()]));
      strictEqual(
        await runViewCommand(["view", "--plain", "--require-summary"], viewer),
        emitEmptySummary ? 0 : 2,
      );
      strictEqual(viewer.stdout.text(), "");
      const inspector = io(Readable.from([recording.text()]));
      strictEqual(await runInspectCommand(["inspect"], inspector), 0);
      strictEqual(JSON.parse(inspector.stdout.text()).hasFinalSummary, emitEmptySummary);
    }
  }
  const json = createTestStream();
  await createLaqu({ format: "json", emitEmptySummary: true, statusStream: json, env: {} }).close();
  deepStrictEqual(JSON.parse(json.text()), []);
  const quiet = createTestStream();
  await createLaqu({
    format: "ndjson",
    progressPolicy: "silent",
    emitEmptySummary: true,
    statusStream: quiet,
    env: {},
  }).close();
  strictEqual(quiet.text(), "");
});

test("inspect emits diagnostics only on stderr for invalid arguments, state and trailing input", async () => {
  const final = summaryEvent(
    { total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 },
    1,
  );
  const cases = [
    { args: ["--max-tasks", "0"], stdin: input(), message: /requires an integer/u },
    {
      args: ["--max-line-bytes", "1.5"],
      stdin: input(),
      message: /--max-line-bytes requires an integer/u,
    },
    {
      args: ["--max-retained-bytes"],
      stdin: input(),
      message: /--max-retained-bytes requires an integer/u,
    },
    { args: ["one", "two"], stdin: input(), message: /accepts one input file/u },
    {
      args: [],
      stdin: input(final, task("late", "running")),
      message: /line 2: events after the final summary/u,
    },
    {
      args: [],
      stdin: input(task("cycle", "running", { parentId: "cycle" })),
      message: /line 1: cyclic task hierarchy/u,
    },
    {
      args: ["--max-tasks", "1"],
      stdin: input(task("a", "running"), task("b", "pending")),
      message: /line 2: active task retention limit/u,
    },
    {
      args: [],
      stdin: Readable.from([`${JSON.stringify(final)}\nprivate-invalid-json`]),
      message: /line 2: invalid JSON/u,
    },
  ];
  for (const { args, stdin, message } of cases) {
    const target = io(stdin);
    strictEqual(await runInspectCommand(["inspect", "--json", ...args], target), 2);
    strictEqual(target.stdout.text(), "");
    match(target.stderr.text(), message);
    strictEqual(target.stderr.text().includes("private-invalid-json"), false);
  }
});

test("inspect waits for report delivery and destroys blocked input on abort", async () => {
  const target = io(input(logEvent("log-only", 1)));
  target.stdout.block();
  let finished = false;
  const reporting = runInspectCommand(["inspect"], target).then((code) => {
    finished = true;
    return code;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  strictEqual(finished, false);
  strictEqual(JSON.parse(target.stdout.text()).hasFinalSummary, false);
  target.stdout.drain();
  strictEqual(await reporting, 0);

  const source = new PassThrough();
  const aborted = io(source);
  const controller = new AbortController();
  const inspecting = runInspectCommand(["inspect"], { ...aborted, signal: controller.signal });
  controller.abort();
  strictEqual(await inspecting, 130);
  strictEqual(source.destroyed, true);
  strictEqual(aborted.stdout.text(), "");
  strictEqual(aborted.stderr.text(), "");
});

test("compare reports candidate-minus-baseline counts and keeps each side's retained failures", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const baseline = [
    task("same-id", "failed", { title: "old failure" }),
    summaryEvent({ total: 4, running: 0, succeeded: 3, failed: 1, cancelled: 0, skipped: 0 }, 3),
  ] as const;
  await writeFile(path, baseline.map(ndjsonLine).join(""));
  const candidate = [
    task("lost", "failed"),
    task("same-id", "failed", { title: "new ##[error] ::error:: failure" }),
    summaryEvent({ total: 5, running: 0, succeeded: 1, failed: 2, cancelled: 1, skipped: 1 }, 3),
  ] as const;
  const target = io(input(...candidate));
  strictEqual(
    await runCompareCommand(["compare", "--json", path, "-", "--max-tasks", "1"], target),
    0,
  );
  strictEqual(target.stderr.text(), "");
  const text = target.stdout.text();
  strictEqual(text.split("\n").length, 2);
  strictEqual(text.includes("##[error]"), false);
  strictEqual(text.includes("::error::"), false);
  const report = JSON.parse(text);
  strictEqual(report.schema, "laqu.compare");
  strictEqual(report.version, 1);
  deepStrictEqual(report.baseline, await inspectRecording(input(...baseline), { maxTasks: 1 }));
  deepStrictEqual(report.candidate, await inspectRecording(input(...candidate), { maxTasks: 1 }));
  strictEqual(report.candidate.failedTasksTruncated, true);
  deepStrictEqual(report.delta, {
    total: 1,
    running: 0,
    succeeded: -2,
    failed: 1,
    cancelled: 1,
    skipped: 1,
  });
});

test("compare reports null deltas when either recording is partial", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "complete.ndjson");
  const summary = summaryEvent(
    { total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 },
    1,
  );
  await writeFile(path, ndjsonLine(summary));
  for (const [paths, partial] of [
    [[path, "-"], "candidate"],
    [["-", path], "baseline"],
  ] as const) {
    const target = io(input(task("partial", "failed")));
    strictEqual(await runCompareCommand(["compare", ...paths], target), 0);
    strictEqual(target.stderr.text(), "");
    const report = JSON.parse(target.stdout.text());
    strictEqual(report.delta, null);
    strictEqual(report[partial].countsSource, "retained-tasks");
    strictEqual(report[partial].failedTasks[0].id, "partial");
  }
});

test("compare matches recorded workflow steps across renamed titles and changed runtime IDs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-step-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const makeRecording = async (failed: boolean) => {
    const stream = createTestStream();
    const runtime = createLaqu({ format: "ndjson", statusStream: stream, env: {} });
    if (failed) runtime.createTask("id shift").succeed();
    await runtime.workflow(
      [
        {
          title: failed ? "new name" : "old name",
          id: "compile",
          task: () => {
            if (failed) throw new Error("build failed");
          },
        },
        { title: "without id", task: () => {} },
      ],
      { recordingKey: "build", exitOnError: false },
    );
    await runtime.close();
    return stream.text();
  };
  const baseline = await makeRecording(false);
  const candidate = await makeRecording(true);
  await writeFile(path, baseline);
  const getStepId = async (text: string) => {
    const ids = new Set<string>();
    for await (const { event } of readEventRecords(Readable.from([text]))) {
      if (event.type !== "task") continue;
      if (event.task.title !== "old name" && event.task.title !== "new name") {
        strictEqual(event.task.workflowStep, undefined);
        continue;
      }
      deepStrictEqual(event.task.workflowStep, { workflowKey: "build", stepId: "compile" });
      ids.add(event.task.id);
    }
    strictEqual(ids.size, 1);
    return [...ids][0];
  };
  strictEqual((await getStepId(baseline)) === (await getStepId(candidate)), false);

  const normal = io(Readable.from([candidate]));
  const extended = io(Readable.from([candidate]));
  strictEqual(await runCompareCommand(["compare", path, "-"], normal), 0);
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], extended), 0);
  const { steps, ...comparison } = JSON.parse(extended.stdout.text());
  deepStrictEqual(comparison, JSON.parse(normal.stdout.text()));
  deepStrictEqual(
    await compareRecordings(Readable.from([baseline]), Readable.from([candidate]), {
      byStep: true,
    }),
    JSON.parse(extended.stdout.text()),
  );
  deepStrictEqual(steps, {
    baselineTruncated: false,
    candidateTruncated: false,
    matched: [
      {
        workflowKey: "build",
        stepId: "compile",
        baselineStatus: "succeeded",
        candidateStatus: "failed",
      },
    ],
    unresolved: [],
  });
});

test("the public comparison streams baseline first and reports a null delta for a partial input", async () => {
  const reads: string[] = [];
  async function* baseline() {
    reads.push("baseline start");
    yield Buffer.from(ndjsonLine(task("active", "running")));
    reads.push("baseline end");
  }
  async function* candidate() {
    reads.push("candidate start");
    yield ndjsonLine(
      summaryEvent({ total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 }, 2),
    );
  }
  const report = await compareRecordings(baseline(), candidate());
  deepStrictEqual(reads, ["baseline start", "baseline end", "candidate start"]);
  strictEqual(report.schema, "laqu.compare");
  strictEqual(report.version, 1);
  strictEqual(report.baseline.tasks.running, 1);
  strictEqual(report.candidate.hasFinalSummary, true);
  strictEqual(report.delta, null);
  strictEqual("steps" in report, false);
});

test("compare step metrics report signed deltas and preserve missing versus measured zero", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-metrics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const key = (stepId: string) => ({ workflowStep: { workflowKey: "build", stepId } });
  const measured = { attempts: 2, executionMs: 12.5, retryWaitMs: 7 };
  const newer = { attempts: 1, executionMs: 16, retryWaitMs: 0 };
  const zero = { attempts: 0, executionMs: 0, retryWaitMs: 0 };
  const final = summaryEvent(
    { total: 4, running: 0, succeeded: 2, failed: 0, cancelled: 0, skipped: 2 },
    5,
  );
  const failed = summaryEvent({ ...final.tasks, succeeded: 1, failed: 1 }, 5);
  const baseline = [
    task("a", "succeeded", { ...key("compile"), workflowStepMetrics: measured }),
    task("b", "skipped", key("legacy")),
    task("c", "skipped", key("unmeasured")),
    task("d", "succeeded", { ...key("same"), workflowStepMetrics: measured }),
    final,
  ];
  const candidate = [
    task("new-a", "failed", { ...key("compile"), workflowStepMetrics: newer }),
    task("new-b", "skipped", { ...key("legacy"), workflowStepMetrics: zero }),
    task("new-c", "skipped", key("unmeasured")),
    task("new-d", "succeeded", { ...key("same"), workflowStepMetrics: measured }),
    failed,
  ];
  await writeFile(path, baseline.map(ndjsonLine).join(""));
  const result = await compareRecordings(input(...baseline), input(...candidate), {
    stepMetrics: true,
  });
  deepStrictEqual(
    result.steps?.matched.map(({ stepId, metrics }) => [stepId, metrics]),
    [
      [
        "compile",
        {
          baseline: measured,
          candidate: newer,
          delta: { attempts: -1, executionMs: 3.5, retryWaitMs: -7 },
        },
      ],
      ["legacy", { baseline: null, candidate: zero, delta: null }],
      ["same", { baseline: measured, candidate: measured, delta: zero }],
      ["unmeasured", { baseline: null, candidate: null, delta: null }],
    ],
  );
  const plain = io(input(...candidate));
  const metrics = io(input(...candidate));
  const gated = io(input(...candidate));
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], plain), 0);
  strictEqual(await runCompareCommand(["compare", path, "-", "--step-metrics"], metrics), 0);
  strictEqual(
    await runCompareCommand(
      ["compare", path, "-", "--step-metrics", "--fail-on-new-failure"],
      gated,
    ),
    1,
  );
  deepStrictEqual(JSON.parse(metrics.stdout.text()), result);
  strictEqual(gated.stdout.text(), metrics.stdout.text());
  strictEqual(gated.stderr.text(), "");
  deepStrictEqual(JSON.parse(plain.stdout.text()), {
    ...result,
    steps: {
      ...result.steps,
      matched: result.steps?.matched.map((match) => {
        const legacyMatch = { ...match };
        delete legacyMatch.metrics;
        return legacyMatch;
      }),
    },
  });

  const partial = await compareRecordings(input(...baseline), input(...candidate.slice(0, -1)), {
    stepMetrics: true,
  });
  strictEqual(partial.delta, null);
  deepStrictEqual(partial.steps?.matched, []);
  strictEqual(partial.steps?.unresolved.length, 4);
  strictEqual(
    partial.steps?.unresolved.some((step) => "metrics" in step),
    false,
  );
});

test("the public comparison identifies invalid inputs and preserves the underlying error", async () => {
  let candidateRead = false;
  async function* candidate() {
    candidateRead = true;
    yield ndjsonLine(logEvent("candidate", 1));
  }
  await rejects(
    compareRecordings(input(logEvent("too long", 1)), candidate(), { maxLineBytes: 1 }),
    { message: /baseline: line 1: record exceeds 1 bytes/u },
  );
  strictEqual(candidateRead, false);

  const failure = new Error("input unavailable");
  async function* brokenCandidate() {
    yield ndjsonLine(logEvent("started candidate", 1));
    throw failure;
  }
  await rejects(compareRecordings(input(), brokenCandidate()), {
    message: "candidate: input unavailable",
    cause: failure,
  });
});

test("the public comparison preserves cancellation and closes the current iterator", async () => {
  const controller = new AbortController();
  const reason = new Error("stop comparison");
  let closed = false;
  async function* candidate() {
    try {
      yield ndjsonLine(logEvent("started candidate", 1));
      controller.abort(reason);
      yield ndjsonLine(logEvent("aborted candidate", 2));
    } finally {
      closed = true;
    }
  }
  await rejects(
    compareRecordings(input(), candidate(), { signal: controller.signal }),
    (error) => error === reason,
  );
  strictEqual(closed, true);
});

test("compare can fail on a new logical step failure even with unchanged failure totals", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const key = (stepId: string) => ({ workflowStep: { workflowKey: "build", stepId } });
  const final = summaryEvent(
    { total: 2, running: 0, succeeded: 1, failed: 1, cancelled: 0, skipped: 0 },
    4,
  );
  const baseline = [
    task("old-1", "failed", key("lint")),
    task("old-2", "succeeded", key("compile")),
    final,
  ];
  const candidate = [
    task("new-1", "succeeded", key("lint")),
    task("new-2", "failed", key("compile")),
    final,
  ];
  await writeFile(path, baseline.map(ndjsonLine).join(""));
  const report = io(input(...candidate));
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], report), 0);
  strictEqual(JSON.parse(report.stdout.text()).delta.failed, 0);

  const gated = io(input(...candidate));
  strictEqual(await runCompareCommand(["compare", path, "-", "--fail-on-new-failure"], gated), 1);
  strictEqual(gated.stdout.text(), report.stdout.text());
  strictEqual(gated.stderr.text(), "");
  const comparison = await compareRecordings(input(...baseline), input(...candidate), {
    byStep: true,
  });
  deepStrictEqual(evaluateRecordingComparison(comparison), { status: "regression" });
  deepStrictEqual(comparison, JSON.parse(report.stdout.text()));

  const unchanged = io(input(...baseline));
  strictEqual(
    await runCompareCommand(["compare", path, "-", "--fail-on-new-failure"], unchanged),
    0,
  );
  strictEqual(JSON.parse(unchanged.stdout.text()).steps.matched[1].candidateStatus, "failed");
  strictEqual(unchanged.stderr.text(), "");
  const unchangedComparison = await compareRecordings(input(...baseline), input(...baseline), {
    byStep: true,
  });
  deepStrictEqual(evaluateRecordingComparison(unchangedComparison), { status: "pass" });
});

test("the opt-in failure check reports when matching cannot establish a verdict", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-gate-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const compile = { workflowStep: { workflowKey: "build", stepId: "compile" } };
  const final = summaryEvent(
    { total: 1, running: 0, succeeded: 1, failed: 0, cancelled: 0, skipped: 0 },
    4,
  );
  const running = summaryEvent({ ...final.tasks, running: 1, succeeded: 0 }, 4);
  const twoSucceeded = summaryEvent({ ...final.tasks, total: 2, succeeded: 2 }, 4);
  const full = [task("baseline", "succeeded", compile), final];
  const unkeyed = [task("unkeyed", "succeeded"), final];
  const cases: {
    name: string;
    baseline: LaquEvent[];
    candidate: LaquEvent[];
    reason: Extract<RecordingComparisonDecision, { status: "indeterminate" }>["reason"];
    maxTasks?: number;
  }[] = [
    {
      name: "partial",
      baseline: full,
      candidate: full.slice(0, 1),
      reason: "missing-final-summary",
    },
    { name: "empty match", baseline: unkeyed, candidate: unkeyed, reason: "no-step-matches" },
    { name: "missing key", baseline: full, candidate: unkeyed, reason: "unresolved-steps" },
    {
      name: "non-terminal",
      baseline: full,
      candidate: [task("running", "running", compile), running],
      reason: "unresolved-steps",
    },
    {
      name: "duplicate key",
      baseline: full,
      candidate: [full[0]!, task("other", "succeeded", compile), twoSucceeded],
      reason: "unresolved-steps",
    },
    {
      name: "evicted key",
      baseline: full,
      candidate: [full[0]!, unkeyed[0]!, twoSucceeded],
      reason: "truncated-steps",
      maxTasks: 1,
    },
  ];
  for (const { name, baseline, candidate, reason, maxTasks } of cases) {
    await writeFile(path, baseline.map(ndjsonLine).join(""));
    const report = io(input(...candidate));
    const gated = io(input(...candidate));
    const args = [
      "compare",
      path,
      "-",
      ...(maxTasks === undefined ? [] : ["--max-tasks", `${maxTasks}`]),
    ];
    strictEqual(await runCompareCommand([...args, "--by-step"], report), 0, name);
    strictEqual(await runCompareCommand([...args, "--fail-on-new-failure"], gated), 2, name);
    strictEqual(gated.stdout.text(), report.stdout.text(), name);
    strictEqual(report.stderr.text(), "", name);
    strictEqual(
      gated.stderr.text(),
      reason === "missing-final-summary"
        ? "laqu: cannot check for new failures without both final summaries\n"
        : "laqu: cannot check for new failures without complete, unambiguous workflow step matches\n",
      name,
    );
    const comparison = await compareRecordings(input(...baseline), input(...candidate), {
      byStep: true,
      ...(maxTasks === undefined ? {} : { maxTasks }),
    });
    deepStrictEqual(
      evaluateRecordingComparison(comparison),
      { status: "indeterminate", reason },
      name,
    );
  }
  const withoutSteps = await compareRecordings(input(...full), input(...full));
  deepStrictEqual(evaluateRecordingComparison(withoutSteps), {
    status: "indeterminate",
    reason: "missing-step-comparison",
  });
});

test("compare keeps identical step IDs distinct across recorded workflows", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-step-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const makeRecording = async (keys: readonly string[], failedKey: string) => {
    const stream = createTestStream();
    const runtime = createLaqu({ format: "ndjson", statusStream: stream, env: {} });
    try {
      for (const recordingKey of keys) {
        await runtime.workflow(
          [
            {
              title: "Compile",
              id: "compile",
              task: () => {
                if (recordingKey === failedKey) throw new Error("build failed");
              },
            },
          ],
          { recordingKey, exitOnError: false },
        );
      }
    } finally {
      await runtime.close();
    }
    return stream.text();
  };

  await writeFile(path, await makeRecording(["client", "server"], "client"));
  const target = io(Readable.from([await makeRecording(["server", "client"], "server")]));
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], target), 0);
  strictEqual(target.stderr.text(), "");
  deepStrictEqual(JSON.parse(target.stdout.text()).steps, {
    baselineTruncated: false,
    candidateTruncated: false,
    matched: [
      {
        workflowKey: "client",
        stepId: "compile",
        baselineStatus: "failed",
        candidateStatus: "succeeded",
      },
      {
        workflowKey: "server",
        stepId: "compile",
        baselineStatus: "succeeded",
        candidateStatus: "failed",
      },
    ],
    unresolved: [],
  });
});

test("compare marks duplicate, absent, non-terminal and partial step observations unresolved", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-step-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const key = (stepId: string) => ({ workflowStep: { workflowKey: "build", stepId } });
  const zero = { total: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 };
  await writeFile(
    path,
    [
      task("d1", "succeeded", key("duplicate")),
      task("d2", "succeeded", key("duplicate")),
      task("running", "running", key("incomplete")),
      summaryEvent({ ...zero, total: 3, running: 1, succeeded: 2 }, 3),
    ]
      .map(ndjsonLine)
      .join(""),
  );
  const candidate = [
    task("dup", "failed", key("duplicate")),
    task("added", "failed", key("added")),
    task("ended", "failed", key("incomplete")),
  ] as const;
  const target = io(input(...candidate, summaryEvent({ ...zero, total: 3, failed: 3 }, 4)));
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], target), 0);
  const steps = JSON.parse(target.stdout.text()).steps;
  deepStrictEqual(steps.matched, []);
  deepStrictEqual(
    steps.unresolved.map(
      ({
        stepId,
        baseline,
        candidate,
      }: {
        stepId: string;
        baseline: { state: string };
        candidate: { state: string };
      }) => [stepId, baseline.state, candidate.state],
    ),
    [
      ["added", "missing", "known"],
      ["duplicate", "ambiguous", "known"],
      ["incomplete", "non-terminal", "known"],
    ],
  );
  const partial = io(input(...candidate));
  strictEqual(await runCompareCommand(["compare", path, "-", "--by-step"], partial), 0);
  const partialReport = JSON.parse(partial.stdout.text());
  strictEqual(partialReport.delta, null);
  strictEqual(partialReport.steps.unresolved[0].candidate.state, "partial");
});

test("compare flags keyed eviction while unkeyed eviction leaves step matching available", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-step-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const fields = { workflowStep: { workflowKey: "build", stepId: "compile" } };
  const summary = summaryEvent(
    { total: 2, running: 0, succeeded: 2, failed: 0, cancelled: 0, skipped: 0 },
    4,
  );
  await writeFile(
    path,
    [task("unkeyed", "succeeded"), task("baseline", "succeeded", fields), summary]
      .map(ndjsonLine)
      .join(""),
  );
  for (const duplicate of [false, true]) {
    const target = io(
      input(
        task("evicted", "succeeded", duplicate ? fields : {}),
        task("candidate", "succeeded", fields),
        summary,
      ),
    );
    strictEqual(
      await runCompareCommand(["compare", path, "-", "--by-step", "--max-tasks", "1"], target),
      0,
    );
    const report = JSON.parse(target.stdout.text());
    strictEqual(report.baseline.retainedTasksTruncated, true);
    strictEqual(report.steps.baselineTruncated, false);
    strictEqual(report.steps.candidateTruncated, duplicate);
    strictEqual(report.steps.matched.length, duplicate ? 0 : 1);
    if (duplicate) strictEqual(report.steps.unresolved[0].candidate.state, "truncated");
  }
});

test("retained step evidence keeps an evicted regression and its metrics without changing inspections", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-retained-steps-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "baseline.ndjson");
  const fields = { workflowStep: { workflowKey: "build", stepId: "compile" } };
  const metrics = { attempts: 2, executionMs: 3, retryWaitMs: 1 };
  const final = { total: 2, running: 0, succeeded: 2, failed: 0, cancelled: 0, skipped: 0 };
  const remaining = task("remaining", "succeeded");
  const baseline = [task("old", "succeeded", fields), remaining, summaryEvent(final, 4)];
  const candidate = [
    task("new", "running", fields),
    task("new", "failed", { ...fields, workflowStepMetrics: metrics }),
    remaining,
    summaryEvent({ ...final, succeeded: 1, failed: 1 }, 4),
  ];
  const options = { maxTasks: 1, stepMetrics: true };
  const legacy = await compareRecordings(input(...baseline), input(...candidate), options);
  deepStrictEqual(evaluateRecordingComparison(legacy), {
    status: "indeterminate",
    reason: "truncated-steps",
  });
  const retained = await compareRecordings(input(...baseline), input(...candidate), {
    ...options,
    retainSteps: true,
  });
  deepStrictEqual(retained.baseline, legacy.baseline);
  deepStrictEqual(retained.candidate, legacy.candidate);
  deepStrictEqual(retained.delta, legacy.delta);
  strictEqual(retained.candidate.failedTasksTruncated, true);
  deepStrictEqual(retained.steps, {
    baselineTruncated: false,
    candidateTruncated: false,
    matched: [
      {
        ...fields.workflowStep,
        baselineStatus: "succeeded",
        candidateStatus: "failed",
        metrics: { baseline: null, candidate: metrics, delta: null },
      },
    ],
    unresolved: [],
  });
  deepStrictEqual(evaluateRecordingComparison(retained), { status: "regression" });

  await writeFile(path, baseline.map(ndjsonLine).join(""));
  const args = [
    "compare",
    path,
    "-",
    "--max-tasks",
    "1",
    "--step-metrics",
    "--fail-on-new-failure",
  ];
  const before = io(input(...candidate));
  strictEqual(await runCompareCommand(args, before), 2);
  deepStrictEqual(JSON.parse(before.stdout.text()), legacy);
  const after = io(input(...candidate));
  strictEqual(await runCompareCommand([...args, "--retain-steps"], after), 1);
  strictEqual(after.stderr.text(), "");
  deepStrictEqual(JSON.parse(after.stdout.text()), retained);

  const limited = io(input(...candidate));
  strictEqual(await runCompareCommand([...args, "--max-step-tasks", "1"], limited), 2);
  strictEqual(JSON.parse(limited.stdout.text()).steps.candidateTruncated, true);
  match(limited.stderr.text(), /complete, unambiguous workflow step matches/u);
});

test("step evidence keeps duplicate keys ambiguous and refuses to certify reused IDs after eviction", async () => {
  const fields = { workflowStep: { workflowKey: "build", stepId: "compile" } };
  const final = summaryEvent(
    { total: 3, running: 0, succeeded: 3, failed: 0, cancelled: 0, skipped: 0 },
    4,
  );
  const baseline = [task("original", "succeeded", fields), final];
  const remaining = task("remaining", "succeeded");
  const options = { maxTasks: 1, retainSteps: true };
  const duplicate = await compareRecordings(
    input(...baseline),
    input(
      task("first", "succeeded", fields),
      task("second", "succeeded", fields),
      remaining,
      final,
    ),
    options,
  );
  strictEqual(duplicate.steps?.candidateTruncated, false);
  deepStrictEqual(duplicate.steps?.unresolved[0]?.candidate, { state: "ambiguous" });

  for (const [before, after] of [
    [fields, fields],
    [fields, { workflowStep: { workflowKey: "build", stepId: "different" } }],
    [fields, {}],
    [{}, fields],
  ]) {
    const reused = await compareRecordings(
      input(...baseline),
      input(
        task("reused", "succeeded", before),
        remaining,
        task("reused", "succeeded", after),
        final,
      ),
      options,
    );
    deepStrictEqual(evaluateRecordingComparison(reused), {
      status: "indeterminate",
      reason: "truncated-steps",
    });
  }
  const partial = await compareRecordings(
    input(...baseline),
    input(...baseline.slice(0, 1)),
    options,
  );
  deepStrictEqual(evaluateRecordingComparison(partial), {
    status: "indeterminate",
    reason: "missing-final-summary",
  });
  await rejects(
    compareRecordings(
      input(...baseline),
      input(
        task("original", "running", fields),
        task("original", "succeeded", {
          workflowStep: { workflowKey: "build", stepId: "changed" },
        }),
      ),
      options,
    ),
    /candidate: line 2: workflow step identity changed/u,
  );
});

test("step evidence limits count distinct IDs and measure only their UTF-8 identity payload per input", async () => {
  const fields = { workflowStep: { workflowKey: "빌드", stepId: "컴파일" } };
  const final = summaryEvent(
    { total: 1, running: 0, succeeded: 1, failed: 0, cancelled: 0, skipped: 0 },
    4,
  );
  const exactBytes =
    Buffer.byteLength("작업") + Buffer.byteLength(JSON.stringify(["빌드", "컴파일"]));
  const baseline = [task("x", "succeeded", fields), final];
  const candidate = [
    task("작업", "running", fields),
    logEvent("discarded log", 2),
    task("작업", "succeeded", { ...fields, title: "ignored".repeat(1000) }),
    final,
  ];
  const fit = await compareRecordings(input(...baseline), input(...candidate), {
    retainSteps: { maxTasks: 1, maxBytes: exactBytes },
  });
  deepStrictEqual(evaluateRecordingComparison(fit), { status: "pass" });
  const overflow = await compareRecordings(input(...baseline), input(...candidate), {
    retainSteps: { maxTasks: 1, maxBytes: exactBytes - 1 },
  });
  strictEqual(overflow.steps?.baselineTruncated, false);
  strictEqual(overflow.steps?.candidateTruncated, true);
  deepStrictEqual(evaluateRecordingComparison(overflow), {
    status: "indeterminate",
    reason: "truncated-steps",
  });
  await rejects(
    compareRecordings(input(), input(), { retainSteps: { maxTasks: 0 } }),
    /retainSteps\.maxTasks/u,
  );
  await rejects(
    compareRecordings(input(), input(), { retainSteps: { maxBytes: NaN } }),
    /retainSteps\.maxBytes/u,
  );
});

test("inspection rejects a changed workflow step identity within a retained task", async () => {
  await rejects(
    inspectRecording(
      input(
        task("stable", "running", { workflowStep: { workflowKey: "build", stepId: "compile" } }),
        task("stable", "failed", { workflowStep: { workflowKey: "build", stepId: "different" } }),
      ),
    ),
    /line 2: workflow step identity changed/u,
  );
});

test("compare emits only diagnostics when arguments or either recording are invalid", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-compare-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "valid.ndjson");
  await writeFile(path, ndjsonLine(logEvent("valid log", 1)));
  const cases = [
    { args: [path], stdin: input(), error: /exactly two input recordings/u },
    { args: ["-", "-"], stdin: input(), error: /stdin for only one input/u },
    { args: [path, "-", path], stdin: input(), error: /exactly two input recordings/u },
    {
      args: ["--max-line-bytes", "1", path, "-"],
      stdin: input(),
      error: /baseline: line 1: record exceeds 1 bytes/u,
    },
    {
      args: [path, "-"],
      stdin: Readable.from(["{bad JSON}\n"]),
      error: /candidate: line 1: invalid JSON/u,
    },
    {
      args: [path, "-", "--fail-on-new-failure"],
      stdin: Readable.from(["{bad JSON}\n"]),
      error: /candidate: line 1: invalid JSON/u,
    },
    {
      args: [path, "-", "--max-retained-bytes", "1"],
      stdin: input(task("active", "running")),
      error: /candidate: line 1: .*retained bytes exceed 1/u,
    },
  ];
  for (const { args, stdin, error } of cases) {
    const target = io(stdin);
    strictEqual(await runCompareCommand(["compare", ...args], target), 2);
    strictEqual(target.stdout.text(), "");
    match(target.stderr.text(), error);
  }
});

test(
  "compare closes a blocked second input on abort without emitting a partial report",
  { timeout: 5_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "laqu-compare-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, "baseline.ndjson");
    await writeFile(path, ndjsonLine(logEvent("valid log", 1)));
    const started = Promise.withResolvers<void>();
    const source = new Readable({ read: () => started.resolve() });
    const target = io(source);
    const controller = new AbortController();
    const comparing = runCompareCommand(["compare", path, "-"], {
      ...target,
      signal: controller.signal,
    });
    await started.promise;
    controller.abort();
    strictEqual(await comparing, 130);
    strictEqual(source.destroyed, true);
    strictEqual(target.stdout.text(), "");
    strictEqual(target.stderr.text(), "");
    deepStrictEqual(getEventListeners(controller.signal, "abort"), []);
  },
);
