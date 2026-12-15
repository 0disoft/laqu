import { deepStrictEqual, rejects, strictEqual, throws } from "node:assert";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import test from "node:test";

import { createLaqu, type LaquEvent } from "../src/compat.js";
import { PendingOutputBudget } from "../src/output-budget.js";
import { TaskStore } from "../src/task-store.js";

class MemoryStream extends EventEmitter {
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
}

class ImmediateWritable extends Writable {
  readonly chunks: string[] = [];

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void): void {
    this.chunks.push(chunk.toString("utf8"));
    callback();
  }
}

for (const format of ["human", "json", "ndjson"] as const) {
  for (const Sink of [MemoryStream, ImmediateWritable]) {
    test(`${format}: ${Sink.name} preserves 5,000 synchronous task lifecycles`, async () => {
      const stream = new Sink();
      const runtime = createLaqu({ statusStream: stream, format, env: {} });
      for (let index = 0; index < 5_000; index++) runtime.createTask(`item-${index}`).succeed();
      await runtime.close();
      const text = stream.chunks.join("");
      if (format === "human") {
        strictEqual(text.trim().split("\n").length, 10_000);
        strictEqual(text.includes("item-4999"), true);
      } else {
        const events = (
          format === "json"
            ? JSON.parse(text)
            : text
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line))
        ) as LaquEvent[];
        const tasks = events.filter((event) => event.type === "task");
        strictEqual(tasks.length, 10_000);
        for (let index = 0; index < 5_000; index++) {
          deepStrictEqual(
            tasks
              .slice(index * 2, index * 2 + 2)
              .map((event) => [event.task.title, event.task.status]),
            [
              [`item-${index}`, "running"],
              [`item-${index}`, "succeeded"],
            ],
          );
        }
        strictEqual(events.at(-1)?.type, "summary");
      }
      for (const event of ["drain", "error", "close", "finish"])
        strictEqual(stream.listenerCount(event), 0);
    });
  }
}

test("blocked synchronous bursts still fail at the pending-record bound", async () => {
  class BlockedStream extends MemoryStream {
    override write(chunk: string): boolean {
      super.write(chunk);
      return false;
    }
  }
  const stream = new BlockedStream();
  const runtime = createLaqu({ statusStream: stream, format: "ndjson", env: {} });
  for (let index = 0; index < 2_100; index++) runtime.createTask("blocked").succeed();
  await rejects(runtime.close(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
  for (const event of ["drain", "error", "close", "finish"])
    strictEqual(stream.listenerCount(event), 0);
});

test("the pending output limit measures encoded UTF-8 bytes, including line breaks", async () => {
  const stream = new MemoryStream();
  for (const invalid of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    throws(
      () => createLaqu({ statusStream: stream, maxPendingOutputBytes: invalid }),
      /maxPendingOutputBytes/u,
    );
  }
  const exact = createLaqu({ statusStream: stream, maxPendingOutputBytes: 9, env: {} });
  exact.log("💡💡");
  await exact.flush();
  exact.log("💡💡");
  await exact.close();
  deepStrictEqual(stream.chunks, ["💡💡\n", "💡💡\n"]);

  const overflow = createLaqu({ statusStream: stream, maxPendingOutputBytes: 8, env: {} });
  overflow.log("💡💡");
  await rejects(overflow.flush(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
  await rejects(overflow.close(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
  deepStrictEqual(stream.chunks, ["💡💡\n", "💡💡\n"]);
});

for (const capability of ["pipe", "tty"] as const) {
  test(`${capability}: the journal and an outstanding custom stream write share a byte limit`, async () => {
    const stream = new (class extends MemoryStream {
      override write(chunk: string): boolean {
        super.write(chunk);
        return false;
      }
    })();
    const runtime = createLaqu({
      statusStream: stream,
      streamCapability: capability,
      maxPendingOutputBytes: 64,
      env: {},
      theme: { useColor: false },
    });
    const log = "x".repeat(34);
    runtime.log(log);
    strictEqual(stream.chunks.length, 1);
    runtime.log(log);
    await rejects(runtime.flush(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
    await rejects(runtime.close(), { code: "LAQU_OUTPUT_BUFFER_OVERFLOW" });
    strictEqual(stream.listenerCount("drain"), 0);
    strictEqual(
      stream.chunks.some((chunk) => chunk.includes(`${log}\n${log}`)),
      false,
    );
  });
}

test("discarded retained logs release their journal bytes before counting new logs", () => {
  const budget = new PendingOutputBudget(10);
  const store = new TaskStore({ outputBudget: budget, recordOutput: true, maxLogs: 1 });
  store.addLog("first!");
  store.addLog("second");
  const snapshot = store.snapshot(true);
  strictEqual(snapshot.outputOverflowed, false);
  deepStrictEqual(
    snapshot.outputRecords?.map((entry) => entry.kind === "log" && entry.log.message),
    ["second"],
  );
  strictEqual(budget.replace(0, budget.limit), true);
});
