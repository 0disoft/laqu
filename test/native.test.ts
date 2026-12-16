import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createTestRecording,
  assertRunFinished,
  assertAttemptSequence,
} from "../src/testing-entry.js";
import { recordingArgs } from "../src/cli-options.js";
async function fixture(fail = false) {
  const t = createTestRecording();
  const run = t.runtime.workflow(
    [
      {
        id: "a",
        title: "A",
        retry: 1,
        task: ({ attempt }) => {
          t.clock.advance(10);
          if (attempt === 1 || fail) throw new Error("stop");
        },
      },
      {
        id: "b",
        title: "B",
        dependsOn: ["a"],
        task: () => {
          t.clock.advance(5);
        },
      },
    ],
    { recordingKey: "ci" },
  );
  if (fail) await assert.rejects(run, /stop/);
  else await run;
  await t.close();
  return t;
}
test("native testing helpers verify retry and closing contracts", async () => {
  const t = await fixture(),
    events = t.events();
  assert.equal(assertRunFinished(events).tasks.succeeded, 3);
  assertAttemptSequence(events, "task-2", ["failed", "succeeded"]);
  assert.throws(() => assertAttemptSequence(events, "task-2", ["succeeded"]));
  assert.throws(() => assertRunFinished(events.slice(0, -1)));
  assert.deepEqual(recordingArgs(["compare", "--profile", "ci", "a", "b"]).rest, ["a", "b"]);
  assert.throws(() => recordingArgs(["inspect", "--json", "--json"]));
});

test("batched digest survives flushes, progress deltas and display escaping", async () => {
  const t = createTestRecording();
  const task = t.runtime.createTask("x", { total: 10 });
  task.advance(3);
  task.setMessage("한글\u2028");
  await t.flush();
  task.setDetail("detail");
  task.succeed();
  await t.close();
  const events = t.events();
  assertRunFinished(events);
  assert.ok(
    events.some(
      (e) =>
        e.type === "task.updated" &&
        e.changes.ownProgress?.kind === "determinate" &&
        e.changes.ownProgress.current === 3,
    ),
  );
});

import {
  compareRecordings,
  inspectIntegrity,
  readEventRecords,
  evaluateRecordingPolicy,
  incrementalDecisions,
  createRecordingTimingBaseline,
} from "../src/events-entry.js";
import { Readable } from "node:stream";
const source = (text: string) => Readable.from([text]);
test("editing emitted decisions cannot change subsequent scopes or the returned decision", async () => {
  const text = (await fixture()).stderr.text();
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", workflowPath: [], failOnNewFailure: true }],
  };
  const seen: string[] = [];
  const result = await incrementalDecisions(source(text), source(text), policy, async (row) => {
    if ("scope" in row) {
      const scope = row.scope;
      assert.ok(
        scope &&
          typeof scope === "object" &&
          "workflowPath" in scope &&
          Array.isArray(scope.workflowPath),
      );
      assert.ok("stepId" in scope && typeof scope.stepId === "string");
      seen.push(scope.stepId);
      scope.workflowPath.push("display");
    } else {
      assert.ok("issues" in row && Array.isArray(row.issues));
      row.issues.push({ reason: "display" });
    }
  });
  assert.deepEqual(seen, ["a", "b"]);
  assert.equal(result.status, "pass");
  assert.deepEqual(result.issues, []);
});

