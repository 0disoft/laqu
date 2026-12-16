import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, getEventListeners, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";

import {
  createLaqu,
  LaquOutputError,
  LaquProcessError,
  type LaquEvent,
  type TrackProcessOptions,
} from "../src/compat.js";

function fixture() {
  const chunks: string[] = [];
  const stdout: string[] = [];
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    stdout: {
      write: (chunk) => {
        stdout.push(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    },
  });
  return {
    runtime,
    stdout,
    events(): LaquEvent[] {
      return chunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LaquEvent);
    },
    async close() {
      await runtime.close();
    },
  };
}

function child(code: string): ChildProcess {
  return spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] });
}

test("process tracking preserves binary stdout and sends stderr logs through the runtime", async () => {
  const f = fixture();
  const process = child(
    "process.stdout.write(Buffer.from([0,255,27,10])); process.stderr.write('build log\\n');",
  );
  const output = await f.runtime.trackProcess(process, { stdout: "capture", title: "Build" });
  await f.close();
  deepStrictEqual(output.stdout, Buffer.from([0, 255, 27, 10]));
  strictEqual(output.stderr, undefined);
  strictEqual(output.exitCode, 0);
  deepStrictEqual(f.stdout, []);
  ok(f.events().some((event) => event.type === "log" && event.message === "build log"));
  ok(
    f
      .events()
      .some(
        (event) =>
          event.type === "task" &&
          event.task.title === "Build" &&
          event.task.status === "succeeded",
      ),
  );
  strictEqual(process.listenerCount("error"), 0);
  strictEqual(process.listenerCount("close"), 0);
});

test("stdout/stderr independently support log, capture and ignore modes", async () => {
  const f = fixture();
  const output = await f.runtime.trackProcess(
    child("process.stdout.write('visible\\n'); process.stderr.write('data');"),
    { stdout: "log", stderr: "capture" },
  );
  const ignored = await f.runtime.trackProcess(
    child("process.stdout.write('hidden'); process.stderr.write('hidden');"),
    { stdout: "ignore", stderr: "ignore" },
  );
  await f.close();
  strictEqual(output.stdout, undefined);
  strictEqual(output.stderr?.toString(), "data");
  strictEqual(ignored.stdout, undefined);
  strictEqual(ignored.stderr, undefined);
  deepStrictEqual(
    f
      .events()
      .filter((event) => event.type === "log")
      .map((event) => event.message),
    ["visible"],
  );
});

test("nonzero exit rejects with captured output and marks the task failed", async () => {
  const f = fixture();
  await rejects(
    f.runtime.trackProcess(child("process.stdout.write('result'); process.exitCode=7;"), {
      stdout: "capture",
    }),
    (error) => {
      ok(error instanceof LaquProcessError);
      strictEqual(error.code, "LAQU_PROCESS_EXIT");
      strictEqual(error.result.exitCode, 7);
      strictEqual(error.result.stdout?.toString(), "result");
      return true;
    },
  );
  await f.close();
  ok(f.events().some((event) => event.type === "task" && event.task.status === "failed"));
});

test("spawn failure preserves the original Node error instead of replacing it", async () => {
  const f = fixture();
  const missing = spawn("laqu-command-that-does-not-exist-7e5ce", [], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let original: Error | undefined;
  missing.once("error", (error) => {
    original = error;
  });
  await rejects(
    f.runtime.trackProcess(missing, { stdout: "capture" }),
    (error) => error === original,
  );
  await f.close();
  ok(f.events().some((event) => event.type === "task" && event.task.status === "failed"));
});

test("abort terminates the direct child, preserves the reason and removes listeners", async () => {
  for (const preAborted of [false, true]) {
    const f = fixture();
    const controller = new AbortController();
    const reason = new Error("cancel build");
    if (preAborted) controller.abort(reason);
    const process = child("setInterval(()=>{}, 1000)");
    const tracked = f.runtime.trackProcess(process, {
      stdout: "ignore",
      signal: controller.signal,
    });
    if (!preAborted) controller.abort(reason);
    await rejects(tracked, (error) => error === reason);
    await f.close();
    ok(process.exitCode !== null || process.signalCode !== null);
    strictEqual(getEventListeners(controller.signal, "abort").length, 0);
    strictEqual(process.listenerCount("error"), 0);
    ok(f.events().some((event) => event.type === "task" && event.task.status === "cancelled"));
  }
});

test("external signal termination produces a failed process result", async () => {
  const f = fixture();
  const process = child("setInterval(()=>{},1000)");
  const tracked = f.runtime.trackProcess(process, { stdout: "ignore" });
  process.kill("SIGTERM");
  await rejects(
    tracked,
    (error) =>
      error instanceof LaquProcessError &&
      error.code === "LAQU_PROCESS_SIGNAL" &&
      error.result.signal === "SIGTERM",
  );
  await f.close();
});

test("runtime close waits for tracked work and still accepts its trailing log output", async () => {
  const f = fixture();
  const process = child(
    "process.stdin.once('data',()=>{ process.stderr.write('trailing log'); process.stdin.destroy(); });",
  );
  const tracked = f.runtime.trackProcess(process, { stdout: "ignore" });
  const closing = f.runtime.close();
  process.stdin!.end("finish");
  await tracked;
  await closing;
  ok(f.events().some((event) => event.type === "log" && event.message === "trailing log"));
  ok(f.events().some((event) => event.type === "summary" && event.tasks.succeeded === 1));
});

test("a status output failure stops a child that is waiting after one log line", async () => {
  const cause = new Error("status destination unavailable");
  const marker = "child waiting for more work";
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    stderr: {
      write(chunk) {
        if (chunk.includes(marker)) throw cause;
        return true;
      },
    },
  });
  const process = child(
    `process.stdout.write(${JSON.stringify(marker + "\n")}); process.stdin.resume();`,
  );
  const failedWrite = (error: unknown) =>
    error instanceof LaquOutputError &&
    error.code === "LAQU_OUTPUT_WRITE_FAILED" &&
    error.cause === cause;
  await rejects(
    runtime.trackProcess(process, { stdout: "log", signal: AbortSignal.timeout(5_000) }),
    failedWrite,
  );
  await rejects(runtime.close(), failedWrite);
  ok(process.exitCode !== null || process.signalCode !== null);
});

