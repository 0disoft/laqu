import { deepStrictEqual, match, rejects, strictEqual } from "node:assert";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test from "node:test";

import { createLaqu } from "../src/index.js";
import { logEvent, summaryEvent, type LaquEvent, type LaquTaskEvent } from "../src/events.js";
import { inspectRecording, readEventRecords } from "../src/events-entry.js";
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
