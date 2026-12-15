import { deepStrictEqual, match, strictEqual, throws } from "node:assert";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import {
  compareRecordings,
  evaluateRecordingPolicy,
  explainRecordingPolicy,
  summaryEvent,
  type LaquWorkflowStepMetrics,
  type LaquTaskEvent,
  type RecordingComparisonPolicy,
  type RecordingPolicyRule,
} from "../src/legacy-events.js";
import { runCompareCommand } from "../src/inspect-cli.js";
import { runPolicyCommand } from "../src/policy-cli.js";
import { compileRecordingPolicy } from "../src/recording-policy.js";
import { createTestStream } from "../src/testing-stream.js";

function step(
  stepId: string,
  status: LaquTaskEvent["task"]["status"] = "succeeded",
  metrics?: LaquWorkflowStepMetrics,
  workflowKey = "build",
  id = `${workflowKey}/${stepId}`,
): LaquTaskEvent {
  return {
    schema: "laqu.event",
    version: 1,
    createdAt: 1,
    type: "task",
    task: {
      id,
      title: id,
      status,
      depth: 0,
      progress: { kind: "none" },
      ownProgress: { kind: "none" },
      workflowStep: { workflowKey, stepId },
      ...(metrics === undefined ? {} : { workflowStepMetrics: metrics }),
    },
  };
}

function recording(tasks: LaquTaskEvent[], final = true): string {
  const counts = {
    total: tasks.length,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };
  for (const { task } of tasks) if (task.status !== "pending") counts[task.status]++;
  return [...tasks, ...(final ? [summaryEvent(counts, 2)] : [])]
    .map((event) => `${JSON.stringify(event)}\n`)
    .join("");
}

function input(text: string) {
  return Readable.from([text]);
}

function policy(...rules: RecordingPolicyRule[]): RecordingComparisonPolicy {
  return { version: 1, rules };
}

function metrics(executionMs: number, attempts = 1): LaquWorkflowStepMetrics {
  return { attempts, executionMs, retryWaitMs: 0 };
}

function io(text: string) {
  return { stdin: input(text), stderr: createTestStream(), stdout: createTestStream(), env: {} };
}

test("execution thresholds require both limits to be exceeded and use milliseconds at zero baseline", async () => {
  const rules = policy({
    workflowKey: "build",
    executionTime: { maxIncreaseMs: 20, maxIncreasePercent: 25 },
  });
  for (const [baseline, candidate, status] of [
    [100, 125, "pass"],
    [50, 70, "pass"],
    [100, 126, "regression"],
    [0, 20, "pass"],
    [0, 21, "regression"],
    [100, 10, "pass"],
    [Number.MIN_VALUE, 25, "regression"],
  ] as const) {
    const report = await compareRecordings(
      input(recording([step("compile", "succeeded", metrics(baseline))])),
      input(recording([step("compile", "succeeded", metrics(candidate))])),
      { stepMetrics: true },
    );
    const decision = evaluateRecordingPolicy(report, rules);
    deepStrictEqual(decision, {
      schema: "laqu.compare-decision",
      version: 1,
      status,
      issues: [],
      violations:
        status === "pass"
          ? []
          : [
              {
                rule: 1,
                workflowKey: "build",
                stepId: "compile",
                check: "execution-time",
                baseline,
                candidate,
              },
            ],
    });
    const explanation = explainRecordingPolicy(report, rules);
    const percent = baseline === 0 ? null : ((candidate - baseline) / baseline) * 100;
    deepStrictEqual(explanation.decision, decision);
    deepStrictEqual(explanation.checks, [
      {
        rule: 1,
        workflowKey: "build",
        stepId: "compile",
        check: "execution-time",
        status,
        baseline,
        candidate,
        increaseMs: candidate - baseline,
        increasePercent: percent !== null && Number.isFinite(percent) ? percent : null,
        maxIncreaseMs: 20,
        maxIncreasePercent: 25,
      },
    ]);
  }
});

