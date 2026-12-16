import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createLaqu, type LaquEvent, type RuntimeOptions } from "../src/index.js";
import { inspectRecording } from "../src/events-entry.js";
async function capture(options: RuntimeOptions = {}) {
  let text = "";
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    ...options,
    stderr: {
      write(chunk) {
        text += chunk;
        return true;
      },
    },
  });
  return {
    runtime,
    async finish() {
      await runtime.close();
      return text;
    },
  };
}
const source = (text: string) => Readable.from([text]);
const events = (text: string): LaquEvent[] =>
  text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
async function sample(options: RuntimeOptions = {}) {
  const { runtime, finish } = await capture(options);
  await runtime.workflow(
    [
      {
        id: "a",
        title: "A",
        retry: 1,
        task: async ({ attempt }) => {
          if (attempt === 1) throw new Error("retry");
        },
      },
      { id: "b", dependsOn: ["a"], title: "B", task: async () => {} },
    ],
    { recordingKey: "build" },
  );
  return finish();
}
test("sparse producer and workflow keys are rejected before writing invalid records", async () => {
  const sparse: string[] = [];
  sparse[1] = "main";
  await assert.rejects(
    capture({ recordingManifest: { runId: "run", producerId: "main", producers: sparse } }),
    /expected nonblank recording key/,
  );
  const { runtime, finish } = await capture();
  let calls = 0;
  const steps = [
    {
      id: "build",
      title: "Build",
      task() {
        calls++;
      },
    },
  ];
  await assert.rejects(
    runtime.workflow(steps, { recordingKey: "ci", workflowPath: sparse }),
    /expected nonblank recording key/,
  );
  assert.equal(calls, 0);
  await runtime.workflow(steps, { recordingKey: "ci", workflowPath: ["main"] });
  const text = await finish();
  assert.equal(calls, 1);
  assert.equal(events(text).filter((e) => e.type === "workflow.declared").length, 1);
  assert.equal((await inspectRecording(source(text))).integrity, "verified");
});

test("v2 journals seal empty runs and actual retry transitions", async () => {
  const empty = await (await capture({ format: "json" })).finish();
  assert.deepEqual(
    JSON.parse(empty).map((e: LaquEvent) => e.type),
    ["run.started", "run.finished"],
  );
  const text = await sample();
  assert.equal((await inspectRecording(source(text))).integrity, "verified");
  assert.deepEqual(
    events(text)
      .filter((e) => e.type === "attempt.finished")
      .map((e) => e.outcome),
    ["failed", "succeeded", "succeeded"],
  );
  await assert.rejects(
    inspectRecording(source(text.replace('"title":"A"', '"title":"X"'))),
    /identity|digest/,
  );
  await assert.rejects(
    inspectRecording(source(text.replace('"succeeded":3', '"succeeded":4'))),
    /summary/,
  );
});
test("scoped failure supersedes early success and updates are captured", async () => {
  const { runtime, finish } = await capture();
  await assert.rejects(
    runtime.task("scope", async (t) => {
      t.setMessage("hello");
      t.succeed();
      throw new Error("late");
    }),
  );
  const text = await finish();
  assert.equal((await inspectRecording(source(text))).tasks.failed, 1);
  assert.equal(events(text).filter((e) => e.type === "task.finished").length, 1);
  assert.ok(events(text).some((e) => e.type === "task.updated"));
});

import { inspectIntegrity } from "../src/events-entry.js";
test("recovery stops before a gap and never adds a footer", async () => {
  const lines = (await sample()).trim().split("\n");
  lines.splice(3, 2);
  const prefix: LaquEvent[] = [];
  const result = await inspectIntegrity(source(lines.join("\n")), async (e) => {
    prefix.push(e);
  });
  assert.deepEqual(result.gap, { from: 4, to: 5 });
  assert.equal(prefix.length, 3);
  assert.equal(
    (await inspectIntegrity(source(prefix.map((e) => JSON.stringify(e)).join("\n")))).integrity,
    "partial",
  );
  assert.equal((await inspectIntegrity(source(lines[0] + "\n{"))).integrity, "inconsistent");
});

import { compareRecordings, evaluateRecordingComparison } from "../src/events-entry.js";
test("independent step evidence survives task eviction and refuses truncated gates", async () => {
  const text = await sample();
  const r = await compareRecordings(source(text), source(text), { maxTasks: 2 });
  assert.equal(r.steps.matched.length, 2);
  assert.equal(r.candidate.evidence.peakActive, 2);
  const limited = await compareRecordings(source(text), source(text), { maxStepTasks: 1 });
  assert.equal(evaluateRecordingComparison(limited).status, "indeterminate");
});

