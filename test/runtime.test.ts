import { deepStrictEqual, rejects, strictEqual, throws } from "node:assert";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import type { LaquEvent } from "../src/events.js";
import { createLaqu } from "../src/compat.js";
import { unknownToRejectionError } from "../src/runtime.js";
import type { StreamTarget } from "../src/types.js";

class FakeStream implements StreamTarget {
  readonly chunks: string[] = [];
  isTTY = false;
  columns = 80;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  text(): string {
    return this.chunks.join("");
  }
}

class ConstructorFailingStream extends FakeStream {
  failNextListener = true;

  on(): unknown {
    if (this.failNextListener) {
      this.failNextListener = false;
      throw new Error("listener setup failed");
    }
    return this;
  }

  off(): unknown {
    return this;
  }
}

class DeferredDrainStream extends EventEmitter implements StreamTarget {
  readonly chunks: string[] = [];
  isTTY = false;
  columns = 80;
  failNext = true;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    return true;
  }

  text(): string {
    return this.chunks.join("");
  }
}

class ResizeStream extends EventEmitter implements StreamTarget {
  readonly chunks: string[] = [];
  isTTY = true;
  columns = 40;
  rows = 4;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
}

class ManualAbortSignal {
  aborted = false;
  readonly listeners = new Set<() => void>();

  addEventListener(event: string, listener: unknown): void {
    if (event === "abort" && typeof listener === "function") {
      this.listeners.add(listener as () => void);
    }
  }

  removeEventListener(event: string, listener: unknown): void {
    if (event === "abort" && typeof listener === "function") {
      this.listeners.delete(listener as () => void);
    }
  }

  abort(): void {
    this.aborted = true;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

test("progress defaults to stderr and keeps stdout clean", async () => {
  const stdout = new FakeStream();
  const stderr = new FakeStream();
  const runtime = createLaqu({ stdout, stderr, env: {}, streamCapability: "pipe" });

  const task = runtime.createTask("download", { total: 10 });
  task.advance(10);
  task.succeed();
  await runtime.close();

  strictEqual(stdout.text(), "");
  strictEqual(stderr.text().includes("download"), true);
});

test("json progress events still use status stream by default", async () => {
  const stdout = new FakeStream();
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stdout,
    stderr,
    format: "ndjson",
    env: {},
    streamCapability: "tty",
  });

  const task = runtime.createTask("json-task", { ratio: 0.5 });
  task.succeed();
  await runtime.close();

  strictEqual(stdout.text(), "");
  strictEqual(stderr.text().includes('"schema":"laqu.event"'), true);
  strictEqual(stderr.text().includes('"version":1'), true);
  strictEqual(stderr.text().includes('"type":"task"'), true);
  const events = stderr
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LaquEvent);
  strictEqual(
    events.every((event) => event.schema === "laqu.event"),
    true,
  );
  strictEqual(
    events.some(
      (event) =>
        event.type === "task" &&
        event.task.ownProgress.kind === "ratio" &&
        event.task.ownProgress.ratio === 0.5,
    ),
    true,
  );
});

test("json format emits a parseable event array", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "json",
    streamCapability: "pipe",
  });

  const task = runtime.createTask("json-array", { ratio: 0.5 });
  task.succeed();
  runtime.log("late log");
  await runtime.close();

  const events = JSON.parse(stderr.text()) as readonly {
    readonly type?: string;
    readonly schema?: string;
  }[];
  strictEqual(Array.isArray(events), true);
  strictEqual(
    events.every((event) => event.schema === "laqu.event"),
    true,
  );
  strictEqual(events.at(-1)?.type, "summary");
  strictEqual(events.filter((event) => event.type === "summary").length, 1);
  strictEqual(
    events.some((event) => event.type === "log"),
    true,
  );
});