test("policy uses exact rules in preference to workflow rules and ignores unrelated workflow changes", async () => {
  const baseline = recording([
    step("lint", "failed"),
    step("compile", "succeeded", metrics(100, 1)),
    step("unrelated", "succeeded", undefined, "publish"),
  ]);
  const candidate = recording([
    step("lint", "failed"),
    step("compile", "failed", metrics(100, 3)),
    step("unrelated", "failed", undefined, "publish"),
    step("added", "failed", undefined, "publish"),
  ]);
  const report = await compareRecordings(input(baseline), input(candidate), { stepMetrics: true });
  const policies = policy(
    { workflowKey: "build", failOnNewFailure: true },
    { workflowKey: "build", stepId: "compile", maxAdditionalAttempts: 1 },
  );
  const before = structuredClone(report);
  const decision = evaluateRecordingPolicy(report, policies);
  strictEqual(decision.status, "regression");
  deepStrictEqual(decision.issues, []);
  deepStrictEqual(decision.violations, [
    {
      rule: 2,
      workflowKey: "build",
      stepId: "compile",
      check: "additional-attempts",
      baseline: 1,
      candidate: 3,
    },
  ]);
  strictEqual(
    evaluateRecordingPolicy(
      report,
      policy({ workflowKey: "build", stepId: "compile", maxAdditionalAttempts: 2 }),
    ).status,
    "pass",
  );
  deepStrictEqual(report, before);
});

test("missing scope, unresolved scoped step and absent metrics take priority over a known regression", async () => {
  const baseline = recording([
    step("compile", "succeeded", metrics(5, 2)),
    step("test"),
    step("lint", "succeeded", metrics(0, 0)),
  ]);
  const candidate = recording([
    step("compile", "failed"),
    step("lint", "succeeded", metrics(0, 0)),
  ]);
  const report = await compareRecordings(input(baseline), input(candidate), { stepMetrics: true });
  const rules = policy(
    { workflowKey: "build", failOnNewFailure: true, maxAdditionalAttempts: 0 },
    { workflowKey: "publish", stepId: "upload", failOnNewFailure: true },
  );
  const decision = evaluateRecordingPolicy(report, rules);
  strictEqual(decision.status, "indeterminate");
  deepStrictEqual(decision.issues, [
    { rule: 1, workflowKey: "build", stepId: "compile", reason: "missing-metrics" },
    { rule: 1, workflowKey: "build", stepId: "test", reason: "unresolved-step" },
    { rule: 2, workflowKey: "publish", stepId: "upload", reason: "missing-scope" },
  ]);
  deepStrictEqual(decision.violations, [
    {
      rule: 1,
      workflowKey: "build",
      stepId: "compile",
      check: "new-failure",
      baseline: "succeeded",
      candidate: "failed",
    },
  ]);
  const explanation = explainRecordingPolicy(report, rules);
  deepStrictEqual(explanation.decision, decision);
  deepStrictEqual(explanation.checks, [
    {
      rule: 1,
      workflowKey: "build",
      stepId: "compile",
      check: "new-failure",
      status: "regression",
      baseline: "succeeded",
      candidate: "failed",
    },
    {
      rule: 1,
      workflowKey: "build",
      stepId: "compile",
      check: "additional-attempts",
      status: "blocked",
      baseline: 2,
      candidate: null,
      increase: null,
      maxAdditionalAttempts: 0,
    },
    {
      rule: 1,
      workflowKey: "build",
      stepId: "lint",
      check: "new-failure",
      status: "pass",
      baseline: "succeeded",
      candidate: "succeeded",
    },
    {
      rule: 1,
      workflowKey: "build",
      stepId: "lint",
      check: "additional-attempts",
      status: "pass",
      baseline: 0,
      candidate: 0,
      increase: 0,
      maxAdditionalAttempts: 0,
    },
  ]);
  deepStrictEqual(explanation.unresolvedSteps, [
    {
      rule: 1,
      workflowKey: "build",
      stepId: "test",
      baseline: { state: "known", status: "succeeded" },
      candidate: { state: "missing" },
    },
  ]);
  const noMetricsSection = await compareRecordings(input(baseline), input(candidate), {
    byStep: true,
  });
  deepStrictEqual(
    evaluateRecordingPolicy(
      noMetricsSection,
      policy({ workflowKey: "build", stepId: "compile", maxAdditionalAttempts: 0 }),
    ).issues,
    [{ rule: 1, workflowKey: "build", stepId: "compile", reason: "missing-metrics" }],
  );
});