test("repeat matching ignores creation order but preserves invocation and path", async () => {
  async function record(keys: string[]) {
    const { runtime, finish } = await capture();
    for (const invocationKey of keys)
      await runtime.workflow([{ title: "step", id: "a", task: async () => {} }], {
        recordingKey: "build",
        workflowPath: ["ci"],
        invocationKey,
      });
    return source(await finish());
  }
  const r = await compareRecordings(await record(["x", "y"]), await record(["y", "x"]));
  assert.deepEqual(
    r.steps.matched.map((s) => s.invocationKey),
    ["x", "y"],
  );
  assert.deepEqual(r.steps.matched[0]?.workflowPath, ["ci"]);
  assert.equal(
    (await compareRecordings(await record(["x"]), await record(["z"]))).steps.unresolved.length,
    2,
  );
});

import { criticalPaths } from "../src/events-entry.js";
import { longestPath } from "../src/critical-path.js";
test("critical path accounts for queue and retry waits without doubling dependency waits", async () => {
  const [result] = await criticalPaths(source(await sample()));
  assert.ok(result?.complete);
  assert.deepEqual(
    result.path.map((s) => s.id),
    ["a", "b"],
  );
  const plan = {
    workflowKey: "w",
    workflowPath: [],
    invocationKey: "i",
    steps: [
      { id: "c", dependsOn: ["a", "b"] },
      { id: "a", dependsOn: [] },
      { id: "b", dependsOn: [] },
    ],
  };
  const m = { attempts: 2, executionMs: 2, queueWaitMs: 1, retryWaitMs: 3, dependencyWaitMs: 20 };
  const path = longestPath(
    plan,
    new Map([
      ["a", m],
      ["b", { ...m, executionMs: 5 }],
      ["c", m],
    ]),
  );
  assert.ok(path.complete);
  assert.equal(path.durationMs, 15);
  assert.deepEqual(
    path.path.map((s) => s.id),
    ["b", "c"],
  );
  assert.equal(longestPath(plan, new Map()).complete, false);
});

import { evaluateRecordingPolicy } from "../src/events-entry.js";
test("failed-attempt budget catches a recovered failure", async () => {
  const text = await sample();
  const r = await compareRecordings(source(text), source(text));
  const rules = [{ workflowKey: "build", failOnNewFailure: true }];
  assert.equal(evaluateRecordingPolicy(r, { version: 2, rules }).status, "pass");
  const d = evaluateRecordingPolicy(r, {
    version: 2,
    rules,
    attemptPolicy: { maxFailedAttemptTimeMs: 0, maxFirstAttemptIncreasePercent: 0 },
  });
  assert.equal(d.status, "regression");
  assert.equal(d.attemptChecks.filter((x) => x.status === "regression").length, 1);
  assert.throws(() =>
    evaluateRecordingPolicy(r, {
      version: 2,
      rules,
      attemptPolicy: { maxFailedAttemptTimeMs: -1 },
    }),
  );
});

