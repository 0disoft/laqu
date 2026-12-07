import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import { logEvent } from "../src/events.js";
import { PendingOutputBudget } from "../src/output-budget.js";
import { LaquOutputError, OutputCoordinator } from "../src/output-coordinator.js";
import type { Renderer } from "../src/renderer.js";
import type { RuntimeSnapshot } from "../src/task-store.js";
import type { StreamTarget } from "../src/types.js";

class BackpressureStream extends EventEmitter implements StreamTarget {
  readonly chunks: string[] = [];
  failNext = true;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    return true;
  }
}

class UnsupportedBackpressureStream implements StreamTarget {
  readonly chunks: string[] = [];
  failNext = true;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    return true;
  }
}

class MissingOffBackpressureStream implements StreamTarget {
  readonly chunks: string[] = [];
  failNext = true;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    return true;
  }

  on(): unknown {
    throw new Error("drain listener should not be registered without off");
  }
}

class HangingBackpressureStream extends EventEmitter implements StreamTarget {
  readonly chunks: string[] = [];
  failNext = true;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    return true;
  }
}

class DeferredWritable extends Writable {
  readonly chunks: string[] = [];
  readonly pending: Array<(error?: Error | null) => void> = [];

  constructor() {
    super({ decodeStrings: false });
  }

  override _write(
    chunk: string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(chunk);
    this.pending.push(callback);
  }

  complete(error?: Error): void {
    this.pending.shift()?.(error);
  }
}

const renderer: Renderer = {
  render(snapshot: RuntimeSnapshot) {
    return { kind: "plain", lines: [`snapshot-${snapshot.createdAt}`] };
  },
};

const jsonRenderer: Renderer = {
  render(snapshot: RuntimeSnapshot) {
    return { kind: "json", events: [logEvent(`event-${snapshot.createdAt}`, snapshot.createdAt)] };
  },
};

const liveRenderer: Renderer = {
  render(snapshot: RuntimeSnapshot) {
    return {
      kind: "live",
      scrollbackLines: [`log-${snapshot.createdAt}`],
      lines: [`snapshot-${snapshot.createdAt}`],
    };
  },
};

for (const mode of ["plain", "json"]) {
  test(`continuous ${mode} backpressure releases consumed frames before the queue empties`, () => {
    const result = spawnSync(
      process.execPath,
      ["--expose-gc", resolve("test/fixtures/pending-frame-retention.mjs"), mode],
      { encoding: "utf8", timeout: 15_000 },
    );
    strictEqual(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    strictEqual(report.collectedFrames, 2_048);
    strictEqual(report.maxPendingFrames, 3);
    strictEqual(report.writes, 5_003);
  });
}

test("backpressure preserves pending plain frames", async () => {
  const stream = new BackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  coordinator.render(snapshot(3));
  stream.emit("drain");
  await coordinator.flush();

  strictEqual(stream.chunks.join("").includes("snapshot-2"), true);
  strictEqual(stream.chunks.join("").includes("snapshot-3"), true);
});

test("backpressure preserves burst plain frames while waiting for drain", async () => {
  const stream = new BackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false);

  coordinator.render(snapshot(1));
  for (let createdAt = 2; createdAt <= 1000; createdAt += 1) {
    coordinator.render(snapshot(createdAt));
  }

  strictEqual(stream.chunks.length, 1);
  stream.emit("drain");
  await coordinator.flush();

  const output = stream.chunks.join("");
  strictEqual(output.includes("snapshot-999"), true);
  strictEqual(output.includes("snapshot-1000"), true);
});

test("unsupported custom backpressure stream fails explicitly", async () => {
  const stream = new UnsupportedBackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BACKPRESSURE_UNSUPPORTED",
  });

  const output = stream.chunks.join("");
  strictEqual(output.includes("snapshot-1"), true);
  strictEqual(output.includes("snapshot-2"), false);
});

test("backpressure without listener cleanup fails explicitly", async () => {
  const stream = new MissingOffBackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BACKPRESSURE_UNSUPPORTED",
  });

  const output = stream.chunks.join("");
  strictEqual(output.includes("snapshot-1"), true);
  strictEqual(output.includes("snapshot-2"), false);
});

test("backpressure timeout is sticky and observable", async () => {
  const stream = new HangingBackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false, "none", 1);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BACKPRESSURE_TIMEOUT",
  });
  await rejects(coordinator.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BACKPRESSURE_TIMEOUT",
  });

  const output = stream.chunks.join("");
  strictEqual(output.includes("snapshot-1"), true);
  strictEqual(output.includes("snapshot-2"), false);
});