test("policy shares global evidence requirements and can use independently retained step evidence", async () => {
  const rules = policy({ workflowKey: "build", stepId: "compile", failOnNewFailure: true });
  const baseline = recording([step("compile"), step("lint")]);
  const changed = [step("compile", "failed"), step("lint")];
  const candidate = recording(changed);
  for (const [report, reason] of [
    [
      await compareRecordings(input(baseline), input(recording(changed, false)), { byStep: true }),
      "missing-final-summary",
    ],
    [await compareRecordings(input(baseline), input(candidate)), "missing-step-comparison"],
    [
      await compareRecordings(input(baseline), input(candidate), { byStep: true, maxTasks: 1 }),
      "truncated-steps",
    ],
  ] as const) {
    const decision = evaluateRecordingPolicy(report, rules);
    strictEqual(decision.status, "indeterminate");
    deepStrictEqual(decision.issues, [{ reason }]);
    const explanation = explainRecordingPolicy(report, rules);
    deepStrictEqual(explanation.decision, decision);
    deepStrictEqual(explanation.checks, []);
    deepStrictEqual(explanation.unresolvedSteps, []);
    deepStrictEqual(explanation.inputs, {
      baseline: {
        hasFinalSummary: true,
        stepsTruncated: reason === "missing-step-comparison" ? null : reason === "truncated-steps",
      },
      candidate: {
        hasFinalSummary: reason !== "missing-final-summary",
        stepsTruncated: reason === "missing-step-comparison" ? null : reason === "truncated-steps",
      },
    });
  }
  const retained = await compareRecordings(input(baseline), input(candidate), {
    retainSteps: true,
    maxTasks: 1,
  });
  strictEqual(evaluateRecordingPolicy(retained, rules).status, "regression");
  const duplicate = await compareRecordings(
    input(baseline),
    input(recording([...changed, step("compile", "succeeded", undefined, "build", "duplicate")])),
    { retainSteps: true },
  );
  deepStrictEqual(evaluateRecordingPolicy(duplicate, rules).issues, [
    { rule: 1, workflowKey: "build", stepId: "compile", reason: "unresolved-step" },
  ]);
});

test("policy validation rejects unknown, duplicate, and invalid rules", () => {
  const valid = { workflowKey: "build", failOnNewFailure: true };
  for (const [value, error] of [
    [{ version: 2, rules: [valid] }, /version/u],
    [{ version: 1, rules: [] }, /non-empty array/u],
    [{ version: 1, rules: [valid, valid] }, /duplicates a workflow/u],
    [
      {
        version: 1,
        rules: [
          { ...valid, stepId: "x" },
          { ...valid, stepId: "x" },
        ],
      },
      /duplicates a step/u,
    ],
    [{ version: 1, rules: [{ ...valid, maxAdditionalAttempt: 1 }] }, /unknown property/u],
    [
      { version: 1, rules: [{ workflowKey: "build", failOnNewFailure: false }] },
      /at least one check/u,
    ],
    [{ version: 1, rules: [{ ...valid, maxAdditionalAttempts: 0.1 }] }, /safe integer/u],
    [
      { version: 1, rules: [{ ...valid, executionTime: { maxIncreaseMs: 1 } }] },
      /maxIncreasePercent/u,
    ],
    [
      {
        version: 1,
        rules: [{ ...valid, executionTime: { maxIncreaseMs: Infinity, maxIncreasePercent: 1 } }],
      },
      /maxIncreaseMs/u,
    ],
  ] as const)
    throws(() => compileRecordingPolicy(value), error);
});