test("a child output pipe error preserves the cause and releases the process", async () => {
  const f = fixture();
  const subprocess = child("process.stdin.resume();");
  const { stdout, stderr } = subprocess;
  ok(stdout && stderr);
  const cause = new Error("child stdout unavailable");
  let closed = false;
  subprocess.once("close", () => {
    closed = true;
  });
  const failOutput = once(subprocess, "spawn").then(() => {
    stdout.destroy(cause);
  });
  try {
    await Promise.all([
      failOutput,
      rejects(
        f.runtime.trackProcess(subprocess, {
          stdout: "capture",
          stderr: "capture",
          signal: AbortSignal.timeout(5_000),
        }),
        (error) => error === cause,
      ),
    ]);
    strictEqual(closed, true);
    strictEqual(stdout.destroyed, true);
    strictEqual(stderr.destroyed, true);
  } finally {
    if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill();
    await f.close();
  }
});

test("capture overflow preserves the binary prefix up to maxBuffer", async () => {
  const f = fixture();
  const bytes = [255, 0, 128, 65];
  try {
    for (const maxBuffer of [0, 3]) {
      const process = child(`process.stdout.write(Buffer.from(${JSON.stringify(bytes)}))`);
      await rejects(
        f.runtime.trackProcess(process, { stdout: "capture", maxBuffer }),
        (error: unknown) => {
          if (!(error instanceof LaquProcessError)) return false;
          strictEqual(error.code, "LAQU_PROCESS_OUTPUT_LIMIT");
          deepStrictEqual(error.result.stdout, Buffer.from(bytes.slice(0, maxBuffer)));
          return true;
        },
      );
    }
  } finally {
    await f.close();
  }
});

test("capture limits bound memory and terminate output-producing children", async () => {
  const f = fixture();
  const process = child("process.stdout.write(Buffer.alloc(10000)); setInterval(()=>{},1000);");
  await rejects(
    f.runtime.trackProcess(process, { stdout: "capture", maxBuffer: 100 }),
    (error) =>
      error instanceof LaquProcessError &&
      error.code === "LAQU_PROCESS_OUTPUT_LIMIT" &&
      error.result.stdout?.length === 100,
  );
  await f.close();
  ok(process.exitCode !== null || process.signalCode !== null);
});

test("the combined capture limit is inclusive across stdout and stderr", async () => {
  const f = fixture();
  const stdout = [0, 255, 10, 27];
  const stderr = [253, 128, 0];
  const source = `process.stdout.write(Buffer.from(${JSON.stringify(stdout)})); process.stderr.write(Buffer.from(${JSON.stringify(stderr)}));`;
  const totalBytes = stdout.length + stderr.length;
  const track = (maxBuffer: number) =>
    f.runtime.trackProcess(child(source), { stdout: "capture", stderr: "capture", maxBuffer });

  try {
    const exact = await track(totalBytes);
    deepStrictEqual(exact.stdout, Buffer.from(stdout));
    deepStrictEqual(exact.stderr, Buffer.from(stderr));

    await rejects(track(totalBytes - 1), (error: unknown) => {
      if (!(error instanceof LaquProcessError)) return false;
      strictEqual(error.code, "LAQU_PROCESS_OUTPUT_LIMIT");
      const captured = (error.result.stdout?.length ?? 0) + (error.result.stderr?.length ?? 0);
      strictEqual(captured, totalBytes - 1);
      deepStrictEqual(
        error.result.stdout,
        Buffer.from(stdout.slice(0, error.result.stdout?.length)),
      );
      deepStrictEqual(
        error.result.stderr,
        Buffer.from(stderr.slice(0, error.result.stderr?.length)),
      );
      return true;
    });
  } finally {
    await f.close();
  }
});