test(
  "JSON close drains ordered records and waits for the array terminator",
  { timeout: 5_000 },
  async () => {
    const chunks: string[] = [];
    const releaseFirstWrite = Promise.withResolvers<void>();
    const footerStarted = Promise.withResolvers<void>();
    const releaseFooter = Promise.withResolvers<void>();
    const stderr = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        const text = chunk.toString("utf8");
        chunks.push(text);
        if (chunks.length === 1) void releaseFirstWrite.promise.then(() => callback());
        else if (text === "]\n") {
          footerStarted.resolve();
          void releaseFooter.promise.then(() => callback());
        } else callback();
      },
    });
    const runtime = createLaqu({ stderr, env: {}, format: "json" });
    runtime.log("before the backlog");
    const flushing = runtime.flush();
    runtime.createTask("queued").succeed();
    runtime.log("after the queued task");
    let closed = false;
    const closing = runtime.close().then(() => {
      closed = true;
    });
    const completion = Promise.all([flushing, closing]);

    try {
      strictEqual(stderr.writableNeedDrain, true);
      strictEqual(chunks.length, 1);
      releaseFirstWrite.resolve();
      await Promise.race([
        footerStarted.promise,
        completion.then(() => {
          throw new Error("close completed before writing the array terminator");
        }),
      ]);
      await turn();
      strictEqual(closed, false);
    } finally {
      releaseFirstWrite.resolve();
      releaseFooter.resolve();
      await completion;
    }

    const events = JSON.parse(chunks.join("")) as LaquEvent[];
    deepStrictEqual(
      events.map((event) => {
        if (event.type === "log") return [event.type, event.message];
        if (event.type === "task") return [event.type, event.task.title, event.task.status];
        return [event.type, event.tasks];
      }),
      [
        ["log", "before the backlog"],
        ["task", "queued", "running"],
        ["task", "queued", "succeeded"],
        ["log", "after the queued task"],
        ["summary", { total: 1, running: 0, succeeded: 1, failed: 0, cancelled: 0, skipped: 0 }],
      ],
    );
  },
);

test("ndjson format keeps newline-delimited event output", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });

  const task = runtime.createTask("ndjson-stream", { ratio: 0.5 });
  task.succeed();
  await runtime.close();

  const lines = stderr.text().trim().split("\n").filter(Boolean);
  strictEqual(lines.length > 1, true);
  const events = lines.map(
    (line) => JSON.parse(line) as { readonly type?: string; readonly schema?: string },
  );
  strictEqual(
    events.every((event) => event.schema === "laqu.event"),
    true,
  );
  strictEqual(events.at(-1)?.type, "summary");
});

test("human progress renders themed percentage bar", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
    theme: {
      progressComplete: "=",
      progressIncomplete: ".",
    },
  });

  runtime.createTask("bar", { ratio: 0.5 });
  await runtime.close();

  strictEqual(stderr.text().includes("[==========..........] 50%"), true);
});

test("human progress shows counts and keeps the parent aggregate", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
  });
  runtime.createTask("bounded", { total: 100, completed: 42 });
  runtime.createTask("counter", { completed: 42 });
  const parent = runtime.createTask("parent", { completed: 99 });
  parent.child("child", { total: 10, completed: 5 });
  await runtime.close();

  const lines = stderr.text().split("\n");
  const lastRow = (title: string): string =>
    lines.filter((line) => line.includes(title)).at(-1) ?? "";
  strictEqual(lastRow("bounded").includes("42/100 42%"), true);
  strictEqual(/counter\s+42(?![%/])/u.test(lastRow("counter")), true);
  strictEqual(lastRow("parent").includes("50%"), true);
  strictEqual(lastRow("parent").includes("99"), false);
});

test("plain output redraws a parent when child progress replaces its own count", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
  });
  const parent = runtime.createTask("parent", { total: 10, completed: 5 });
  await runtime.flush();
  parent.child("child", { total: 10, completed: 5 });
  await runtime.flush();
  await runtime.close();

  const parentRows = stderr
    .text()
    .split("\n")
    .filter((line) => line.includes("parent"));
  strictEqual(parentRows[0]?.includes("5/10 50%"), true);
  strictEqual(parentRows.at(-1)?.includes("50%"), true);
  strictEqual(parentRows.at(-1)?.includes("5/10"), false);
});

