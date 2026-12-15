import { deepStrictEqual, match, strictEqual } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";

import { runBaselineCommand } from "../src/baseline-cli.js";
import { summaryEvent, type LaquTaskEvent } from "../src/legacy-events.js";
import { runCompareCommand } from "../src/inspect-cli.js";
import { createTestStream } from "../src/testing-stream.js";

const profile = "linux-x64/node22";
const key = { workflowKey: "build", stepId: "compile" };
const executionTime = { maxIncreaseMs: 10, maxIncreasePercent: 20 };

function step(
  createdAt: number,
  executionMs?: number,
  status: LaquTaskEvent["task"]["status"] = "succeeded",
  attempts = 1,
  identity = key,
  id = identity.stepId,
): LaquTaskEvent {
  return {
    schema: "laqu.event",
    version: 1,
    type: "task",
    createdAt,
    task: {
      id,
      title: id,
      depth: 0,
      status,
      workflowStep: identity,
      progress: { kind: "none" },
      ownProgress: { kind: "none" },
      ...(executionMs === undefined
        ? {}
        : {
            workflowStepMetrics: { attempts, executionMs, retryWaitMs: 0 },
          }),
    },
  };
}

function recording(...steps: LaquTaskEvent[]): string {
  const counts = {
    total: steps.length,
    running: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  };
  for (const { task } of steps) if (task.status !== "pending") counts[task.status]++;
  return [...steps, summaryEvent(counts, 500)].map((item) => JSON.stringify(item) + "\n").join("");
}

function io(input = "") {
  return {
    stdin: Readable.from([input]),
    stderr: createTestStream(),
    stdout: createTestStream(),
    env: {},
  };
}

async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "laqu-timing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("baseline create deduplicates decoded recordings and retains per-step median and MAD", async (t) => {
  const dir = await workspace(t);
  const policyPath = join(dir, "policy.json");
  const exact = { workflowKey: "build", stepId: "no-timing" };
  const odd = { workflowKey: "build", stepId: "odd" };
  const duplicateKey = { workflowKey: "build", stepId: "ambiguous" };
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      rules: [
        { workflowKey: "build", executionTime },
        { ...exact, failOnNewFailure: true },
      ],
    }),
  );
  const sources = [10, 20, 30, 40, 50, 100].map((ms, index) =>
    recording(
      step(index, ms),
      step(index, 1, "succeeded", 1, exact),
      step(index, 1, "succeeded", 1, { workflowKey: "other", stepId: "ignored" }),
      step(index, 99, "succeeded", 1, duplicateKey, "first"),
      step(index, 1, "succeeded", 1, duplicateKey, "second"),
      step(index, ms, index === 4 ? "failed" : "succeeded", index === 5 ? 0 : 1, odd),
    ),
  );
  const paths = sources.map((_source, index) => join(dir, `sample-${index}.ndjson`));
  await Promise.all(paths.map((path, index) => writeFile(path, sources[index]!)));
  const alias = sources[0]!
    .trimEnd()
    .split("\n")
    .map((line) => ` ${JSON.stringify({ ...JSON.parse(line), future: 1 })} \r\n`)
    .join("");
  const target = io(alias);
  strictEqual(
    await runBaselineCommand(
      [
        "baseline",
        "create",
        "--profile",
        profile,
        "--policy",
        policyPath,
        "--max-tasks",
        "1",
        ...paths,
        paths[0]!,
        "-",
      ],
      target,
    ),
    0,
    target.stderr.text(),
  );
  strictEqual(target.stderr.text(), "");
  deepStrictEqual(JSON.parse(target.stdout.text()), {
    schema: "laqu.timing-baseline",
    version: 1,
    profile,
    recordingCount: 6,
    duplicatesIgnored: 2,
    steps: [
      { ...key, sampleCount: 6, medianExecutionMs: 35, madExecutionMs: 15 },
      { ...odd, sampleCount: 4, medianExecutionMs: 25, madExecutionMs: 10 },
    ],
  });
});