test("comparison snapshots retain option getters and the step filter receiver", async () => {
  const text = (await fixture()).stderr.text();
  const controller = new AbortController();
  class Options {
    readonly #selected = "a";
    get signal() {
      return controller.signal;
    }
    get maxStepTasks() {
      return 1;
    }
    includeStep(_workflowKey: string, stepId: string) {
      return stepId === this.#selected;
    }
  }
  const options = new Options();
  const policy = { version: 2 as const, rules: [{ workflowKey: "ci", failOnNewFailure: true }] };
  const compare = () => compareRecordings(source(text), source(text), options);
  const seen: object[] = [];
  const incremental = () =>
    incrementalDecisions(
      source(text),
      source(text),
      policy,
      async (row) => {
        if ("scope" in row) seen.push(row);
      },
      options,
    );
  const report = await compare();
  assert.equal(report.baseline.evidence.maxTasks, 1);
  assert.equal(report.candidate.evidence.maxTasks, 1);
  assert.deepEqual(
    report.steps.matched.map((step) => step.stepId),
    ["a"],
  );
  const decision = await incremental();
  assert.equal(seen.length, 1);
  assert.deepEqual(decision, evaluateRecordingPolicy(report, policy));
  const reason = new Error("stop");
  controller.abort(reason);
  await assert.rejects(compare(), (error) => error === reason);
  await assert.rejects(incremental(), (error) => error === reason);
});

test("both sides of a comparison use the limits supplied at invocation", async () => {
  const text = (await fixture()).stderr.text();
  const options = { maxStepTasks: 2 };
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", failOnNewFailure: true }],
  };
  const comparison = compareRecordings(source(text), source(text), options);
  const pending = incrementalDecisions(source(text), source(text), policy, async () => {}, options);
  options.maxStepTasks = 1;
  const [report, decision] = await Promise.all([comparison, pending]);
  assert.equal(report.baseline.evidence.maxTasks, 2);
  assert.equal(report.candidate.evidence.maxTasks, 2);
  assert.equal(report.steps.candidateTruncated, false);
  assert.equal(report.steps.matched.length, 2);
  assert.equal(decision.status, "pass");
  assert.deepEqual(decision, evaluateRecordingPolicy(report, policy));
  const next = await compareRecordings(source(text), source(text), options);
  assert.equal(next.steps.baselineTruncated, true);
  assert.equal(next.steps.candidateTruncated, true);
});

test("incremental and aggregate decisions agree and timing data is not reread per step", async () => {
  const text = (await fixture()).stderr.text();
  const baseline = await createRecordingTimingBaseline([source(text)], { profile: "local" });
  let reads = 0;
  const options = {
    profile: "local",
    get timingBaseline() {
      reads++;
      return baseline;
    },
  };
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 1 } }],
  };
  const result = await incrementalDecisions(
    source(text),
    source(text),
    policy,
    async () => {},
    {},
    options,
  );
  assert.equal(reads, 1);
  assert.deepEqual(
    result,
    evaluateRecordingPolicy(await compareRecordings(source(text), source(text)), policy, options),
  );
});

test("coverage distinguishes downstream block from invalid input and preserves indeterminate", async () => {
  const a = await fixture(),
    b = await fixture(true);
  const r = await compareRecordings(source(a.stderr.text()), source(b.stderr.text()), {
    coverage: true,
  });
  assert.equal(r.candidate.integrity, "verified");
  assert.equal(r.candidate.analysis?.steps[1]?.blockedBy, "a");
  assert.equal(r.candidate.analysis?.criticalPath, "unavailable");
  const d = evaluateRecordingPolicy(r, {
    version: 2,
    rules: [{ workflowKey: "ci", failOnNewFailure: true }],
  });
  assert.equal(d.status, "indeterminate");
  assert.deepEqual(d.summary, { confirmedViolations: 1, unresolved: 1 });
});

import { mergeRecordingStreams, mergeRecordings } from "../src/events-entry.js";
test("reader and integrity callbacks cannot change retained plans, tasks or sequence", async () => {
  const t = await fixture();
  const text = t.stderr.text();
  const count = t.events().length;
  function editEvent(event: import("../src/journal.js").JournalEvent) {
    if (event.type === "workflow.declared") event.workflowKey = "display";
    if (event.type === "task.started") event.task = { ...event.task, title: "display" };
    event.sequence = 0;
  }
  let seen = 0;
  for await (const { event } of readEventRecords(source(text))) {
    if (event.type === "task.started" && event.task.workflowStep) {
      Object.assign(event.task.workflowStep, { stepId: "display" });
    }
    editEvent(event);
    seen++;
  }
  assert.equal(seen, count);
  const result = await inspectIntegrity(source(text), async (event) => editEvent(event));
  assert.equal(result.integrity, "verified");
  assert.equal(result.sequence, count);
});