test("drain listener failures propagate to the failure signal and release pending output", async () => {
  for (const hook of ["newListener", "removeListener"] as const) {
    const stream = new BackpressureStream();
    const cause = new Error(hook);
    stream.on(hook, (name: string | symbol) => {
      if (name === "drain") throw cause;
    });
    const budget = new PendingOutputBudget(64);
    const coordinator = new OutputCoordinator(
      stream,
      renderer,
      false,
      "none",
      1_000,
      4_096,
      budget,
    );
    const failure = coordinator.failureSignal;

    coordinator.render(snapshot(1));
    if (hook === "removeListener") stream.emit("drain");
    await rejects(coordinator.flush(), {
      name: "LaquOutputError",
      code: "LAQU_OUTPUT_WRITE_FAILED",
      cause,
    });
    strictEqual(failure.aborted, true);
    await rejects(coordinator.close(), (error) => error === failure.reason);
    strictEqual(stream.listenerCount("drain"), 0);
    strictEqual(budget.replace(0, budget.limit), true);
  }
});

test("a synchronous drain during registration settles the wait and detaches the listener", async () => {
  const stream = new BackpressureStream();
  stream.on("newListener", (name: string | symbol, listener: () => void) => {
    if (name === "drain") listener();
  });
  const coordinator = new OutputCoordinator(stream, renderer, false);
  coordinator.render(snapshot(1));
  await coordinator.flush();
  strictEqual(stream.listenerCount("drain"), 0);
  strictEqual(coordinator.failureSignal.aborted, false);
  await coordinator.close();
});

test("stream errors without backpressure remain sticky until close", async () => {
  const stream = new BackpressureStream();
  stream.failNext = false;
  const coordinator = new OutputCoordinator(stream, renderer, false);
  coordinator.render(snapshot(1));
  await coordinator.flush();

  stream.emit("error", new Error("asynchronous write failure"));
  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
  await rejects(coordinator.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
  strictEqual(stream.listenerCount("error"), 0);
  strictEqual(stream.listenerCount("close"), 0);
  strictEqual(stream.listenerCount("finish"), 0);
});

test("flush waits for a Node Writable write even when write returns true", async () => {
  const stream = new DeferredWritable();
  const coordinator = new OutputCoordinator(stream, renderer, false);
  coordinator.render(snapshot(1));

  const flushing = coordinator.flush();
  let completed = false;
  void flushing.then(() => {
    completed = true;
  });
  await Promise.resolve();
  strictEqual(completed, false);

  stream.complete();
  await flushing;
  strictEqual(completed, true);
  await coordinator.close();
  strictEqual(stream.listenerCount("error"), 0);
});

test("Node Writable write callback failures remain sticky", async () => {
  const stream = new DeferredWritable();
  const coordinator = new OutputCoordinator(stream, renderer, false);
  coordinator.render(snapshot(1));

  const flushing = coordinator.flush();
  stream.complete(new Error("late write failure"));
  await rejects(flushing, {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
  await rejects(coordinator.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_FAILED",
  });
  strictEqual(stream.listenerCount("error"), 0);
});

test("Node Writable writes that never complete fail within the output deadline", async () => {
  const stream = new DeferredWritable();
  const coordinator = new OutputCoordinator(stream, renderer, false, "none", 5);
  coordinator.render(snapshot(1));

  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_TIMEOUT",
  });
  await rejects(coordinator.close(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_WRITE_TIMEOUT",
  });
  stream.complete();
  strictEqual(stream.listenerCount("error"), 0);
});