test("policy CLI returns the same structured decision as the API and preserves raw comparison output", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, "baseline.ndjson");
  const policyPath = join(directory, "policy file.json");
  const stepId = "compile::\u001b[2J";
  const baseline = recording([step(stepId, "succeeded", metrics(10, 1))]);
  const rules = policy({ workflowKey: "build", stepId, maxAdditionalAttempts: 0 });
  await writeFile(baselinePath, baseline);
  await writeFile(policyPath, JSON.stringify(rules));
  for (const [candidate, code] of [
    [baseline, 0],
    [recording([step(stepId, "succeeded", metrics(10, 2))]), 1],
    [recording([step(stepId)]), 2],
  ] as const) {
    const report = await compareRecordings(input(baseline), input(candidate), {
      stepMetrics: true,
    });
    const expected = evaluateRecordingPolicy(report, rules);
    const args = ["compare", baselinePath, "-", "--policy", policyPath];
    const structured = io(candidate);
    strictEqual(await runCompareCommand([...args, "--decision-json"], structured), code);
    strictEqual(structured.stdout.text().includes("::"), false);
    strictEqual(structured.stdout.text().includes("\u001b"), false);
    deepStrictEqual(JSON.parse(structured.stdout.text()), expected);
    const raw = io(candidate);
    const legacy = io(candidate);
    strictEqual(await runCompareCommand(args, raw), code);
    strictEqual(
      await runCompareCommand(["compare", baselinePath, "-", "--step-metrics"], legacy),
      0,
    );
    strictEqual(raw.stdout.text(), legacy.stdout.text());
    strictEqual(raw.stderr.text(), structured.stderr.text());
    const explained = io(candidate);
    strictEqual(await runCompareCommand([...args, "--explain-json"], explained), code);
    strictEqual(explained.stderr.text(), structured.stderr.text());
    strictEqual(explained.stdout.text().includes("::"), false);
    strictEqual(explained.stdout.text().includes("\u001b"), false);
    deepStrictEqual(JSON.parse(explained.stdout.text()), explainRecordingPolicy(report, rules));
    if (code === 2) match(raw.stderr.text(), /missing-metrics \(rule 1\)/u);
    else strictEqual(raw.stderr.text(), "");
  }
});

test("invalid policy CLI inputs fail before attempting to read recordings", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-invalid-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "policy.json");
  const args = ["compare", join(directory, "missing-baseline.ndjson"), "-"];
  for (const [options, diagnostic] of [
    [["--decision-json"], /requires --policy/u],
    [["--explain-json"], /requires --policy/u],
    [["--scoped-evidence"], /requires --policy with --decision-json or --explain-json/u],
    [["--scoped-evidence", "--policy", path], /requires --policy with/u],
    [["--max-step-identities", "1"], /identity limits require --scoped-evidence/u],
    [["--max-step-identity-bytes", "0"], /requires an integer/u],
    [["--decision-json", "--explain-json", "--policy", path], /choose either/u],
    [["--policy"], /requires a local JSON file/u],
    [["--policy", "-"], /requires a local JSON file/u],
    [["--policy", path, "--fail-on-new-failure"], /cannot be combined/u],
    [["--policy", path], /cannot read comparison policy/u],
  ] as const) {
    const target = io("");
    strictEqual(await runCompareCommand([...args, ...options], target), 2);
    strictEqual(target.stdout.text(), "");
    match(target.stderr.text(), diagnostic);
  }
  for (const [contents, diagnostic] of [
    [" ".repeat(1_048_577), /policy file exceeds 1048576 bytes/u],
    [Buffer.from([0xff]), /valid UTF-8 JSON/u],
    ["{ secret parse input", /valid UTF-8 JSON/u],
    ['{"version":1,"rules":[]}', /policy.rules must be a non-empty array/u],
  ] as const) {
    await writeFile(path, contents);
    const target = io("");
    strictEqual(await runCompareCommand([...args, "--policy", path, "--decision-json"], target), 2);
    strictEqual(target.stdout.text(), "");
    strictEqual(target.stderr.text().includes("secret parse input"), false);
    match(target.stderr.text(), diagnostic);
    const preflight = io("");
    strictEqual(await runPolicyCommand(["policy", "validate", path], preflight), 2);
    strictEqual(preflight.stdout.text(), "");
    strictEqual(preflight.stderr.text(), target.stderr.text());
  }
});