test("scoped task succeeds and closes cleanly", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });

  const result = await runtime.task("scope", async (task) => {
    task.setTotal(2);
    task.advance(2);
    return 42;
  });
  await runtime.close();

  strictEqual(result, 42);
  strictEqual(stderr.text().includes("scope"), true);
});

test("scoped task marks failure and rethrows original error", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  const error = new Error("boom");

  await rejects(
    runtime.task("failure", () => {
      throw error;
    }),
    error,
  );
  await runtime.close();

  strictEqual(stderr.text().includes("failure"), true);
  strictEqual(stderr.text().includes("boom"), true);
});

test("scoped task failure overrides an earlier manual success", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });
  const error = new Error("late failure");

  await rejects(
    runtime.task("manual success then throw", (task) => {
      task.succeed("done");
      throw error;
    }),
    error,
  );
  await runtime.close();

  const taskEvents = stderr
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly type?: string;
          readonly task?: { readonly status?: string; readonly message?: string };
        },
    )
    .filter((event) => event.type === "task");
  const finalTaskEvent = taskEvents.at(-1);
  strictEqual(finalTaskEvent?.task?.status, "failed");
  strictEqual(finalTaskEvent?.task?.message, "late failure");
});

test("aborted scoped task is not overwritten by callback success", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });
  const controller = new AbortController();

  const result = await runtime.task("abort scope", { signal: controller.signal }, async () => {
    controller.abort();
    return 7;
  });
  await runtime.close();

  const taskEvents = stderr
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly type?: string;
          readonly task?: { readonly status?: string };
        },
    )
    .filter((event) => event.type === "task");
  const finalTaskEvent = taskEvents.at(-1);
  strictEqual(result, 7);
  strictEqual(finalTaskEvent?.task?.status, "cancelled");
});

test("pipe plain output disables ANSI color by default", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
  });

  const task = runtime.createTask("plain", { ratio: 1 });
  task.succeed();
  await runtime.close();

  strictEqual(stderr.text().includes("\u001b["), false);
});

test("FORCE_COLOR=0 disables ANSI color on tty output", async () => {
  const stderr = new FakeStream();
  stderr.isTTY = true;
  const runtime = createLaqu({
    stderr,
    env: { FORCE_COLOR: "0" },
    streamCapability: "tty",
    progressPolicy: "plain",
  });

  const task = runtime.createTask("no color", { ratio: 1 });
  task.succeed();
  await runtime.close();

  strictEqual(stderr.text().includes("\u001b["), false);
});

test("scoped success without message preserves the latest message", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });

  await runtime.task("message scope", (task) => {
    task.setMessage("bundling");
  });
  await runtime.close();

  const taskEvents = stderr
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly type?: string;
          readonly task?: { readonly status?: string; readonly message?: string };
        },
    )
    .filter((event) => event.type === "task");
  const finalTaskEvent = taskEvents.at(-1);
  strictEqual(finalTaskEvent?.task?.status, "succeeded");
  strictEqual(finalTaskEvent?.task?.message, "bundling");
});

test("string failures are preserved as task messages", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });

  await rejects(
    runtime.task("string failure", () => {
      throw "boom";
    }),
    (error) => {
      strictEqual(error, "boom");
      return true;
    },
  );
  await runtime.close();

  strictEqual(stderr.text().includes('"message":"boom"'), true);
});

