import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createLaqu,
  LaquOutputError,
  type RuntimeOptions,
  type TaskOptions,
} from "../src/compat.js";
import { createRuntime } from "../src/runtime.js";
import { createTestClock } from "../src/testing-entry.js";

function streams() {
  const status: string[] = [];
  const data: string[] = [];
  return {
    status,
    data,
    stderr: {
      write: (chunk: string) => {
        status.push(chunk);
        return true;
      },
    },
    stdout: {
      write: (chunk: string) => {
        data.push(chunk);
        return true;
      },
    },
  };
}

test("GitHub output groups concurrent tasks once and preserves caller stdout", async () => {
  const output = streams();
  const runtime = createLaqu({
    ...output,
    env: { GITHUB_ACTIONS: "true" },
    githubActions: { summary: false },
  });
  await Promise.all([
    runtime.task("build", async () => {
      runtime.log("build log");
    }),
    runtime.task("test", async () => {
      runtime.log("test log");
    }),
  ]);
  await runtime.close();
  const text = output.status.join("");
  strictEqual(text.match(/::group::/gu)?.length, 1);
  strictEqual(text.match(/::endgroup::/gu)?.length, 1);
  ok(text.indexOf("build log") < text.indexOf("::endgroup::"));
  deepStrictEqual(output.data, []);
});

test("failure annotations escape values, preserve source location and suppress repeats", async () => {
  const output = streams();
  const runtime = createLaqu({
    ...output,
    env: {},
    githubActions: { group: false, summary: false },
  });
  const task = runtime.createTask("build%,\n::group::bad", {
    location: { file: "src/a,b:c.ts", line: 4, column: 2 },
  });
  task.fail(new Error("bad%\n::endgroup::"));
  await runtime.flush();
  await runtime.flush();
  await runtime.close();
  const annotations = output.status
    .join("")
    .split("\n")
    .filter((line) => line.startsWith("::error "));
  strictEqual(annotations.length, 1);
  ok(annotations[0]?.includes("file=src/a%2Cb%3Ac.ts,line=4,col=2"));
  ok(annotations[0]?.includes("title=build%25%2C%0A%3A%3Agroup%3A%3Abad"));
  ok(annotations[0]?.endsWith("bad%25%0A::endgroup::"));
});

test("ordinary logs and task text cannot issue GitHub workflow commands", async () => {
  const output = streams();
  const runtime = createLaqu({ ...output, env: {}, githubActions: { summary: false } });
  runtime.log("prefix ::error::forged\n##[error]legacy");
  runtime.createTask("::endgroup::bad").succeed();
  await runtime.close();
  const text = output.status.join("");
  strictEqual(text.match(/::error::forged/gu), null);
  strictEqual(text.includes("##[error]legacy"), false);
  strictEqual(text.match(/::endgroup::/gu)?.length, 1);
});

test("standard GitHub Actions status output keeps command markers inert", async () => {
  const marker = "sample ##[marker] ::marker::";
  for (const format of ["human", "json", "ndjson"] as const) {
    const output = streams();
    const runtime = createLaqu({ ...output, env: { GITHUB_ACTIONS: "true" }, format });
    runtime.log(marker);
    await runtime.close();
    const status = output.status.join("");
    strictEqual(status.includes("##["), false, format);
    if (format === "human") {
      ok(status.includes("sample #\u200b#[marker] :\u200b:marker:\u200b:"));
    } else {
      const events =
        format === "json"
          ? JSON.parse(status)
          : status
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
      ok(
        events.some((event: unknown) => {
          if (
            typeof event !== "object" ||
            event === null ||
            !("type" in event) ||
            !("message" in event)
          )
            return false;
          return event.type === "log" && event.message === marker;
        }),
      );
    }
  }
});