test("timing artifact replaces only the execution-time reference and works with scoped evidence", async (t) => {
  const dir = await workspace(t);
  const policyPath = join(dir, "policy.json");
  const timingPath = join(dir, "timing.json");
  const baselinePath = join(dir, "single.ndjson");
  const other = { workflowKey: "other", stepId: "ignored" };
  const timings = [10, 20, 30, 40, 50];
  const paths = timings.map((_time, index) => join(dir, `run${index}.ndjson`));
  await Promise.all(
    paths.map((path, index) => writeFile(path, recording(step(index, timings[index])))),
  );
  const target = io();
  strictEqual(
    await runBaselineCommand(["baseline", "create", "--profile", profile, ...paths], target),
    0,
  );
  await writeFile(timingPath, target.stdout.text());
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      rules: [{ ...key, failOnNewFailure: true, maxAdditionalAttempts: 0, executionTime }],
    }),
  );
  await writeFile(
    baselinePath,
    recording(step(0, 1_000, "succeeded", 7), step(0, 20, "succeeded", 1, other)),
  );
  const args = [
    "compare",
    baselinePath,
    "-",
    "--policy",
    policyPath,
    "--explain-json",
    "--max-tasks",
    "1",
    "--max-step-tasks",
    "1",
    "--scoped-evidence",
    "--timing-baseline",
    timingPath,
    "--profile",
    profile,
  ];
  const regressed = io(recording(step(0, 41, "failed", 8), step(0, 20, "succeeded", 1, other)));
  strictEqual(await runCompareCommand(args, regressed), 1, regressed.stderr.text());
  strictEqual(regressed.stderr.text(), "");
  const explanation = JSON.parse(regressed.stdout.text());
  strictEqual(explanation.decision.status, "regression");
  deepStrictEqual(
    explanation.decision.violations.map(
      ({
        check,
        baseline,
        candidate,
      }: {
        check: string;
        baseline: unknown;
        candidate: unknown;
      }) => [check, baseline, candidate],
    ),
    [
      ["new-failure", "succeeded", "failed"],
      ["additional-attempts", 7, 8],
      ["execution-time", 30, 41],
    ],
  );
  deepStrictEqual(explanation.timingBaseline, {
    profile,
    candidateProfile: profile,
    recordingCount: 5,
  });
  deepStrictEqual(explanation.checks[2].timingBaseline, {
    sampleCount: 5,
    medianExecutionMs: 30,
    madExecutionMs: 10,
  });
  const boundary = io(recording(step(0, 40, "succeeded", 7), step(0, 20, "succeeded", 1, other)));
  strictEqual(await runCompareCommand(args, boundary), 0);
  strictEqual(JSON.parse(boundary.stdout.text()).decision.status, "pass");
});

test("timing comparisons block on insufficient samples, unmatched profiles or unavailable measurements", async (t) => {
  const dir = await workspace(t);
  const policyPath = join(dir, "policy.json");
  const timingPath = join(dir, "timing.json");
  const baselinePath = join(dir, "single.ndjson");
  const stats = { ...key, sampleCount: 5, medianExecutionMs: 0, madExecutionMs: 0 };
  const artifact = {
    schema: "laqu.timing-baseline",
    version: 1,
    profile,
    recordingCount: 5,
    duplicatesIgnored: 0,
    steps: [stats],
  };
  await writeFile(policyPath, JSON.stringify({ version: 1, rules: [{ ...key, executionTime }] }));
  await writeFile(baselinePath, recording(step(0)));
  const args = [
    "compare",
    baselinePath,
    "-",
    "--policy",
    policyPath,
    "--decision-json",
    "--timing-baseline",
    timingPath,
    "--profile",
    profile,
  ];
  for (const [code, reason, changes, time] of [
    [0, undefined, {}, 10],
    [1, undefined, {}, 11],
    [2, "timing-baseline-profile-mismatch", { profile: "other" }, 100],
    [2, "missing-timing-baseline-step", { steps: [] }, 100],
    [2, "insufficient-timing-samples", { steps: [{ ...stats, sampleCount: 4 }] }, 100],
    [2, "missing-metrics", {}, undefined],
  ] as const) {
    await writeFile(timingPath, JSON.stringify({ ...artifact, ...changes }));
    const target = io(recording(step(0, time)));
    strictEqual(await runCompareCommand(args, target), code);
    const decision = JSON.parse(target.stdout.text());
    strictEqual(decision.status, code === 0 ? "pass" : code === 1 ? "regression" : "indeterminate");
    strictEqual(decision.issues[0]?.reason, reason);
    if (reason !== undefined) match(target.stderr.text(), new RegExp(reason, "u"));
    else strictEqual(target.stderr.text(), "");
  }
});