test("manual task abort signal cancels the task", async () => {
  const stderr = new FakeStream();
  const controller = new AbortController();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });

  runtime.createTask("manual abort", { signal: controller.signal });
  controller.abort();
  await runtime.close();

  const taskEvents = stderr
    .text()
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly type?: string;
          readonly task?: { readonly status?: string; readonly message?: string };
        },
    )
    .filter((event) => event.type === "task");
  const finalTaskEvent = taskEvents.at(-1);
  strictEqual(finalTaskEvent?.task?.status, "cancelled");
  strictEqual(finalTaskEvent?.task?.message, "aborted");
});

test("runtime close removes abort listeners for unfinished tasks", async () => {
  const stderr = new FakeStream();
  const signal = new ManualAbortSignal();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
  });

  runtime.createTask("pending abort cleanup", { signal: signal as unknown as AbortSignal });
  strictEqual(signal.listeners.size, 1);
  await runtime.close();

  strictEqual(signal.listeners.size, 0);
  signal.abort();
});

test("scoped task result survives runtime close during callback", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });

  const result = await runtime.task("close during scope", async () => {
    await runtime.close();
    return 9;
  });

  strictEqual(result, 9);
  strictEqual(stderr.text().includes("close during scope"), true);
});

test("setTotal preserves a previously known completed count", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
  });

  const task = runtime.createTask("late total");
  task.setCompleted(5);
  task.setTotal(10);
  await runtime.close();

  strictEqual(stderr.text().includes("50%"), true);
});

test("runtime rejects invalid maxRows values", () => {
  throws(() => createLaqu({ stderr: new FakeStream(), env: {}, maxRows: 0 }), {
    name: "TypeError",
    message: "maxRows must be a safe positive integer",
  });
  throws(() => createLaqu({ stderr: new FakeStream(), env: {}, maxRows: Number.NaN }), {
    name: "TypeError",
    message: "maxRows must be a safe positive integer",
  });
});

test("runtime construction failure releases status stream ownership", async () => {
  const stderr = new ConstructorFailingStream();
  stderr.isTTY = true;

  throws(
    () =>
      createLaqu({
        stderr,
        env: {},
        streamCapability: "tty",
      }),
    { message: "listener setup failed" },
  );

  const runtime = createLaqu({ stderr, env: {}, streamCapability: "tty" });
  runtime.createTask("live-after-failure").succeed();
  await runtime.close();

  strictEqual(stderr.text().includes("\u001b[?25l"), true);
});

test("indeterminate leaf renders as indeterminate instead of mixed", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    progressPolicy: "plain",
  });

  const task = runtime.createTask("loading");
  task.setIndeterminate("fetching");
  await runtime.close();

  strictEqual(stderr.text().includes("mixed"), false);
  strictEqual(stderr.text().includes("~"), true);
});

test("runtime log retention can drop log output", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    retention: { maxLogs: 0 },
  });

  runtime.log("dropped");
  await runtime.close();

  strictEqual(stderr.text(), "");
});

test("runtime terminal task retention keeps summary counts for pruned tasks", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "json",
    streamCapability: "pipe",
    retention: { maxTerminalTasks: 0 },
  });

  for (let index = 1; index <= 3; index += 1) {
    const task = runtime.createTask(`task-${index}`);
    task.succeed();
    await runtime.flush();
  }
  await runtime.close();

  const events = JSON.parse(stderr.text()) as readonly {
    readonly type?: string;
    readonly tasks?: {
      readonly total?: number;
      readonly running?: number;
      readonly succeeded?: number;
      readonly failed?: number;
    };
  }[];
  const summary = events.find((event) => event.type === "summary");

  strictEqual(summary?.tasks?.total, 3);
  strictEqual(summary?.tasks?.running, 0);
  strictEqual(summary?.tasks?.succeeded, 3);
  strictEqual(summary?.tasks?.failed, 0);
});

test("completed task handles do not depend on retained store tombstones", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    streamCapability: "pipe",
    retention: { maxTerminalTasks: 0 },
  });
  const task = runtime.createTask("short-lived");

  task.succeed("done");
  await runtime.flush();
  await runtime.flush();
  task.setMessage("late mutation");
  await runtime.close();

  strictEqual(stderr.text().includes("late mutation"), false);
});

