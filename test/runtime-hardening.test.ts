import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import type { LaquEvent } from "../src/events.js";
import { createLaqu, LaquOutputError } from "../src/compat.js";
import { OutputCoordinator } from "../src/output-coordinator.js";
import type { Renderer } from "../src/renderer.js";
import type { StreamTarget } from "../src/types.js";

type Listener = (...args: readonly unknown[]) => void;

class FakeStream implements StreamTarget {
  readonly chunks: string[] = [];
  isTTY = false;
  columns = 80;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
}

class ThrowingStream implements StreamTarget {
  isTTY = false;
  columns = 80;

  write(): boolean {
    throw new Error("EPIPE synthetic");
  }
}

class BackpressureThenThrowStream implements StreamTarget {
  readonly chunks: string[] = [];
  readonly listeners = new Map<string, Set<Listener>>();
  isTTY = false;
  columns = 80;
  #writes = 0;

  write(chunk: string): boolean {
    this.#writes += 1;
    this.chunks.push(chunk);
    if (this.#writes === 1) {
      return false;
    }
    throw new Error("EPIPE synthetic");
  }

  on(event: "drain" | "error" | "close" | "finish", listener: Listener): unknown {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off(event: "drain" | "error" | "close" | "finish", listener: Listener): unknown {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: "drain" | "error" | "close" | "finish"): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener();
    }
  }

  listenerCount(event: "drain" | "error" | "close" | "finish"): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

const nullRenderer: Renderer = {
  render: () => ({ kind: "none" }),
};