test("baseline CLI rejects incomplete recordings and invalid artifacts before emitting results", async (t) => {
  const dir = await workspace(t);
  const policyPath = join(dir, "policy.json");
  const timingPath = join(dir, "timing.json");
  const missing = join(dir, "unread.ndjson");
  const incomplete = io(JSON.stringify(step(0, 10)));
  strictEqual(
    await runBaselineCommand(["baseline", "create", "--profile", profile, "-"], incomplete),
    2,
  );
  strictEqual(incomplete.stdout.text(), "");
  match(incomplete.stderr.text(), /recording 1: missing final summary/u);
  const manyTasks = Array.from({ length: 10_001 }, (_, index) =>
    step(index, 10, "succeeded", 1, { workflowKey: "build", stepId: `step-${index}` }),
  );
  const truncated = io(recording(...manyTasks));
  strictEqual(
    await runBaselineCommand(
      ["baseline", "create", "--profile", profile, "--max-tasks", "1", "-"],
      truncated,
    ),
    2,
  );
  strictEqual(truncated.stdout.text(), "");
  match(truncated.stderr.text(), /recording 1: truncated step evidence/u);
  const controller = new AbortController();
  controller.abort();
  const aborted = { ...io(), signal: controller.signal };
  strictEqual(
    await runBaselineCommand(["baseline", "create", "--profile", profile, "-"], aborted),
    130,
  );
  strictEqual(aborted.stdout.text(), "");
  strictEqual(aborted.stderr.text(), "");
  await writeFile(policyPath, JSON.stringify({ version: 1, rules: [{ ...key, executionTime }] }));
  const args = [
    "compare",
    missing,
    "-",
    "--policy",
    policyPath,
    "--decision-json",
    "--timing-baseline",
    timingPath,
    "--profile",
    profile,
  ];
  const stats = { ...key, sampleCount: 5, medianExecutionMs: 1, madExecutionMs: 1 };
  const base = {
    schema: "laqu.timing-baseline",
    version: 1,
    profile,
    recordingCount: 5,
    duplicatesIgnored: 0,
  };
  for (const [contents, diagnostic] of [
    [Buffer.from([255]), /valid UTF-8 JSON/u],
    [JSON.stringify({ ...base, version: 2, steps: [] }), /version 1/u],
    [JSON.stringify({ ...base, steps: [stats, stats] }), /duplicates a timing baseline step/u],
    [
      JSON.stringify({ ...base, steps: [{ ...stats, sampleCount: 6 }] }),
      /sampleCount must be an integer/u,
    ],
    [
      JSON.stringify({ ...base, steps: [{ ...stats, madExecutionMs: -1 }] }),
      /madExecutionMs must be a non-negative finite number/u,
    ],
  ] as const) {
    await writeFile(timingPath, contents);
    const target = io();
    strictEqual(await runCompareCommand(args, target), 2);
    strictEqual(target.stdout.text(), "");
    strictEqual(target.stdin.readableDidRead, false);
    match(target.stderr.text(), diagnostic);
  }
});

test("baseline validation distinguishes structural validity from readiness", async (t) => {
  const dir = await workspace(t);
  const file = join(dir, "ref.json");
  for (const n of [0, 4, 5]) {
    await writeFile(
      file,
      JSON.stringify({
        schema: "laqu.timing-baseline",
        version: 1,
        profile,
        recordingCount: 5,
        duplicatesIgnored: 0,
        steps: n ? [{ ...key, sampleCount: n, medianExecutionMs: 0, madExecutionMs: 0 }] : [],
      }),
    );
    for (const strict of [false, true]) {
      const target = io();
      strictEqual(
        await runBaselineCommand(
          ["baseline", "validate", file, ...(strict ? ["--require-ready"] : [])],
          target,
        ),
        strict && n < 5 ? 2 : 0,
      );
      const report = JSON.parse(target.stdout.text());
      strictEqual(report.ready, n === 5);
      strictEqual(report.insufficientSteps.length, n === 4 ? 1 : 0);
    }
    const mismatch = io();
    strictEqual(
      await runBaselineCommand(
        ["baseline", "validate", file, "--profile", "other", "--require-ready"],
        mismatch,
      ),
      2,
    );
    strictEqual(JSON.parse(mismatch.stdout.text()).profileMatches, false);
  }
});