test("runtime rejects new mutations while close is in progress", async () => {
  const stderr = new DeferredDrainStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  const task = runtime.createTask("closing", { total: 2 });

  const closing = runtime.close();

  throws(() => runtime.createTask("late"), { message: "Laqu runtime is closing" });
  throws(() => runtime.log("late log"), { message: "Laqu runtime is closing" });
  throws(() => task.advance(1), { message: "Laqu runtime is closing" });

  stderr.emit("drain");
  await closing;

  strictEqual(stderr.text().includes("closing"), true);
  strictEqual(stderr.text().includes("late"), false);
});

test("close drains scoped tasks but rejects new root and manual mutations immediately", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, format: "json", streamCapability: "pipe" });
  const manual = runtime.createTask("manual");
  let releaseScoped: (() => void) | undefined;
  let scopedStarted: (() => void) | undefined;
  const started = new Promise<void>((resolveStarted) => {
    scopedStarted = resolveStarted;
  });
  const release = new Promise<void>((resolveRelease) => {
    releaseScoped = resolveRelease;
  });
  const scoped = runtime.task("scoped", async (task) => {
    scopedStarted?.();
    await release;
    task.setMessage("drained");
  });

  await started;
  const closing = runtime.close();

  throws(() => runtime.createTask("late"), { message: "Laqu runtime is closing" });
  throws(() => runtime.log("late log"), { message: "Laqu runtime is closing" });
  throws(() => manual.advance(1), { message: "Laqu runtime is closing" });

  releaseScoped?.();
  await scoped;
  await closing;

  const events = JSON.parse(stderr.text()) as readonly {
    readonly type?: string;
    readonly tasks?: {
      readonly running?: number;
      readonly succeeded?: number;
      readonly cancelled?: number;
    };
  }[];
  const summary = events.find((event) => event.type === "summary");
  strictEqual(summary?.tasks?.running, 0);
  strictEqual(summary?.tasks?.succeeded, 1);
  strictEqual(summary?.tasks?.cancelled, 1);
});

test("runtime rejects mutations after close", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  const task = runtime.createTask("closed", { total: 1 });
  task.succeed();
  await runtime.close();

  throws(() => runtime.createTask("late"), { message: "Laqu runtime is closing" });
  throws(() => runtime.log("late log"), { message: "Laqu runtime is closing" });
  throws(() => task.setMessage("late"), { message: "Laqu runtime is closing" });
});

test("status streams reject concurrent runtimes and release ownership on close", async () => {
  const stderr = new FakeStream();
  stderr.isTTY = true;
  const primary = createLaqu({ stderr, env: {}, streamCapability: "tty" });

  primary.createTask("primary", { ratio: 0.25 });
  await primary.flush();
  throws(() => createLaqu({ stderr, env: {}, progressPolicy: "plain" }), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_STREAM_IN_USE",
  });
  await primary.close();

  const secondary = createLaqu({ stderr, env: {}, streamCapability: "tty" });
  secondary.createTask("secondary", { ratio: 0.5 });
  await secondary.close();
  strictEqual(countOccurrences(stderr.text(), "\u001b[?25l"), 2);
  strictEqual(countOccurrences(stderr.text(), "\u001b[?25h"), 2);
});

test("NDJSON preserves a task's creation and completion during another flush", async () => {
  const stderr = new DeferredDrainStream();
  const runtime = createLaqu({ stderr, env: {}, format: "ndjson", streamCapability: "pipe" });
  runtime.createTask("holding output");
  const quick = runtime.createTask("quick");
  runtime.log("between transitions");
  quick.succeed();

  stderr.emit("drain");
  await runtime.close();
  const events = stderr
    .text()
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; task?: { title: string; status: string } });
  const sequence = events.flatMap((event) => {
    if (event.type === "log") {
      return ["log"];
    }
    if (event.type === "task" && event.task?.title === "quick") {
      return [event.task.status];
    }
    return [];
  });
  deepStrictEqual(sequence, ["running", "log", "succeeded"]);
});