for (const mode of ["late", "late-no-destroy", "caller", "success", "cleanup", "eventless"]) {
  test(`late Writable completion after close is contained and cleaned up (${mode})`, () => {
    const result = spawnSync(
      process.execPath,
      [resolve("test/fixtures/late-write-error.mjs"), mode],
      {
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    strictEqual(result.status, 0, result.stderr);
    strictEqual(result.stderr, "");
    strictEqual(JSON.parse(result.stdout).survived, true);
  });
}

for (const mode of ["unrelated", "unrelated-during"]) {
  test(`late Writable cleanup leaves unrelated caller errors observable (${mode})`, () => {
    const result = spawnSync(
      process.execPath,
      [resolve("test/fixtures/late-write-error.mjs"), mode],
      { encoding: "utf8", timeout: 10_000 },
    );
    strictEqual(result.status, 1);
    strictEqual(result.stderr.includes("unrelated caller error"), true, result.stderr);
  });
}

test("pending output queue fails explicitly at its bound", async () => {
  const stream = new HangingBackpressureStream();
  const coordinator = new OutputCoordinator(stream, renderer, false, "none", 1_000, 2);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  coordinator.render(snapshot(3));
  coordinator.render(snapshot(4));

  await rejects(coordinator.flush(), {
    name: "LaquOutputError",
    code: "LAQU_OUTPUT_BUFFER_OVERFLOW",
  });
});

test("LaquOutputError exposes a stable public code and cause", () => {
  const cause = new Error("synthetic cause");
  const error = new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "write failed", { cause });

  strictEqual(error.name, "LaquOutputError");
  strictEqual(error.code, "LAQU_OUTPUT_WRITE_FAILED");
  strictEqual(error.cause, cause);
});

test("backpressure preserves pending JSON events instead of replacing them", async () => {
  const stream = new BackpressureStream();
  const coordinator = new OutputCoordinator(stream, jsonRenderer, false, "ndjson");

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  coordinator.render(snapshot(3));
  stream.emit("drain");
  await coordinator.flush();

  const output = stream.chunks.join("");
  strictEqual(output.includes("event-1"), true);
  strictEqual(output.includes("event-2"), true);
  strictEqual(output.includes("event-3"), true);
});

test("a new JSON batch stays behind previously queued events after drain", async () => {
  const stream = new BackpressureStream();
  const budget = new PendingOutputBudget(512);
  const coordinator = new OutputCoordinator(
    stream,
    jsonRenderer,
    false,
    "array",
    undefined,
    undefined,
    budget,
  );
  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  stream.emit("drain");
  coordinator.render(snapshot(3));
  await coordinator.close();
  deepStrictEqual(
    JSON.parse(stream.chunks.join("")),
    [1, 2, 3].map((time) => logEvent(`event-${time}`, time)),
  );
  strictEqual(budget.replace(0, budget.limit), true);
});

test("a Node Writable holds its byte reservation through its write callback", async () => {
  const stream = new DeferredWritable();
  const budget = new PendingOutputBudget(18);
  const coordinator = new OutputCoordinator(
    stream,
    renderer,
    false,
    "none",
    undefined,
    undefined,
    budget,
  );
  coordinator.writeFrame({ kind: "plain", lines: ["012345678"] });
  coordinator.writeFrame({ kind: "plain", lines: ["abcdefgh"] });
  await rejects(coordinator.flush(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
  await rejects(coordinator.close(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
  deepStrictEqual(stream.chunks, ["012345678\n"]);
  stream.complete();
  strictEqual(budget.replace(0, budget.limit), true);
});

test("a queued live redraw replaces old screen bytes and keeps scrollback", async () => {
  const stream = new BackpressureStream();
  const budget = new PendingOutputBudget(100);
  const coordinator = new OutputCoordinator(
    stream,
    renderer,
    true,
    "none",
    undefined,
    undefined,
    budget,
  );
  coordinator.writeFrame({ kind: "live", scrollbackLines: [], lines: ["initial"] });
  coordinator.writeFrame({ kind: "live", scrollbackLines: ["first log"], lines: ["a".repeat(48)] });
  coordinator.writeFrame({
    kind: "live",
    scrollbackLines: ["second log"],
    lines: ["b".repeat(48)],
  });
  stream.emit("drain");
  await coordinator.close();
  const text = stream.chunks.join("");
  strictEqual(text.includes("a".repeat(48)), false);
  strictEqual(text.includes(`first log\nsecond log\n${"b".repeat(48)}`), true);
  strictEqual(budget.replace(0, budget.limit), true);
});

test("backpressure preserves live scrollback while keeping latest live frame", async () => {
  const stream = new BackpressureStream();
  const coordinator = new OutputCoordinator(stream, liveRenderer, true);

  coordinator.render(snapshot(1));
  coordinator.render(snapshot(2));
  coordinator.render(snapshot(3));
  stream.emit("drain");
  await coordinator.flush();

  const output = stream.chunks.join("");
  strictEqual(output.includes("log-2"), true);
  strictEqual(output.includes("log-3"), true);
  strictEqual(output.includes("snapshot-2"), false);
  strictEqual(output.includes("snapshot-3"), true);
});

test("live close waits for final cursor restore backpressure", async () => {
  const stream = new BackpressureStream();
  stream.failNext = false;
  const coordinator = new OutputCoordinator(stream, liveRenderer, true);

  coordinator.render(snapshot(1));
  await coordinator.flush();
  stream.failNext = true;
  const closing = coordinator.close();
  await Promise.resolve();

  strictEqual(coordinator.lease.closed, false);
  stream.emit("drain");
  await closing;
  strictEqual(coordinator.lease.closed, true);
  strictEqual(stream.chunks.join("").includes("\u001b[?25h"), true);
});

function snapshot(createdAt: number): RuntimeSnapshot {
  return {
    tasks: [],
    logs: [],
    summary: {
      total: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    },
    createdAt,
  };
}