test("public timing API builds, validates and evaluates the same baseline", async () => {
  const api = await import("../src/legacy-events.js");
  const policy = { version: 1, rules: [{ ...key, executionTime }] } as const;
  const timingBaseline = await api.createRecordingTimingBaseline(
    [1, 2, 3, 4, 5, 5].map((ms) => Readable.from([recording(step(ms, ms))])),
    { profile, policy },
  );
  strictEqual(timingBaseline.duplicatesIgnored, 1);
  strictEqual(api.validateRecordingTimingBaseline(timingBaseline, { profile }).ready, true);
  const report = await api.compareRecordings(
    Readable.from([recording(step(0, 100))]),
    Readable.from([recording(step(1, 30))]),
    { stepMetrics: true },
  );
  const decision = api.evaluateRecordingPolicy(report, policy, { timingBaseline, profile });
  strictEqual(decision.status, "regression");
  deepStrictEqual(
    api.explainRecordingPolicy(report, policy, { timingBaseline, profile }).decision,
    decision,
  );
});

test("recorded environment follows the baseline and guards comparisons", async () => {
  const api = await import("../src/legacy-events.js");
  const source = (nodeMajor: number) =>
    Readable.from([
      recording(step(0, 1)).replace(
        '"type":"summary"',
        '"type":"summary","recordingEnvironment":{"nodeMajor":' + nodeMajor + "}",
      ),
    ]);
  const timingBaseline = await api.createRecordingTimingBaseline([source(22)], { profile });
  deepStrictEqual(timingBaseline.environment, { nodeMajor: 22 });
  const report = await api.compareRecordings(source(22), source(24), { stepMetrics: true });
  const explained = api.explainRecordingPolicy(
    report,
    { version: 1, rules: [{ ...key, executionTime }] },
    { profile, timingBaseline },
  );
  strictEqual(explained.decision.issues[0]?.reason, "timing-baseline-environment-mismatch");
  deepStrictEqual(explained.timingBaseline?.environmentDifferences, ["nodeMajor"]);
});

test("repeated candidates deduplicate and block on any excluded sample", async (t) => {
  const dir = await workspace(t),
    file = join(dir, "baseline"),
    rules = join(dir, "policy");
  await writeFile(rules, JSON.stringify({ version: 1, rules: [{ ...key, executionTime }] }));
  const paths = [1, 2, 3, 4, 5].map((i) => join(dir, String(i)));
  for (const [i, path] of paths.entries()) await writeFile(path, recording(step(i, 1)));
  const base = io();
  strictEqual(
    await runBaselineCommand(["baseline", "create", "--profile", profile, ...paths], base),
    0,
  );
  await writeFile(file, base.stdout.text());
  const args = [
    "compare-timing",
    "--baseline",
    file,
    "--profile",
    profile,
    "--policy",
    rules,
    ...paths,
    paths[0]!,
  ];
  for (const [ms, code] of [
    [1, 0],
    [100, 1],
  ] as const) {
    for (const [i, path] of paths.entries()) await writeFile(path, recording(step(i, ms)));
    const target = io();
    strictEqual(await runBaselineCommand(args, target), code, target.stderr.text());
    strictEqual(JSON.parse(target.stdout.text()).duplicatesIgnored, 1);
  }
  const failed = io(recording(step(6, 1, "failed")));
  strictEqual(await runBaselineCommand([...args, "-"], failed), 2);
  const result = JSON.parse(failed.stdout.text());
  strictEqual(result.status, "indeterminate");
  strictEqual(result.checks[0].quality.failed, 1);
});

test("MAD thresholds require stable statistics and strict increases", async () => {
  const api = await import("../src/legacy-events.js");
  const runs = [80, 90, 100, 110, 120].map((ms) => Readable.from([recording(step(ms, ms))]));
  const timingBaseline = await api.createRecordingTimingBaseline(runs, { profile });
  for (const [ms, limit, status] of [
    [130, 0.1, "pass"],
    [131, 0.1, "regression"],
    [150, 0.09, "indeterminate"],
  ] as const) {
    const report = await api.compareRecordings(
      Readable.from([recording(step(0, 100))]),
      Readable.from([recording(step(1, ms))]),
      { stepMetrics: true },
    );
    const policy = {
      version: 1,
      rules: [
        { ...key, executionTime: { ...executionTime, madMultiplier: 3, maxRelativeMad: limit } },
      ],
    } as const;
    strictEqual(
      api.evaluateRecordingPolicy(report, policy, { timingBaseline, profile }).status,
      status,
    );
    strictEqual(
      api.evaluateRecordingPolicy(report, policy).issues[0]?.reason,
      "missing-timing-statistics",
    );
  }
});