test("plain output preserves short task transitions during backpressure", async () => {
  const stderr = new DeferredDrainStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  runtime.createTask("holding output");
  const quick = runtime.createTask("quick");
  quick.succeed();

  stderr.emit("drain");
  await runtime.close();
  const lines = stderr.text().split("\n");
  strictEqual(lines.filter((line) => line.includes("quick")).length, 2);
});

test("log retention omits older records before blocked output resumes", async () => {
  const stderr = new DeferredDrainStream();
  const runtime = createLaqu({
    stderr,
    env: {},
    format: "ndjson",
    streamCapability: "pipe",
    retention: { maxLogs: 1 },
  });
  runtime.createTask("holding output");
  runtime.log("older");
  runtime.log("newer");

  stderr.emit("drain");
  await runtime.close();
  strictEqual(stderr.text().includes('"message":"older"'), false);
  strictEqual(stderr.text().includes('"message":"newer"'), true);
});

test("pending lifecycle records fail explicitly when output is blocked", async () => {
  const stderr = new DeferredDrainStream();
  const runtime = createLaqu({ stderr, env: {}, format: "ndjson", streamCapability: "pipe" });
  runtime.createTask("holding output");

  for (let index = 0; index < 2_050; index += 1) {
    runtime.createTask(`quick-${index}`).succeed();
  }
  stderr.emit("drain");
  await rejects(runtime.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BUFFER_OVERFLOW",
  });
});

test("live stream ownership is released after close", async () => {
  const stderr = new FakeStream();
  stderr.isTTY = true;

  const first = createLaqu({ stderr, env: {}, streamCapability: "tty" });
  first.createTask("first", { ratio: 0.25 });
  await first.close();

  const second = createLaqu({ stderr, env: {}, streamCapability: "tty" });
  second.createTask("second", { ratio: 0.5 });
  await second.close();

  strictEqual(countOccurrences(stderr.text(), "\u001b[?25l"), 2);
  strictEqual(countOccurrences(stderr.text(), "\u001b[?25h"), 2);
});

test("live runtime redraws on resize and removes its listener on close", async () => {
  const stderr = new ResizeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "tty", maxRows: 5 });
  runtime.createTask("resize-aware-task", { ratio: 0.5 });
  await runtime.flush();
  const chunksBeforeResize = stderr.chunks.length;

  strictEqual(stderr.listenerCount("resize"), 1);
  stderr.columns = 12;
  stderr.rows = 1;
  stderr.emit("resize");
  await runtime.flush();

  strictEqual(stderr.chunks.length > chunksBeforeResize, true);
  await runtime.close();
  strictEqual(stderr.listenerCount("resize"), 0);
});

test("live runtime erases its old rows after consecutive resizes during backpressure", async () => {
  const stderr = new DeferredDrainStream();
  stderr.isTTY = true;
  stderr.failNext = false;
  const runtime = createLaqu({ stderr, env: {}, theme: { useColor: false } });
  try {
    runtime.createTask("first");
    runtime.createTask("second");
    await runtime.flush();

    stderr.failNext = true;
    runtime.log("holding");
    stderr.columns = 10;
    stderr.emit("resize");
    stderr.columns = 8;
    stderr.emit("resize");
    const beforeRedraw = stderr.chunks.length;
    stderr.emit("drain");
    await runtime.flush();

    const redraw = stderr.chunks.slice(beforeRedraw).join("");
    // At eight columns, six 80-cell ledger lines reflow to 60 rows;
    // the nine-cell summary reflows to two more rows.
    strictEqual(countOccurrences(redraw, "\u001b[2K"), 62);
    strictEqual(countOccurrences(redraw, "\u001b[1A"), 61);
  } finally {
    stderr.emit("drain");
    await runtime.close();
  }
  strictEqual(stderr.listenerCount("resize"), 0);
});