test("long UTF-8 logs are fragmented without losing characters or the final partial line", async () => {
  const f = fixture();
  const text = "abc😀한글".repeat(10);
  const process = child(`process.stdout.write(${JSON.stringify(text)});`);
  await f.runtime.trackProcess(process, { stdout: "log", maxLineLength: 4 });
  await f.close();
  const logs = f
    .events()
    .filter((event) => event.type === "log")
    .map((event) => event.message);
  strictEqual(logs.join(""), text);
  ok(logs.every((line) => line.length <= 4));
});

test("CRLF does not add fragments or remove carriage returns from log content", async () => {
  const f = fixture();
  const output = "abcd\r\n12345678\r\nabc\rX\n\r\n";
  const process = child(`process.stdout.write(${JSON.stringify(output)});`);
  await f.runtime.trackProcess(process, { stdout: "log", maxLineLength: 4 });
  await f.close();
  const logs = f
    .events()
    .filter((event) => event.type === "log")
    .map((event) => event.message);
  deepStrictEqual(logs, ["abcd", "1234", "5678", "abc\r", "X", ""]);
});

test("a final unterminated child log preserves a carriage return as content", async () => {
  for (const { output, expected } of [
    { output: "end\r", expected: ["end\r"] },
    { output: "full\r\n1234\r", expected: ["full", "1234", "\r"] },
  ]) {
    const f = fixture();
    const process = child(`process.stdout.write(${JSON.stringify(output)});`);
    await f.runtime.trackProcess(process, { stdout: "log", maxLineLength: 4 });
    await f.close();
    const logs = f.events().flatMap((event) => (event.type === "log" ? [event.message] : []));
    deepStrictEqual(logs, expected);
  }
});

test("invalid output modes/bounds reject promptly; callers retain control of their process", async () => {
  for (const options of [
    {},
    { stdout: "inherit" },
    { stdout: "ignore", maxBuffer: -1 },
    { stdout: "ignore", maxLineLength: 1 },
  ]) {
    const f = fixture();
    const process = child("setInterval(()=>{},1000)");
    try {
      await rejects(f.runtime.trackProcess(process, options as TrackProcessOptions), TypeError);
    } finally {
      const closed = once(process, "close");
      process.kill();
      await closed;
      await f.close();
    }
  }
});

test("late attachment rejects instead of waiting for an already emitted close event", async () => {
  const f = fixture();
  const process = child("");
  process.stdout!.resume();
  process.stderr!.resume();
  await once(process, "close");
  await rejects(
    f.runtime.trackProcess(process, { stdout: "ignore" }),
    /before child stdio closes/u,
  );
  await f.close();
});

test("duplicate trackers reject without stealing the first tracker's output", async () => {
  const f = fixture();
  const process = child("process.stdout.write('owner');");
  const first = f.runtime.trackProcess(process, { stdout: "capture" });
  await rejects(f.runtime.trackProcess(process, { stdout: "ignore" }), /already tracked/u);
  strictEqual((await first).stdout?.toString(), "owner");
  await f.close();
});

test("abort releases pipes held open after the direct child has already exited", async () => {
  class ExitedChild extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    exitCode = 0;
    signalCode = null;
    constructor() {
      super();
      let closed = 0;
      const onPipeClose = () => {
        if (++closed === 2) this.emit("close", 0, null);
      };
      this.stdout.once("close", onPipeClose);
      this.stderr.once("close", onPipeClose);
    }
    kill() {
      throw new Error("exited child must not receive a signal");
    }
  }
  const f = fixture();
  const process = new ExitedChild();
  const controller = new AbortController();
  const reason = new Error("stop open pipes");
  const tracked = f.runtime.trackProcess(process as unknown as ChildProcess, {
    stdout: "capture",
    signal: controller.signal,
  });
  controller.abort(reason);
  await rejects(tracked, (error) => error === reason);
  await f.close();
  ok(process.stdout.destroyed && process.stderr.destroyed);
});

test("cancellation escalates to SIGKILL after the grace period", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class StubbornChild extends EventEmitter {
    stdout = new PassThrough();
    stderr = new PassThrough();
    exitCode = null;
    signalCode: NodeJS.Signals | null = null;
    signals: string[] = [];
    kill(signal: NodeJS.Signals) {
      this.signals.push(signal);
      if (signal === "SIGKILL") {
        this.signalCode = signal;
        this.stdout.end();
        this.stderr.end();
        this.emit("close", null, signal);
      }
      return true;
    }
  }
  const f = fixture();
  const process = new StubbornChild();
  const controller = new AbortController();
  const reason = new Error("stop stubborn process");
  const tracked = f.runtime.trackProcess(process as unknown as ChildProcess, {
    stdout: "ignore",
    signal: controller.signal,
    killTimeoutMs: 50,
  });
  controller.abort(reason);
  deepStrictEqual(process.signals, ["SIGTERM"]);
  t.mock.timers.tick(50);
  await rejects(tracked, (error) => error === reason);
  await f.close();
  deepStrictEqual(process.signals, ["SIGTERM", "SIGKILL"]);
});