test("policy-scoped CLI retains matching step metrics after eviction without charging unrelated keys", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-scoped-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, "baseline.ndjson");
  const policyPath = join(directory, "policy.json");
  const unrelated = [
    step("other-build-step"),
    ...Array.from({ length: 12 }, (_, index) =>
      step(`other-${index}`, "failed", undefined, "other"),
    ),
  ];
  const baseline = recording([step("compile", "succeeded", metrics(7)), ...unrelated]);
  const candidate = recording([step("compile", "failed", metrics(12)), ...unrelated]);
  const exact = {
    workflowKey: "build",
    stepId: "compile",
    failOnNewFailure: true,
    executionTime: { maxIncreaseMs: 3, maxIncreasePercent: 10 },
  } as const;
  const rules = policy(exact);
  await writeFile(baselinePath, baseline);
  await writeFile(policyPath, JSON.stringify(rules));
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
    "--max-step-bytes",
    "32",
  ];
  const raw = io(candidate);
  strictEqual(await runCompareCommand(args, raw), 2);
  match(raw.stderr.text(), /truncated-steps/u);
  const scoped = io(candidate);
  strictEqual(await runCompareCommand([...args, "--scoped-evidence"], scoped), 1);
  strictEqual(scoped.stderr.text(), "");
  const expected = await compareRecordings(input(baseline), input(candidate), {
    stepMetrics: true,
  });
  deepStrictEqual(JSON.parse(scoped.stdout.text()), explainRecordingPolicy(expected, rules));

  await writeFile(
    policyPath,
    JSON.stringify(policy(exact, { workflowKey: "build", failOnNewFailure: true })),
  );
  const tooSmall = io(candidate);
  strictEqual(await runCompareCommand([...args, "--scoped-evidence"], tooSmall), 2);
  match(tooSmall.stderr.text(), /truncated-steps/u);
  const broad = io(candidate);
  const wider = args.slice(0, -4);
  strictEqual(await runCompareCommand([...wider, "--scoped-evidence"], broad), 1);
  deepStrictEqual(
    JSON.parse(broad.stdout.text()),
    explainRecordingPolicy(
      expected,
      policy(exact, { workflowKey: "build", failOnNewFailure: true }),
    ),
  );
});

test("policy-scoped CLI detects ambiguous or re-used selected identities and exhausted ID history", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-scoped-identities-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const baselinePath = join(directory, "baseline.ndjson");
  const policyPath = join(directory, "policy.json");
  const selected = step("compile", "succeeded", undefined, "build", "빌드");
  const other = step("noise", "succeeded", undefined, "other", "x");
  const noise = step("noise", "succeeded", undefined, "other", "빌드");
  const { workflowStep: _workflowStep, ...unkeyedTask } = noise.task;
  const unkeyed = { ...noise, task: unkeyedTask };
  const baseline = recording([selected, other]);
  await writeFile(baselinePath, baseline);
  await writeFile(
    policyPath,
    JSON.stringify(
      policy({
        workflowKey: "build",
        stepId: "compile",
        failOnNewFailure: true,
      }),
    ),
  );
  const args = [
    "compare",
    baselinePath,
    "-",
    "--policy",
    policyPath,
    "--decision-json",
    "--scoped-evidence",
    "--max-tasks",
    "1",
  ];
  for (const [candidate, limits, issue] of [
    [baseline, ["--max-step-identities", "2", "--max-step-identity-bytes", "7"], undefined],
    [baseline, ["--max-step-identities", "1"], "truncated-steps"],
    [baseline, ["--max-step-identity-bytes", "6"], "truncated-steps"],
    [recording([unkeyed, other, selected]), [], "truncated-steps"],
    [recording([selected, other, unkeyed]), [], "truncated-steps"],
    [recording([selected, other, selected]), [], "truncated-steps"],
    [recording([selected, other, step("compile")]), [], "unresolved-step"],
    [recording([other, selected, other]), [], undefined],
    [recording([other]), [], "unresolved-step"],
  ] as const) {
    const target = io(candidate);
    strictEqual(await runCompareCommand([...args, ...limits], target), issue === undefined ? 0 : 2);
    const decision = JSON.parse(target.stdout.text());
    strictEqual(decision.status, issue === undefined ? "pass" : "indeterminate");
    strictEqual(decision.issues[0]?.reason, issue);
  }
  const malformed = io(
    recording([selected, other, { ...other, task: { ...other.task, depth: 1 } }]),
  );
  strictEqual(await runCompareCommand(args, malformed), 2);
  strictEqual(malformed.stdout.text(), "");
  match(malformed.stderr.text(), /candidate: line 3: task depth changed/u);
});