test("process lifecycle handlers are opt-in and disposed on close", async () => {
  const before = processLifecycleListenerCounts();
  const defaultRuntime = createLaqu({
    stderr: new FakeStream(),
    env: {},
    streamCapability: "pipe",
  });
  await defaultRuntime.close();
  deepStrictEqual(processLifecycleListenerCounts(), before);

  const managedRuntime = createLaqu({
    stderr: new FakeStream(),
    env: {},
    streamCapability: "pipe",
    manageProcessLifecycle: true,
  });
  deepStrictEqual(processLifecycleListenerCounts(), {
    SIGINT: before.SIGINT + 1,
    SIGTERM: before.SIGTERM + 1,
    uncaughtException: before.uncaughtException + 1,
    unhandledRejection: before.unhandledRejection + 1,
  });

  await managedRuntime.close();
  deepStrictEqual(processLifecycleListenerCounts(), before);
});

test("process lifecycle signal does not wait for an unfinished scoped task", async () => {
  const fixture = resolve(process.cwd(), "test/fixtures/signal-hang.mjs");
  const child = spawn(process.execPath, [fixture], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const ready = new Promise<void>((resolveReady, rejectReady) => {
    child.once("error", rejectReady);
    child.on("message", (message) => {
      if (message === "ready") {
        resolveReady();
      }
    });
  });
  const exited = new Promise<void>((resolveExited, rejectExited) => {
    child.once("error", rejectExited);
    child.once("exit", () => resolveExited());
  });

  try {
    await ready;
    child.send("interrupt");
    await new Promise<void>((resolveExit, rejectTimeout) => {
      const timer = setTimeout(
        () => rejectTimeout(new Error(`signal fixture did not exit: ${stderr}`)),
        1_000,
      );
      void exited.then(
        () => {
          clearTimeout(timer);
          resolveExit();
        },
        (error: unknown) => {
          clearTimeout(timer);
          rejectTimeout(error);
        },
      );
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }
});

test("process lifecycle preserves non-Error rejection reasons", () => {
  const reason = { code: "CUSTOM_REJECTION" };
  const error = unknownToRejectionError(reason);

  strictEqual(error.message, "Unhandled promise rejection: Non-Error thrown");
  strictEqual((error as Error & { readonly cause?: unknown }).cause, reason);
});

test("dirty progress updates coalesce until explicit flush", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  const task = runtime.createTask("coalesce", { total: 10 });
  const writesAfterStart = stderr.chunks.length;

  task.advance(1);
  task.advance(1);
  task.advance(1);

  strictEqual(stderr.chunks.length, writesAfterStart);
  await runtime.flush();
  strictEqual(stderr.text().includes("30%"), true);
  await runtime.close();
});

test("burst progress updates do not emit one frame per mutation", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, streamCapability: "pipe" });
  const task = runtime.createTask("burst", { total: 1000 });
  const writesAfterCreate = stderr.chunks.length;

  for (let index = 0; index < 1000; index += 1) {
    task.advance(1);
  }

  strictEqual(stderr.chunks.length, writesAfterCreate);
  await runtime.flush();
  strictEqual(stderr.text().includes("100%"), true);
  await runtime.close();
});

function countOccurrences(text: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let offset = 0;
  while (true) {
    const index = text.indexOf(needle, offset);
    if (index === -1) {
      return count;
    }
    count += 1;
    offset = index + needle.length;
  }
}

function processLifecycleListenerCounts(): {
  readonly SIGINT: number;
  readonly SIGTERM: number;
  readonly uncaughtException: number;
  readonly unhandledRejection: number;
} {
  return {
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    uncaughtException: process.listenerCount("uncaughtException"),
    unhandledRejection: process.listenerCount("unhandledRejection"),
  };
}
