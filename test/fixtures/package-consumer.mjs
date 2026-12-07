import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repositoryRoot = process.cwd();
const temporaryRoot = mkdtempSync(join(tmpdir(), "laqu-package-consumer-"));
const packDirectory = join(temporaryRoot, "pack");
const consumerDirectory = join(temporaryRoot, "consumer");
const installedPackage = join(consumerDirectory, "node_modules", "@0disoft", "laqu");
const commandEnvironment = { ...process.env, npm_config_update_notifier: "false" };
const npm = resolveNpmCommand();

try {
  mkdirSync(packDirectory, { recursive: true });
  mkdirSync(consumerDirectory, { recursive: true });
  const packed = JSON.parse(
    runNpm(["pack", "--json", "--pack-destination", packDirectory], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: commandEnvironment,
    }),
  );
  const packageRecord = packed?.[0];
  if (
    !Array.isArray(packed) ||
    packed.length !== 1 ||
    typeof packageRecord?.filename !== "string"
  ) {
    throw new Error("npm pack must return exactly one package tarball");
  }
  const tarball = join(packDirectory, packageRecord.filename);

  writeFileSync(
    join(consumerDirectory, "package.json"),
    `${JSON.stringify({ name: "laqu-empty-consumer", private: true, type: "module" }, null, 2)}\n`,
  );
  runNpm(
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      tarball,
    ],
    { cwd: consumerDirectory, stdio: "pipe", env: commandEnvironment },
  );

  if (!existsSync(join(installedPackage, "media", "terminal-preview.svg"))) {
    throw new Error("packed package must include the README terminal preview");
  }
  if (!existsSync(join(installedPackage, "CHANGELOG.md"))) {
    throw new Error("packed package must include the changelog");
  }

  writeFixture("consumer.mjs", "test/fixtures/consumer-esm.mjs");
  writeFixture("consumer.ts", "test/fixtures/consumer-ts/consumer.ts");
  writeFileSync(
    join(consumerDirectory, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          exactOptionalPropertyTypes: true,
          lib: ["ES2024"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          skipLibCheck: false,
          strict: true,
          target: "ES2024",
          typeRoots: [resolve("node_modules/@types")],
          types: ["node"],
        },
        include: ["consumer.ts"],
      },
      null,
      2,
    )}\n`,
  );

  const consumer = spawnSync(process.execPath, [join(consumerDirectory, "consumer.mjs")], {
    cwd: consumerDirectory,
  });
  assert.equal(consumer.status, 0, consumer.error?.message ?? consumer.stderr.toString("utf8"));
  assert.deepEqual(consumer.stdout, Buffer.from([0x00, 0x0a, 0x0d, 0xff]));
  const contract = consumer.stderr
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(contract.every(({ schema, version }) => schema === "laqu.event" && version === 1));
  assert.deepEqual(
    contract.map(({ type, task, message }) => [type, task?.status ?? message]),
    [
      ["task", "running"],
      ["log", "between creation and completion"],
      ["task", "succeeded"],
      ["summary", undefined],
    ],
  );
  assert.equal(contract[0].task.id, contract[2].task.id);
  assert.deepEqual(contract[3].tasks, {
    total: 1,
    running: 0,
    succeeded: 1,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
  execFileSync(
    process.execPath,
    [resolve("node_modules/typescript/bin/tsc"), "-p", join(consumerDirectory, "tsconfig.json")],
    { cwd: repositoryRoot, stdio: "pipe" },
  );

  const cleanStdout = runExample("clean-stdout.mjs");
  const artifact = JSON.parse(cleanStdout.stdout);
  if (artifact.artifact !== "dist/laqu.js" || artifact.status !== "ready") {
    throw new Error("clean stdout example must emit the documented JSON result");
  }
  if (cleanStdout.stderr.length === 0) {
    throw new Error("clean stdout example must keep progress on stderr");
  }

  runExample("nested-tasks.mjs");
  const workflow = runExample("workflow.mjs");
  if (
    JSON.parse(workflow.stdout).states.join(",") !== "succeeded,skipped,succeeded" ||
    !workflow.stderr.includes("Compile")
  )
    throw new Error("workflow example must run ordered steps and keep caller stdout clean");
  const testing = runExample("testing.mjs");
  if (
    !JSON.parse(testing.stdout).tested ||
    JSON.parse(testing.stdout).rate !== 2 ||
    testing.stderr !== ""
  )
    throw new Error(
      "testing example must verify deterministic captured output without process stderr",
    );
  const wrapped = JSON.parse(runExample("iterable-stream.mjs").stdout);
  if (wrapped.copied !== "hello world" || wrapped.results?.length !== 3) {
    throw new Error("iterable/stream example must preserve caller results");
  }
  const timed = runExample("timing.mjs");
  if (JSON.parse(timed.stdout).processed !== 20 || !timed.stderr.includes("ELAPSED")) {
    throw new Error("timing example must preserve stdout results and display status timing");
  }
  const bytes = runExample("bytes.mjs");
  if (JSON.parse(bytes.stdout).bytes !== 4_000_000 || !bytes.stderr.includes("4 MB")) {
    throw new Error("byte example must show units and preserve caller stdout");
  }
  const tracked = runExample("process.mjs");
  if (
    JSON.parse(tracked.stdout).artifact !== "dist/app.js" ||
    !tracked.stderr.includes("bundling artifacts")
  ) {
    throw new Error("process example must route child logs and preserve captured result stdout");
  }
  const githubSummary = join(temporaryRoot, "github-summary.md");
  const github = runExample("github-actions.mjs", {
    ...commandEnvironment,
    GITHUB_STEP_SUMMARY: githubSummary,
  });
  if (
    !JSON.parse(github.stdout).ready ||
    !github.stderr.includes(
      "::error title=Lint,file=src/app.ts,line=16,col=3::Example diagnostic",
    ) ||
    !readFileSync(githubSummary, "utf8").includes("Failed: 1")
  ) {
    throw new Error("GitHub example must emit annotations and summary while preserving stdout");
  }
  const ndjson = runExample("ndjson-events.mjs");
  const events = ndjson.stderr
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line));
  if (events.length === 0 || events.some((event) => event.schema !== "laqu.event")) {
    throw new Error("NDJSON example must emit versioned laqu events");
  }
  const viewed = runExample("view.mjs");
  if (!JSON.parse(viewed.stdout).viewed || !viewed.stderr.includes("Recorded summary: 2 total")) {
    throw new Error("viewer example must render a real recording and keep stdout clean");
  }
  const cli = join(installedPackage, "dist", "cli.js");
  const installedBinHelp = runNpm(["exec", "--offline", "--yes=false", "--", "laqu", "--help"], {
    cwd: consumerDirectory,
    encoding: "utf8",
    env: commandEnvironment,
  });
  if (!installedBinHelp.includes("Usage: laqu view"))
    throw new Error("installed laqu executable must resolve through npm exec");
  const viewerHelp = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  const viewerStdin = spawnSync(process.execPath, [cli, "view", "-", "--plain"], {
    input: ndjson.stderr,
    encoding: "utf8",
  });
  const partialRecording = ndjson.stderr.trimEnd().split("\n").slice(0, -1).join("\n");
  const strictStdin = spawnSync(
    process.execPath,
    [cli, "view", "-", "--plain", "--require-summary"],
    {
      input: partialRecording,
      encoding: "utf8",
    },
  );
  const recording = join(consumerDirectory, "events.ndjson");
  writeFileSync(recording, ndjson.stderr, "utf8");
  const viewerFile = spawnSync(
    process.execPath,
    [
      cli,
      "view",
      recording,
      "--plain",
      "--require-summary",
      "--max-line-bytes",
      "1048576",
      "--max-retained-bytes",
      "16777216",
    ],
    {
      encoding: "utf8",
    },
  );
  if (
    !existsSync(
      join(
        consumerDirectory,
        "node_modules",
        ".bin",
        process.platform === "win32" ? "laqu.cmd" : "laqu",
      ),
    ) ||
    viewerHelp.status !== 0 ||
    !viewerHelp.stdout.includes("Usage: laqu view") ||
    !viewerHelp.stdout.includes("--require-summary") ||
    !viewerHelp.stdout.includes("laqu compare") ||
    !viewerHelp.stdout.includes("laqu policy validate FILE") ||
    viewerStdin.status !== 0 ||
    viewerStdin.stdout !== "" ||
    !viewerStdin.stderr.includes("Recorded summary") ||
    strictStdin.status !== 2 ||
    strictStdin.stdout !== "" ||
    !strictStdin.stderr.includes("missing a final summary") ||
    viewerFile.status !== 0 ||
    viewerFile.stdout !== "" ||
    viewerFile.stderr !== viewerStdin.stderr
  ) {
    throw new Error("installed viewer bin/help/file/stdin checks failed");
  }
  const inspectedFile = spawnSync(
    process.execPath,
    [
      cli,
      "inspect",
      "--json",
      "--require-summary",
      "--max-line-bytes",
      "2097152",
      "--max-retained-bytes",
      "33554432",
      recording,
    ],
    {
      encoding: "utf8",
    },
  );
  const inspectedStdin = spawnSync(process.execPath, [cli, "inspect", "-", "--json"], {
    input: partialRecording,
    encoding: "utf8",
  });
  const strictInspection = spawnSync(process.execPath, [cli, "inspect", "-", "--require-summary"], {
    input: partialRecording,
    encoding: "utf8",
  });
  assert.equal(inspectedFile.status, 0, inspectedFile.stderr);
  assert.equal(inspectedFile.stderr, "");
  assert.equal(inspectedStdin.status, 0, inspectedStdin.stderr);
  assert.equal(inspectedStdin.stderr, "");
  assert.equal(strictInspection.status, 2, strictInspection.stderr);
  assert.equal(strictInspection.stdout, "");
  assert.match(strictInspection.stderr, /recording is missing a final summary/u);
  const completeInspection = JSON.parse(inspectedFile.stdout);
  const partialInspection = JSON.parse(inspectedStdin.stdout);
  assert.equal(completeInspection.schema, "laqu.inspect");
  assert.equal(completeInspection.version, 1);
  assert.equal(completeInspection.hasFinalSummary, true);
  assert.equal(completeInspection.countsSource, "final-summary");
  assert.deepEqual(completeInspection.tasks, events.at(-1).tasks);
  assert.equal(partialInspection.hasFinalSummary, false);
  assert.equal(partialInspection.countsSource, "retained-tasks");

  const compared = spawnSync(process.execPath, [cli, "compare", "--json", recording, recording], {
    encoding: "utf8",
  });
  assert.equal(compared.status, 0, compared.stderr);
  assert.equal(compared.stderr, "");
  const comparison = JSON.parse(compared.stdout);
  assert.equal(comparison.schema, "laqu.compare");
  assert.equal(comparison.version, 1);
  assert.deepEqual(comparison.baseline, completeInspection);
  assert.deepEqual(comparison.candidate, completeInspection);
  assert.deepEqual(comparison.delta, {
    total: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
  const comparedPartial = spawnSync(process.execPath, [cli, "compare", recording, "-", "--json"], {
    input: partialRecording,
    encoding: "utf8",
  });
  assert.equal(comparedPartial.status, 0, comparedPartial.stderr);
  assert.equal(comparedPartial.stderr, "");
  assert.equal(JSON.parse(comparedPartial.stdout).delta, null);
  assert.equal("steps" in comparison, false);
  const keyedFile = join(consumerDirectory, "keyed.ndjson");
  const sampleTask = events.find((event) => event.type === "task").task.id;
  const key = { workflowKey: "installed build", stepId: "compile" };
  writeFileSync(
    keyedFile,
    events
      .map((event) =>
        JSON.stringify(
          event.type === "task" && event.task.id === sampleTask
            ? { ...event, task: { ...event.task, workflowStep: key } }
            : event,
        ),
      )
      .join("\n") + "\n",
  );
  const comparedSteps = spawnSync(
    process.execPath,
    [cli, "compare", "--by-step", "--json", keyedFile, keyedFile],
    { encoding: "utf8" },
  );
  assert.equal(comparedSteps.status, 0, comparedSteps.stderr);
  assert.equal(comparedSteps.stderr, "");
  const matchedStatus = events.findLast(
    (event) => event.type === "task" && event.task.id === sampleTask,
  ).task.status;
  assert.deepEqual(JSON.parse(comparedSteps.stdout).steps, {
    baselineTruncated: false,
    candidateTruncated: false,
    matched: [{ ...key, baselineStatus: matchedStatus, candidateStatus: matchedStatus }],
    unresolved: [],
  });
  const gateArgs = [cli, "compare", "--fail-on-new-failure", keyedFile];
  const gatePassed = spawnSync(process.execPath, [...gateArgs, keyedFile], { encoding: "utf8" });
  assert.equal(gatePassed.status, 0, gatePassed.stderr);
  assert.equal(gatePassed.stderr, "");
  assert.equal(gatePassed.stdout, comparedSteps.stdout);
  const retainedGate = spawnSync(process.execPath, [...gateArgs, "--retain-steps", keyedFile], {
    encoding: "utf8",
  });
  assert.equal(retainedGate.status, 0, retainedGate.stderr);
  assert.equal(retainedGate.stdout, gatePassed.stdout);
  assert.equal(retainedGate.stderr, "");

  const regression = events
    .map((event) => {
      if (event.type === "summary")
        return { ...event, tasks: { ...event.tasks, succeeded: 0, failed: 1 } };
      if (event.type === "task" && event.task.id === sampleTask) {
        const status = event.task.status === "succeeded" ? "failed" : event.task.status;
        return { ...event, task: { ...event.task, status, workflowStep: key } };
      }
      return event;
    })
    .map((event) => JSON.stringify(event))
    .join("\n");
  const gateRegression = spawnSync(process.execPath, [...gateArgs, "-"], {
    encoding: "utf8",
    input: regression,
  });
  assert.equal(gateRegression.status, 1, gateRegression.stderr);
  assert.equal(gateRegression.stderr, "");
  assert.equal(JSON.parse(gateRegression.stdout).steps.matched[0].candidateStatus, "failed");

  const candidateMetrics = { attempts: 2, executionMs: 12.5, retryWaitMs: 4 };
  const measuredRegression = regression
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line);
      if (event.type === "task" && event.task.id === sampleTask && event.task.status === "failed")
        event.task.workflowStepMetrics = candidateMetrics;
      return JSON.stringify(event);
    })
    .join("\n");
  const comparedMetrics = spawnSync(process.execPath, [...gateArgs, "--step-metrics", "-"], {
    encoding: "utf8",
    input: measuredRegression,
  });
  assert.equal(comparedMetrics.status, 1, comparedMetrics.stderr);
  assert.equal(comparedMetrics.stderr, "");
  assert.deepEqual(JSON.parse(comparedMetrics.stdout).steps.matched[0].metrics, {
    baseline: null,
    candidate: candidateMetrics,
    delta: null,
  });

  const gateIndeterminate = spawnSync(process.execPath, [...gateArgs, recording], {
    encoding: "utf8",
  });
  assert.equal(gateIndeterminate.status, 2, gateIndeterminate.stderr);
  assert.match(gateIndeterminate.stderr, /complete, unambiguous workflow step matches/u);
  assert.equal(JSON.parse(gateIndeterminate.stdout).steps.unresolved[0].candidate.state, "missing");

  const policyFile = join(consumerDirectory, "comparison policy.json");
  writeFileSync(
    policyFile,
    JSON.stringify({
      version: 1,
      rules: [{ ...key, failOnNewFailure: true }],
    }),
  );
  const policyArgs = [cli, "compare", "--policy", policyFile, "--decision-json", keyedFile];
  const policyPass = spawnSync(process.execPath, [...policyArgs, keyedFile], { encoding: "utf8" });
  const policyRegression = spawnSync(process.execPath, [...policyArgs, "-"], {
    encoding: "utf8",
    input: regression,
  });
  const policyUnknown = spawnSync(process.execPath, [...policyArgs, recording], {
    encoding: "utf8",
  });
  assert.equal(policyPass.status, 0, policyPass.stderr);
  assert.deepEqual(JSON.parse(policyPass.stdout), {
    schema: "laqu.compare-decision",
    version: 1,
    status: "pass",
    issues: [],
    violations: [],
  });
  assert.equal(policyRegression.status, 1, policyRegression.stderr);
  assert.equal(policyRegression.stderr, "");
  assert.equal(JSON.parse(policyRegression.stdout).violations[0].check, "new-failure");
  assert.equal(policyUnknown.status, 2, policyUnknown.stderr);
  assert.match(policyUnknown.stderr, /unresolved-step/u);
  assert.equal(JSON.parse(policyUnknown.stdout).status, "indeterminate");

  const scoped = spawnSync(
    process.execPath,
    [...policyArgs, "--scoped-evidence", "--max-step-tasks", "1", "-"],
    { encoding: "utf8", input: regression },
  );
  assert.equal(scoped.status, 1, scoped.stderr);
  assert.equal(scoped.stderr, policyRegression.stderr);
  assert.equal(scoped.stdout, policyRegression.stdout);

  const validation = spawnSync(process.execPath, [cli, "policy", "validate", policyFile], {
    encoding: "utf8",
  });
  assert.equal(validation.status, 0, validation.stderr);
  assert.equal(validation.stderr, "");
  assert.deepEqual(JSON.parse(validation.stdout), {
    schema: "laqu.policy-validation",
    version: 1,
    ruleCount: 1,
    requiresMetrics: false,
  });

  const explained = spawnSync(
    process.execPath,
    [cli, "compare", "--policy", policyFile, "--explain-json", keyedFile, "-"],
    {
      encoding: "utf8",
      input: regression,
    },
  );
  assert.equal(explained.status, 1, explained.stderr);
  assert.equal(explained.stderr, policyRegression.stderr);
  const explanation = JSON.parse(explained.stdout);
  assert.equal(explanation.schema, "laqu.compare-explanation");
  assert.deepEqual(explanation.decision, JSON.parse(policyRegression.stdout));
  assert.deepEqual(explanation.checks[0], {
    ...key,
    rule: 1,
    check: "new-failure",
    status: "regression",
    baseline: "succeeded",
    candidate: "failed",
  });

  const timingInputs = Array.from({ length: 5 }, (_, i) => {
    const file = join(consumerDirectory, `measured-${i}.ndjson`);
    const measured = readFileSync(keyedFile, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => {
        const event = JSON.parse(line);
        if (
          event.type === "task" &&
          event.task.id === sampleTask &&
          event.task.status === "succeeded"
        )
          event.task.workflowStepMetrics = { attempts: 1, executionMs: i + 1, retryWaitMs: 0 };
        return JSON.stringify(event);
      })
      .join("\n");
    writeFileSync(file, measured);
    return file;
  });
  const created = spawnSync(
    process.execPath,
    [cli, "baseline", "create", "--profile", "installed", ...timingInputs],
    { encoding: "utf8" },
  );
  assert.equal(created.status, 0, created.stderr);
  const timingFile = join(consumerDirectory, "timing.json");
  writeFileSync(timingFile, created.stdout);
  assert.deepEqual(JSON.parse(created.stdout).steps, [
    { ...key, sampleCount: 5, medianExecutionMs: 3, madExecutionMs: 1 },
  ]);
  const timingPolicy = join(consumerDirectory, "timing-policy.json");
  writeFileSync(
    timingPolicy,
    JSON.stringify({
      version: 1,
      rules: [{ ...key, executionTime: { maxIncreaseMs: 4, maxIncreasePercent: 20 } }],
    }),
  );
  const timingComparison = spawnSync(
    process.execPath,
    [
      cli,
      "compare",
      keyedFile,
      "-",
      "--policy",
      timingPolicy,
      "--explain-json",
      "--timing-baseline",
      timingFile,
      "--profile",
      "installed",
    ],
    { encoding: "utf8", input: measuredRegression },
  );
  assert.equal(timingComparison.status, 1, timingComparison.stderr);
  const timedExplanation = JSON.parse(timingComparison.stdout);
  assert.equal(timedExplanation.checks[0].baseline, 3);
  assert.equal(timedExplanation.checks[0].candidate, 12.5);
  assert.equal(timedExplanation.timingBaseline.recordingCount, 5);

  process.stdout.write(
    `${JSON.stringify({
      id: packageRecord.id,
      filename: packageRecord.filename,
      entryCount: packageRecord.entryCount,
      installedConsumer: true,
      strictTypes: true,
      examplesExecuted: 11,
      viewerCli: true,
      inspectCli: true,
      compareCli: true,
      policyCli: true,
      policyExplanationCli: true,
      scopedPolicyCli: true,
      timingBaselineCli: true,
    })}\n`,
  );
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}

function writeFixture(targetName, sourcePath) {
  const target = join(consumerDirectory, targetName);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, readFileSync(resolve(sourcePath)));
}

function runExample(name, env = commandEnvironment) {
  const result = spawnSync(process.execPath, [join(installedPackage, "examples", name)], {
    cwd: consumerDirectory,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(`${name} failed with exit code ${result.status}: ${result.stderr}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function runNpm(arguments_, options) {
  return execFileSync(npm.command, [...npm.prefixArguments, ...arguments_], options);
}

function resolveNpmCommand() {
  if (process.platform !== "win32") {
    return { command: "npm", prefixArguments: [] };
  }
  const shim = execFileSync("where.exe", ["npm.cmd"], { encoding: "utf8" })
    .split(/\r?\n/u)
    .find((candidate) => candidate.length > 0);
  if (shim === undefined) {
    throw new Error("npm.cmd is not available on PATH");
  }
  const cli = join(dirname(shim), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(cli)) {
    throw new Error(`npm CLI was not found beside its Windows shim: ${cli}`);
  }
  return { command: process.execPath, prefixArguments: [cli] };
}
