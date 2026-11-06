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

  execFileSync(process.execPath, [join(consumerDirectory, "consumer.mjs")], {
    cwd: consumerDirectory,
    stdio: "pipe",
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
  const recording = join(consumerDirectory, "events.ndjson");
  writeFileSync(recording, ndjson.stderr, "utf8");
  const viewerFile = spawnSync(process.execPath, [cli, "view", recording, "--plain"], {
    encoding: "utf8",
  });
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
    viewerStdin.status !== 0 ||
    viewerStdin.stdout !== "" ||
    !viewerStdin.stderr.includes("Recorded summary") ||
    viewerFile.status !== 0 ||
    viewerFile.stdout !== ""
  ) {
    throw new Error("installed viewer bin/help/file/stdin checks failed");
  }

  process.stdout.write(
    `${JSON.stringify({
      id: packageRecord.id,
      filename: packageRecord.filename,
      entryCount: packageRecord.entryCount,
      installedConsumer: true,
      strictTypes: true,
      examplesExecuted: 11,
      viewerCli: true,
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