test("editing merged events cannot change later origins or the active plan", async () => {
  async function producer(producerId: string) {
    const t = createTestRecording({
      recordingManifest: {
        runId: "run",
        producerId,
        producers: ["a", "b"],
        ...(producerId === "b" && { causes: [{ producerId: "a", sequence: 2 }] }),
      },
    });
    await t.runtime.workflow([{ id: "work", title: "Work", task() {} }], { recordingKey: "ci" });
    await t.close();
    return () => source(t.stderr.text());
  }
  const inputs = [await producer("a"), await producer("b")];
  const expected = await mergeRecordings(inputs);
  const observed = [];
  for await (const event of mergeRecordingStreams(inputs)) {
    observed.push(structuredClone(event));
    if (event.type === "workflow.declared") event.workflowKey = "display";
    const cause = event.origin?.causes?.[0];
    if (cause) cause.sequence = 0;
  }
  assert.deepEqual(observed, expected);
  assertRunFinished(observed);
  const refs = expected.flatMap((event) => event.origin?.causes ?? []);
  assert.ok(refs.length > 1);
  refs[0]!.sequence = 1;
  assert.equal(refs[1]!.sequence, 2);
});

test("streaming merge matches one-shot and detects changed input", async () => {
  const text = (await fixture()).stderr.text();
  const inputs = [() => source(text)];
  const out = [];
  for await (const event of mergeRecordingStreams(inputs)) out.push(event);
  assert.deepEqual(out, await mergeRecordings(inputs));
  assertRunFinished(out);
  let pass = 0;
  const other = (await fixture()).stderr.text();
  await assert.rejects(async () => {
    for await (const e of mergeRecordingStreams([() => source(pass++ ? other : text)]))
      assert.notEqual(e.type, "run.finished");
  }, /changed/);
});