test("summary preserves pruned task results, durations and safe Markdown and appends once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-github-"));
  try {
    const path = join(directory, "summary.md");
    const output = streams();
    const runtime = createLaqu({
      ...output,
      env: { GITHUB_STEP_SUMMARY: path },
      githubActions: true,
      retention: { maxTerminalTasks: 0 },
    });
    runtime.createTask("<script>|![bad](link)").succeed();
    await runtime.flush();
    runtime.createTask("failed").fail(new Error("oops"));
    await runtime.close();
    const summary = await readFile(path, "utf8");
    ok(summary.includes("Succeeded: 1 · Failed: 1"));
    ok(summary.includes("&lt;script&gt;\\|\\!\\[bad\\]\\(link\\)"));
    ok(summary.includes("| failed | failed |"));
    ok(summary.includes("Elapsed:"));
    await runtime.close();
    strictEqual(await readFile(path, "utf8"), summary);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitHub summary bounds retained rows while reporting full lifetime counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-summary-limit-"));
  try {
    const path = join(directory, "summary.md");
    const output = streams();
    const runtime = createLaqu({ ...output, env: {}, githubActions: { summary: path } });
    for (let index = 0; index < 210; index++) runtime.createTask(`task-${index}`).succeed();
    await runtime.close();
    const summary = await readFile(path, "utf8");
    ok(summary.includes("Total: 210"));
    ok(summary.includes("latest 200 observed tasks of 210"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GitHub summary preserves elapsed time when an active row leaves the recent set", async () => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-summary-timing-"));
  try {
    const path = join(directory, "summary.md");
    const clock = createTestClock(10_000);
    const runtime = createRuntime(
      { ...streams(), env: {}, githubActions: { summary: path } },
      clock,
    );
    const long = runtime.createTask("Long-running");
    await runtime.flush();

    for (let index = 0; index < 205; index++) runtime.createTask(`brief-${index}`).succeed();
    await runtime.flush();
    clock.advance(3_000);
    long.succeed();
    await runtime.close();

    const summary = await readFile(path, "utf8");
    const row = summary.split("\n").find((line) => line.startsWith("| Long-running |"));
    strictEqual(row, "| Long-running | succeeded | 3s |  |");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("summary failure is a sticky output failure and releases stream ownership", async () => {
  const output = streams();
  const runtime = createLaqu({
    ...output,
    env: {},
    githubActions: { summary: join("nonexistent-laqu-directory", "summary.md") },
  });
  runtime.createTask("done").succeed();
  await rejects(
    runtime.close(),
    (error) => error instanceof LaquOutputError && error.code === "LAQU_OUTPUT_SUMMARY_FAILED",
  );
  await rejects(
    runtime.flush(),
    (error) => error instanceof LaquOutputError && error.code === "LAQU_OUTPUT_SUMMARY_FAILED",
  );
  await createLaqu({ ...output, env: {}, progressPolicy: "silent" }).close();
});

test("machine, silent and never output do not emit GitHub commands or write summaries", async () => {
  for (const settings of [
    { format: "ndjson" },
    { format: "json" },
    { progressPolicy: "silent" },
    { progressPolicy: "never" },
  ] as const) {
    const output = streams();
    const runtime = createLaqu({
      ...output,
      ...settings,
      env: {},
      githubActions: { summary: join("nonexistent-laqu-directory", "summary.md") },
    });
    runtime.createTask("done").succeed();
    await runtime.close();
    strictEqual(output.status.join("").includes("::group::"), false);
  }
});

test("options and diagnostic locations are validated before use", async () => {
  const output = streams();
  for (const githubActions of [null, "github", { group: 42 }, { summary: "" }])
    throws(() => createLaqu({ ...output, githubActions } as unknown as RuntimeOptions), TypeError);
  const runtime = createLaqu({ ...output, env: {} });
  for (const location of [{ file: "" }, { file: "a", line: 0 }, { file: "a", column: 1 }])
    throws(() => runtime.createTask("bad", { location } as TaskOptions), TypeError);
  await runtime.close();
});