for (const progressPolicy of ["silent", "never"] as const) {
  test(`${progressPolicy} flush preserves stream failures without task output`, async () => {
    const stream = new BackpressureThenThrowStream();
    const runtime = createLaqu({ statusStream: stream, progressPolicy, checkForUpdates: false });
    const expected = { completed: true };
    strictEqual(await runtime.task("quiet work", () => expected), expected);
    const controller = new AbortController();
    runtime.createTask("cancelled quietly", { signal: controller.signal });
    controller.abort();
    await runtime.flush();
    strictEqual(stream.chunks.length, 0);
    stream.emit("error");
    await rejects(runtime.flush(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
    await rejects(runtime.close(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
    strictEqual(stream.chunks.length, 0);
    for (const event of ["error", "close", "finish"] as const) {
      strictEqual(stream.listenerCount(event), 0);
    }
  });
}

for (const mode of ["root", "child"]) {
  test(`abort safely cancels a manual ${mode} while close drains scoped work`, () => {
    const result = spawnSync(
      process.execPath,
      [resolve("test/fixtures/draining-abort.mjs"), mode],
      {
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    strictEqual(result.status, 0, result.stderr);
    strictEqual(result.stderr, "");
    strictEqual(JSON.parse(result.stdout).cancelled, true);
  });
}

test("runtime rejects invalid public option enums", () => {
  throws(() => createLaqu({ stderr: new FakeStream(), env: {}, format: "xml" as never }), {
    name: "TypeError",
    message: "format must be one of: human, json, ndjson",
  });
  throws(
    () =>
      createLaqu({
        stderr: new FakeStream(),
        env: {},
        progressPolicy: "stream-everything" as never,
      }),
    {
      name: "TypeError",
      message: "progressPolicy must be one of: auto, always, never, plain, jsonl, silent",
    },
  );
  throws(
    () => createLaqu({ stderr: new FakeStream(), env: {}, streamCapability: "printer" as never }),
    {
      name: "TypeError",
      message: "streamCapability must be one of: tty, ci, pipe, dumb",
    },
  );
});

for (const method of ["succeed", "cancel", "skip"] as const) {
  test(`an invalid ${method} message leaves the task recoverable`, async () => {
    const stderr = new FakeStream();
    const runtime = createLaqu({ stderr, env: {}, format: "json" });
    try {
      const task = runtime.createTask("work", { total: 2 });
      throws(() => task[method](123 as never), TypeError);
      task.advance(2);
      task.succeed("recovered");
    } finally {
      await runtime.close();
    }
    const events = JSON.parse(stderr.chunks.join("")) as LaquEvent[];
    const tasks = events.filter((event) => event.type === "task");
    deepStrictEqual(
      tasks.map((event) => event.task.status),
      ["running", "succeeded"],
    );
    strictEqual(tasks.at(-1)?.task.message, "recovered");
    deepStrictEqual(events.find((event) => event.type === "summary")?.tasks, {
      total: 1,
      running: 0,
      succeeded: 1,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    });
  });
}

test("an invalid scoped terminal message is counted as exactly one failed task", async () => {
  const stderr = new FakeStream();
  const runtime = createLaqu({ stderr, env: {}, format: "json" });
  try {
    await rejects(
      runtime.task("work", (task) => task.succeed(123 as never)),
      TypeError,
    );
  } finally {
    await runtime.close();
  }
  const events = JSON.parse(stderr.chunks.join("")) as LaquEvent[];
  deepStrictEqual(events.find((event) => event.type === "summary")?.tasks, {
    total: 1,
    running: 0,
    succeeded: 0,
    failed: 1,
    cancelled: 0,
    skipped: 0,
  });
});

test("automatic flush does not leak unhandled rejections when status writes fail", async () => {
  const runtime = createLaqu({ stderr: new ThrowingStream(), env: {}, streamCapability: "pipe" });
  let unhandled: unknown;
  const onUnhandled = (reason: unknown) => {
    unhandled = reason;
  };
  process.once("unhandledRejection", onUnhandled);

  runtime.log("write failure should not kill the process");
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", onUnhandled);
  await rejects(runtime.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });

  strictEqual(unhandled, undefined);
});

test("a write failure survives delayed Writable destruction and runtime close", async () => {
  const cause = new Error("status write failed");
  let finishDestroy: (() => void) | undefined;
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback(cause);
    },
    destroy(error, callback) {
      finishDestroy = () => callback(error);
    },
  });
  const runtime = createLaqu({ stderr: stream, env: {}, format: "ndjson" });
  runtime.log("status message");

  const failure = await runtime.flush().catch((error: unknown) => error);
  ok(failure instanceof LaquOutputError);
  strictEqual(failure.code, "LAQU_OUTPUT_WRITE_FAILED");
  strictEqual(failure.cause, cause);
  await rejects(runtime.close(), (error) => error === failure);

  await setImmediate();
  ok(finishDestroy);
  finishDestroy();
  await setImmediate();
  strictEqual(stream.listenerCount("error"), 0);
  strictEqual(stream.listenerCount("close"), 0);
});

test("scoped callback failure keeps its original error when status output also fails", async () => {
  const runtime = createLaqu({ stderr: new ThrowingStream(), env: {}, streamCapability: "pipe" });
  const original = new Error("application failure");

  await rejects(
    runtime.task("failing work", () => {
      throw original;
    }),
    (error) => {
      strictEqual(error, original);
      return true;
    },
  );
  await rejects(runtime.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
});

test("successful scoped work keeps its result when status output fails", async () => {
  const runtime = createLaqu({ stderr: new ThrowingStream(), env: {}, streamCapability: "pipe" });
  const expected = { committed: true };
  let calls = 0;
  const result = await runtime.task("commit", () => {
    calls += 1;
    return expected;
  });
  strictEqual(result, expected);
  strictEqual(calls, 1);
  await rejects(runtime.flush(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
  await rejects(runtime.close(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
});

test("successful scoped work keeps its result when deferred close output fails", async () => {
  let fail = false;
  const runtime = createLaqu({
    statusStream: {
      write() {
        if (fail) throw new Error("broken output");
        return true;
      },
    },
    streamCapability: "pipe",
  });
  const result = await runtime.task("commit then close", async () => {
    await runtime.close();
    fail = true;
    return 123;
  });
  strictEqual(result, 123);
  await rejects(runtime.close(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
});

test("an explicit flush failure inside a callback remains its rejection", async () => {
  const runtime = createLaqu({ stderr: new ThrowingStream(), env: {}, streamCapability: "pipe" });
  await rejects(
    runtime.task("explicit delivery", async () => {
      await runtime.flush();
      return 123;
    }),
    { code: "LAQU_OUTPUT_WRITE_FAILED" },
  );
  await rejects(runtime.close(), { code: "LAQU_OUTPUT_WRITE_FAILED" });
});

test("pending drain listeners are cleaned up when replayed output write fails", async () => {
  const stream = new BackpressureThenThrowStream();
  const output = new OutputCoordinator(stream, nullRenderer, false);

  output.writeFrame({ kind: "plain", lines: ["first"] });
  output.writeFrame({ kind: "plain", lines: ["second"] });

  const flush = output.flush();
  stream.emit("drain");
  await rejects(flush, {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });

  strictEqual(stream.listenerCount("drain"), 0);
  strictEqual(stream.chunks.length, 2);
  await rejects(output.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
  strictEqual(stream.listenerCount("error"), 0);
  strictEqual(stream.listenerCount("close"), 0);
  strictEqual(stream.listenerCount("finish"), 0);
});