import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, seekInput } from "../src/seek.js";
test("indexed suffix reconstructs active deltas and stale indexes fall back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-seek-"));
  try {
    const path = join(dir, "run");
    const { runtime, finish } = await capture();
    const task = runtime.createTask("long");
    for (let i = 0; i < 1100; i++) task.setMessage("m" + i);
    task.succeed();
    const text = await finish();
    await writeFile(path, text);
    await writeFile(path + ".laqu-index", JSON.stringify(await buildIndex(path)));
    const target = { field: "sequence" as const, value: 1090 };
    const expected = await seekInput(undefined, source(text), target).toArray();
    assert.ok(expected.length > 5);
    assert.deepEqual(await seekInput(path, source("invalid"), target).toArray(), expected);
    await writeFile(path, text + "\n");
    assert.deepEqual(await seekInput(path, source(text), target).toArray(), expected);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import { mergeRecordings } from "../src/events-entry.js";
test("merge uses causal order, namespaces tasks, deduplicates and rejects missing/conflicting producers", async () => {
  const recordingManifest = { runId: "shared", producerId: "z", producers: ["a", "z"] };
  const a = await sample({
    recordingManifest: {
      ...recordingManifest,
      producerId: "a",
      causes: [{ producerId: "z", sequence: 2 }],
    },
  });
  const z = await sample({ recordingManifest });
  const merged = await mergeRecordings([() => source(a), () => source(z), () => source(z)]);
  assert.equal(merged[1]?.origin?.producerId, "z");
  const r = await inspectRecording(source(merged.map((e) => JSON.stringify(e)).join("\n")));
  assert.equal(r.integrity, "verified");
  assert.equal(r.tasks.total, 6);
  await assert.rejects(mergeRecordings([() => source(z)]), /missing producer/);
  const other = await sample({ recordingManifest });
  await assert.rejects(mergeRecordings([() => source(z), () => source(other)]), /conflict/);
});

import { mergeTimingBaselines, createRecordingTimingBaseline } from "../src/events-entry.js";
test("timing windows deduplicate identities and recompute exact median and MAD", async () => {
  const text = await sample();
  const base = await createRecordingTimingBaseline([source(text), source(text)], { profile: "ci" });
  assert.equal(base.recordingCount, 1);
  const { summarize } = await import("../src/samples.js");
  const rows = [1, 3, 6, 10, 99].map((executionMs, i) => ({
    ...base.samples[0]!,
    runId: "r" + i,
    measurements: [{ ...base.samples[0]!.measurements[0]!, executionMs }],
  }));
  const left = summarize("ci", rows.slice(0, 3)),
    right = summarize("ci", rows.slice(2));
  const result = mergeTimingBaselines([left, right], 3);
  assert.equal(result.recordingCount, 3);
  assert.equal(result.steps[0]?.medianExecutionMs, 10);
  assert.equal(result.steps[0]?.madExecutionMs, 4);
  assert.throws(() => mergeTimingBaselines([left, { ...right, steps: [] }]));
  assert.throws(() => mergeTimingBaselines([left, right], 0));
  const r = await compareRecordings(source(text), source(text));
  assert.equal(
    evaluateRecordingPolicy(
      r,
      {
        version: 2,
        rules: [
          { workflowKey: "build", executionTime: { maxIncreaseMs: 1, maxIncreasePercent: 10 } },
        ],
      },
      { profile: "ci", timingBaseline: base },
    ).status,
    "indeterminate",
  );
});

import { incrementalDecisions } from "../src/events-entry.js";
test("sealed scope decisions survive a partial run but never grant an overall pass", async () => {
  const text = await sample();
  const policy = { version: 2 as const, rules: [{ workflowKey: "build", failOnNewFailure: true }] };
  const output: object[] = [];
  const emit = async (row: object) => {
    output.push(row);
  };
  const partial = text.trim().split("\n").slice(0, -1).join("\n");
  const d = await incrementalDecisions(source(text), source(partial), policy, emit);
  assert.equal(d.status, "indeterminate");
  assert.equal(output.length, 3);
  assert.equal(Reflect.get(output[0]!, "phase"), "final");
  assert.equal(Reflect.get(output[0]!, "status"), "pass");
  assert.equal(
    (await incrementalDecisions(source(text), source(text), policy, emit)).status,
    "pass",
  );
  await assert.rejects(
    incrementalDecisions(
      source(text),
      source(text.replace(/"scopeDigest":"./u, '"scopeDigest":"xx')),
      policy,
      emit,
    ),
    /scope digest/,
  );
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("native CLI detection honors raised input line limits for files and stdin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-probe-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const input = " ".repeat(1_200_000) + (await sample());
    const limit = String(Buffer.byteLength(input.split("\n")[0]!));
    await writeFile(join(dir, "run"), input);
    for (const args of [
      ["inspect", "run"],
      ["inspect", "-"],
      ["compare", "run", "run"],
    ]) {
      const child = spawnSync(
        process.execPath,
        [cli, ...args, "--json", "--max-line-bytes", limit],
        {
          cwd: dir,
          input: args.includes("-") ? input : "",
          encoding: "utf8",
        },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(JSON.parse(child.stdout).version, 2);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("v2 detection applies the byte limit per line and preserves physical line numbers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-leading-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const prefix = (" ".repeat(600_000) + "\n").repeat(2);
    const input = prefix + (await sample());
    await writeFile(join(dir, "run"), input);
    function inspect(path: string, text: string, limit: number) {
      return spawnSync(
        process.execPath,
        [cli, "inspect", path, "--json", "--max-line-bytes", String(limit)],
        {
          cwd: dir,
          input: text,
          encoding: "utf8",
        },
      );
    }
    for (const path of ["run", "-"]) {
      const result = inspect(path, path === "-" ? input : "", 600_000);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).version, 2);
    }
    const invalid = inspect("-", input.trimEnd() + "\n{", 600_000);
    assert.equal(invalid.status, 2);
    assert.match(
      invalid.stderr,
      new RegExp("line " + (input.trimEnd().split("\n").length + 1) + ":"),
    );
    const oversized = inspect("-", " \n" + " ".repeat(1025) + "\n" + (await sample()), 1024);
    assert.equal(oversized.status, 2);
    assert.match(oversized.stderr, /line 2: record exceeds 1024 bytes/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("incremental CLI separates provisional scopes from a missing or corrupt final seal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-scope-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const text = await sample();
    await writeFile(join(dir, "before"), text);
    await writeFile(
      join(dir, "policy"),
      JSON.stringify({ version: 2, rules: [{ workflowKey: "build", failOnNewFailure: true }] }),
    );
    function compare(input: string) {
      const child = spawnSync(
        process.execPath,
        [cli, "compare", "before", "-", "--policy", "policy", "--incremental-decisions"],
        { cwd: dir, input, encoding: "utf8" },
      );
      assert.equal(child.status, 2, child.stderr);
      const rows = child.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      return { rows, stderr: child.stderr };
    }
    const lines = text.trim().split("\n");
    const last = JSON.parse(lines.pop()!);
    assert.equal(last.type, "run.finished");
    const partial = compare(
      lines
        .map((line) => {
          const event = JSON.parse(line);
          delete event.scopeDigest;
          return JSON.stringify(event);
        })
        .join("\n"),
    );
    assert.match(partial.stderr, /indeterminate comparison/);
    assert.deepEqual(
      partial.rows.map((row) => [row.schema, row.scope?.stepId, row.phase, row.status]),
      [
        ["laqu.scope-decision", "a", "provisional", "pass"],
        ["laqu.scope-decision", "b", "provisional", "pass"],
        ["laqu.compare-decision", undefined, "final", "indeterminate"],
      ],
    );
    assert.equal(partial.rows[2].issues[0].reason, "missing-final-summary");
    const corrupt = compare(
      [...lines, JSON.stringify({ ...last, contentDigest: "0".repeat(64) })].join("\n"),
    );
    assert.match(corrupt.stderr, /digest mismatch/);
    assert.deepEqual(
      corrupt.rows.map((row) => [row.schema, row.scope?.stepId, row.phase, row.status]),
      [
        ["laqu.scope-decision", "a", "final", "pass"],
        ["laqu.scope-decision", "b", "final", "pass"],
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native CLI chains migration, recovery, indexed replay, merge, sample updates and policy decisions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-native-"));
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    function run(args: string, code = 0, input = "") {
      const child = spawnSync(process.execPath, [cli, ...args.split(" ")], {
        encoding: "utf8",
        cwd: dir,
        input,
      });
      assert.equal(child.status, code, args + " " + child.stderr);
      return child;
    }
    const write = (name: string, data: string) => writeFile(join(dir, name), data);
    const text = await sample();
    await write("a", text);
    await write(
      "p1",
      JSON.stringify({ version: 1, rules: [{ workflowKey: "build", failOnNewFailure: true }] }),
    );
    assert.equal(JSON.parse(run("inspect -", 0, text).stdout).version, 2);
    assert.equal(JSON.parse(run("inspect --json a").stdout).version, 2);
    run("migrate policy p1 --output p");
    run("policy validate p --v2");
    run("migrate recording a --to-v1 --output old");
    run("migrate recording old --output migrated");
    assert.equal(JSON.parse(run("inspect migrated").stdout).integrity, "legacy");
    run("migrate recording old --output migrated", 2);
    assert.equal(JSON.parse(run("inspect a --integrity").stdout).integrity, "verified");
    assert.equal(JSON.parse(run("analyze a --critical-path").stdout).workflows[0].complete, true);
    run("recover - --output recovered", 0, text + "{");
    run("index recovered");
    assert.match(run("view recovered --from-sequence 2 --plain").stderr, /Recorded summary/u);
    run("merge a a --output combined");
    run("inspect combined --integrity");
    run("baseline create --profile ci a --output base");
    run("baseline update --baseline base --window 3 a --output next");
    assert.equal(JSON.parse(run("baseline merge base next").stdout).recordingCount, 1);
    const rows = run("compare a a --policy p --incremental-decisions").stdout.trim().split("\n");
    assert.equal(rows.length, 3);
    assert.equal(JSON.parse(rows.at(-1)!).status, "pass");
    run("compare a missing --policy p", 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native logs remain sealed across retention and display escaping", async () => {
  const { runtime, finish } = await capture({ retention: { maxLogs: 0 } });
  runtime.log("제작 :: ##[ \u001b\n");
  const text = await finish();
  assert.equal(
    events(text).find((e) => e.type === "log.recorded")?.message,
    "제작 :: ##[ \u001b\n",
  );
  assert.equal((await inspectRecording(source(text))).integrity, "verified");
});