test("policy validate accepts an exact-limit UTF-8 policy with no recording input", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-policy-validation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "policy with spaces.json");
  const text = "\ufeff" + JSON.stringify(policy({ workflowKey: "빌드", maxAdditionalAttempts: 0 }));
  await writeFile(path, text + " ".repeat(1_048_576 - Buffer.byteLength(text)));
  const target = {
    ...io(""),
    stdin: new Readable({
      read() {
        throw new Error("validation attempted to read stdin");
      },
    }),
  };
  strictEqual(await runPolicyCommand(["policy", "validate", path], target), 0);
  strictEqual(target.stdin.readableDidRead, false);
  strictEqual(target.stderr.text(), "");
  deepStrictEqual(JSON.parse(target.stdout.text()), {
    schema: "laqu.policy-validation",
    version: 1,
    ruleCount: 1,
    requiresMetrics: true,
  });
  const controller = new AbortController();
  controller.abort();
  const aborted = { ...io(""), signal: controller.signal };
  strictEqual(await runPolicyCommand(["policy", "validate", path], aborted), 130);
  strictEqual(aborted.stdout.text(), "");
  strictEqual(aborted.stderr.text(), "");
});

test("diagnostics identify the first step loss per input", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "base");
  await writeFile(file, recording([step("a")]));
  for (const [flags, reason, option] of [
    [["--max-tasks", "1"], "keyed-task-evicted", "--retain-steps"],
    [["--max-step-tasks", "1"], "step-task-limit", "--max-step-tasks"],
    [["--max-step-bytes", "25"], "step-byte-limit", "--max-step-bytes"],
    [["--max-tasks", "1", "--retain-steps"], "identity-reused", null],
  ] as const) {
    const target = io(recording([step("a"), step("b"), step("a")]));
    strictEqual(
      await runCompareCommand(["compare", file, "-", "--diagnostics-json", ...flags], target),
      0,
    );
    const { inputs } = JSON.parse(target.stdout.text());
    strictEqual(inputs.baseline.reason, null);
    strictEqual(inputs.candidate.reason, reason);
    strictEqual(inputs.candidate.option, option);
  }
});

test("wait policies require recorded data and respect equality", async () => {
  const rules = policy({
    workflowKey: "build",
    maxQueueWaitIncreaseMs: 3,
    maxRetryWaitIncreaseMs: 1,
  });
  const run = (q?: number) =>
    input(
      recording([
        step("a", "succeeded", {
          ...metrics(1),
          retryWaitMs: q ?? 0,
          ...(q === undefined ? {} : { queueWaitMs: q }),
        }),
      ]),
    );
  const compare = async (q?: number) =>
    explainRecordingPolicy(await compareRecordings(run(0), run(q), { stepMetrics: true }), rules);
  strictEqual((await compare()).decision.status, "indeterminate");
  deepStrictEqual(
    (await compare(3)).decision.violations.map((v) => v.check),
    ["retry-wait"],
  );
  deepStrictEqual(
    (await compare(4)).decision.violations.map((v) => v.check),
    ["queue-wait", "retry-wait"],
  );
});

test("summaries preserve raw stdout, escape Markdown and propagate output errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "laqu-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "base"),
    rules = join(dir, "policy"),
    summary = join(dir, "summary.md");
  const id = "compile|::error::<>";
  await writeFile(file, recording([step(id)]));
  await writeFile(rules, JSON.stringify(policy({ workflowKey: "build", failOnNewFailure: true })));
  const args = ["compare", file, "-", "--policy", rules];
  const candidate = recording([step(id, "failed")]);
  const plain = io(candidate),
    out = io(candidate);
  strictEqual(await runCompareCommand(args, plain), 1);
  strictEqual(await runCompareCommand([...args, "--summary-file", summary], out), 1);
  strictEqual(out.stdout.text(), plain.stdout.text());
  const body = await readFile(summary, "utf8");
  match(body, /regression/u);
  strictEqual(body.includes("::"), false);
  strictEqual(body.includes("<>"), false);
  const github = { ...io(candidate), env: { GITHUB_STEP_SUMMARY: summary } };
  strictEqual(await runCompareCommand([...args, "--github-summary"], github), 1);
  strictEqual(await readFile(summary, "utf8"), body + "\n" + body + "\n");
  const conflict = io(candidate);
  strictEqual(await runCompareCommand([...args, "--summary-file", file], conflict), 2);
  strictEqual(conflict.stdout.text(), "");
});