import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildIndex, indexLines, inspectIndex, seekInput, writeIndex } from "../src/seek.js";
test("a single legacy checkpoint can be inspected and rebuilt in both formats", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-legacy-"));
  try {
    const path = join(dir, "events");
    const text = (await fixture()).stderr.text();
    await writeFile(path, text);
    const index = await buildIndex(path);
    assert.equal(index.data.points.length, 1);
    for (const body of [JSON.stringify(index), indexLines(index, 1000000).join("")]) {
      await writeFile(path + ".laqu-index", body);
      assert.equal((await inspectIndex(path)).status, "valid");
      const target = { field: "sequence" as const, value: 1 };
      assert.deepEqual(
        await seekInput(path, source("invalid"), target).toArray(),
        await seekInput(undefined, source(text), target).toArray(),
      );
      await writeIndex(path, 1024, 1000000, true);
      assert.equal((await inspectIndex(path)).format, "LQ3");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("paged and sequential bounded replay agree and omit whole-run summary", async () => {
  const text = (await fixture()).stderr.text();
  const dir = await mkdtemp(join(tmpdir(), "laqu-range-"));
  try {
    const path = join(dir, "events");
    await writeFile(path, text);
    const index = await buildIndex(path, 2);
    assert.throws(() => indexLines(index, 10));
    await writeFile(path + ".laqu-index", indexLines(index, 1000000).join(""));
    const target = {
      field: "sequence" as const,
      value: 5,
      end: index.data.points.at(-1)!.sequence,
      step: "b",
    };
    const rows = await seekInput(path, source("invalid"), target).toArray();
    assert.deepEqual(rows, await seekInput(undefined, source(text), target).toArray());
    assert.match(rows.join(""), /"stepId":"b"/);
    assert.doesNotMatch(rows.join(""), /"type":"summary"|"stepId":"a"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import {
  inspectTimingBaseline,
  compareTimingBaselines,
  mergeTimingBaselines,
} from "../src/events-entry.js";
test("repeated timing requires qualified samples, reports failures and checks earlier conflicting rows", async () => {
  const text = (await fixture()).stderr.text(),
    failed = (await fixture(true)).stderr.text();
  const b = await createRecordingTimingBaseline([source(text), source(text), source(failed)], {
    profile: "ci",
  });
  const q = inspectTimingBaseline(b);
  assert.equal(q.duplicatesIgnored, 1);
  assert.equal(q.steps[0]?.failed, 1);
  const inputs = [];
  for (let i = 0; i < 5; i++) inputs.push(source((await fixture()).stderr.text()));
  const a = await createRecordingTimingBaseline(inputs, { profile: "ci" });
  const policy = {
    version: 2 as const,
    rules: [{ workflowKey: "ci", executionTime: { maxIncreaseMs: 0, maxIncreasePercent: 0 } }],
  };
  assert.equal(compareTimingBaselines(a, a, policy).status, "pass");
  assert.equal(compareTimingBaselines(a, b, policy).status, "indeterminate");
  assert.equal(mergeTimingBaselines([a, b], 2).recordingCount, 2);
});

import {
  explainRecordingPolicy,
  formatRecordingPolicyExplanation,
  preflightRecordingPolicy,
} from "../src/events-entry.js";
test("explanation matches decision and preflight detects absent rules", async () => {
  const text = (await fixture()).stderr.text(),
    r = await compareRecordings(source(text), source(text));
  const p = { version: 2 as const, rules: [{ workflowKey: "ci", failOnNewFailure: true }] };
  const explanation = explainRecordingPolicy(r, p);
  assert.deepEqual(explanation.decision, evaluateRecordingPolicy(r, p));
  assert.match(formatRecordingPolicyExplanation(explanation, "markdown"), /ci \/ default/);
  assert.equal(
    (
      await preflightRecordingPolicy(source(text), {
        ...p,
        rules: [{ workflowKey: "missing", failOnNewFailure: true }],
      })
    ).ready,
    false,
  );
});

import { compareCriticalPaths, workflowProfiles } from "../src/events-entry.js";
test("path comparison separates queue, execution and retries", async () => {
  async function run(duration: number) {
    const t = createTestRecording();
    await t.runtime.workflow(
      [
        {
          title: "X",
          id: "x",
          task: () => {
            t.clock.advance(duration);
          },
        },
      ],
      { recordingKey: "ci" },
    );
    await t.close();
    return source(t.stderr.text());
  }
  const result = await compareCriticalPaths(await run(2), await run(13));
  assert.ok(result.workflows[0]?.complete);
  assert.equal(result.workflows[0]?.executionMs, 11);
  assert.equal(result.regressions[0]?.increaseMs, 11);
  const [w] = await workflowProfiles(await run(10));
  assert.equal(w?.parallelism.mean, 1);
});

import { traceJson } from "../src/export-entry.js";
test("trace export emits stable linked spans, decimal nanos and explicit fields only", async () => {
  const text = (await fixture()).stderr.text();
  async function exportText(s: string, logs = false) {
    let output = "";
    for await (const line of traceJson(source(s), { logs })) output += line;
    return output;
  }
  const json = await exportText(text);
  assert.equal(json, await exportText(text));
  const spans = JSON.parse(json).resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 7);
  assert.match(spans[0].traceId, /^[a-f0-9]{32}$/u);
  assert.match(spans[0].spanId, /^[a-f0-9]{16}$/u);
  assert.equal(spans[0].endTimeUnixNano, "10000000");
  assert.equal(spans.filter((s: { links?: unknown[] }) => s.links?.length).length, 1);
  const t = createTestRecording();
  t.runtime.log("private log");
  t.runtime.createTask("private title").succeed("private message");
  await t.close();
  assert.doesNotMatch(await exportText(t.stderr.text()), /private/);
  assert.match(await exportText(t.stderr.text(), true), /private log/);
  await assert.rejects(exportText(text.trim().split("\n").slice(0, -1).join("\n")), /verified/);
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFile, readdir } from "node:fs/promises";
test("native analysis CLI publishes complete artifacts, preserves existing files and supports stdin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-cli-v3-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const text = (await fixture()).stderr.text();
    function run(args: string, code = 0, input = "") {
      const child = spawnSync(process.execPath, [cli, ...args.split(" ")], {
        cwd: dir,
        input,
        encoding: "utf8",
      });
      assert.equal(child.status, code, args + " " + child.stderr);
      return child;
    }
    const write = (name: string, data: string) => writeFile(join(dir, name), data);
    await write("run", text);
    const withBom = "\uFEFF" + text;
    await write("bom", withBom);
    const expected = JSON.parse(run("inspect --coverage run").stdout);
    assert.equal(expected.integrity, "verified");
    assert.deepEqual(JSON.parse(run("inspect --coverage bom").stdout), expected);
    assert.deepEqual(JSON.parse(run("inspect --coverage -", 0, withBom).stdout), expected);
    assert.equal(JSON.parse(run("compare bom run").stdout).version, 2);
    await write("--help", text);
    await write("-run", text);
    await write(
      "--integrity",
      JSON.stringify({
        schema: "laqu.event",
        version: 1,
        type: "log",
        message: "ok",
        createdAt: 0,
      }),
    );
    assert.equal(JSON.parse(run("inspect -- --integrity").stdout).version, 1);
    assert.deepEqual(JSON.parse(run("inspect --coverage -- --help").stdout), expected);
    assert.equal(JSON.parse(run("inspect -- -run").stdout).integrity, "verified");
    run("inspect -run", 2);
    assert.equal(JSON.parse(run("compare -- --help -run").stdout).version, 2);
    run("baseline create --profile ci --output literal-base -- --help");
    run("merge --output literal-merged -- --help");
    assert.equal(JSON.parse(run("inspect literal-merged").stdout).integrity, "verified");
    run("merge --output invalid --unknown run", 2);
    run("baseline create --profile ci --output invalid --unknown run", 2);
    await write(
      "p",
      JSON.stringify({ version: 2, rules: [{ workflowKey: "ci", failOnNewFailure: true }] }),
    );
    assert.equal(
      JSON.parse(run("inspect --coverage -", 0, text).stdout).analysis.workflow,
      "complete",
    );
    run("index run --interval 2 --max-index-bytes 100000");
    assert.match(
      run("view run --step b --from-sequence 4 --to-sequence 100 --plain").stderr,
      /No final summary/,
    );
    run("analyze run --parallelism");
    run("analyze run run --critical-path-diff");
    run("compare run run --top-regressions 2");
    run("baseline create --profile ci run --output base");
    run("baseline inspect base --quality");
    run("policy validate p --recording run");
    const r = run(
      "compare run run --policy p --explain-json --summary-format markdown --summary-file report",
    );
    assert.equal(JSON.parse(r.stdout).decision.status, "pass");
    assert.match(await readFile(join(dir, "report"), "utf8"), /### Laqu comparison/);
    run("export run --format otlp-json --output traces");
    run("export run --format otlp-json --output traces", 2);
    assert.ok(JSON.parse(await readFile(join(dir, "traces"), "utf8")).resourceSpans.length);
    run(
      "export - --format otlp-json --output rejected",
      2,
      text.trim().split("\n").slice(0, -1).join("\n"),
    );
    assert.ok(
      (await readdir(dir)).every((name) => !name.includes("rejected") && !name.endsWith(".tmp")),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
