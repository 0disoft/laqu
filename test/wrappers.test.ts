import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";

import { createLaqu, type LaquEvent, type LaquTaskEvent } from "../src/compat.js";

function recorder() {
  const chunks: string[] = [];
  const runtime = createLaqu({
    format: "ndjson",
    stderr: {
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    },
    env: {},
  });
  return {
    runtime,
    last(): LaquTaskEvent["task"] {
      const events = chunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LaquEvent);
      const task = events.filter((event): event is LaquTaskEvent => event.type === "task").at(-1);
      if (task === undefined) throw new Error("expected task event");
      return task.task;
    },
  };
}

test("iterate is lazy, infers array totals and awaits values without changing them", async () => {
  const { runtime, last } = recorder();
  const values = [{ id: 1 }, { id: 2 }];
  const iterator = runtime.iterate(
    values.map((value) => Promise.resolve(value)),
    { title: "items" },
  );
  const received = [];
  for await (const value of iterator) received.push(value);
  await runtime.close();
  strictEqual(received[0], values[0]);
  strictEqual(received[1], values[1]);
  strictEqual(last().title, "items");
  strictEqual(last().status, "succeeded");
  deepStrictEqual(last().ownProgress, {
    kind: "determinate",
    current: 2,
    total: 2,
    ratio: 1,
    overrun: false,
  });
});

test("unused iterate creates no task and unknown-length iterables remain counters", async () => {
  const { runtime, last } = recorder();
  runtime.iterate([1, 2]);
  async function* source() {
    yield "a";
    yield "b";
  }
  for await (const value of runtime.iterate(source())) strictEqual(typeof value, "string");
  await runtime.close();
  strictEqual(last().id, "task-1");
  deepStrictEqual(last().ownProgress, { kind: "counter", current: 2 });
});

test("breaking or throwing in the consumer closes the source and cancels the task", async () => {
  for (const throwInBody of [false, true]) {
    const { runtime, last } = recorder();
    let closed = false;
    function* source() {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true;
      }
    }
    const original = new Error("consumer failed");
    try {
      for await (const _value of runtime.iterate(source())) {
        if (throwInBody) throw original;
        break;
      }
    } catch (error) {
      strictEqual(error, original);
    }
    await runtime.close();
    strictEqual(closed, true);
    strictEqual(last().status, "cancelled");
    deepStrictEqual(last().ownProgress, { kind: "counter", current: 1 });
  }
});

test("iterate counts only delivered promise values from an async iterator", async () => {
  const { runtime, last } = recorder();
  const original = new Error("rejected item");
  const source: AsyncIterable<Promise<number>> = {
    [Symbol.asyncIterator]() {
      let first = true;
      return {
        async next() {
          const value = first ? Promise.resolve(42) : Promise.reject(original);
          first = false;
          return { done: false, value };
        },
      };
    },
  };
  const iterator = runtime.iterate(source);
  deepStrictEqual(await iterator.next(), { done: false, value: 42 });
  await rejects(iterator.next(), (error) => error === original);
  await runtime.close();
  strictEqual(last().status, "failed");
  deepStrictEqual(last().ownProgress, { kind: "counter", current: 1 });
});

test("source errors preserve identity and fail the task", async () => {
  const { runtime, last } = recorder();
  const original = new Error("source failed");
  async function* source() {
    yield 1;
    throw original;
  }
  await rejects(
    async () => {
      for await (const _value of runtime.iterate(source())) {
        /* consume */
      }
    },
    (error) => error === original,
  );
  await runtime.close();
  strictEqual(last().status, "failed");
});

test("iterate checks abort before pulling and between delivered items", async () => {
  for (const preAborted of [false, true]) {
    const { runtime, last } = recorder();
    const controller = new AbortController();
    const reason = new Error("stop");
    let pulls = 0;
    let closed = false;
    async function* source() {
      try {
        while (true) {
          pulls += 1;
          yield pulls;
        }
      } finally {
        closed = true;
      }
    }
    if (preAborted) controller.abort(reason);
    await rejects(
      async () => {
        for await (const _value of runtime.iterate(source(), { signal: controller.signal }))
          controller.abort(reason);
      },
      (error) => error === reason,
    );
    await runtime.close();
    strictEqual(pulls, preAborted ? 0 : 1);
    strictEqual(closed, !preAborted);
    strictEqual(last().status, "cancelled");
  }
});

test("iterate handles a rejected item returned by a cancelled pull", async () => {
  const { runtime, last } = recorder();
  const controller = new AbortController();
  const reason = new Error("cancel pull");
  let closed = false;
  const source: AsyncIterable<Promise<number>> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          controller.abort(reason);
          return { done: false, value: Promise.reject(new Error("discarded item")) };
        },
        async return() {
          closed = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const iterator = runtime.iterate(source, { signal: controller.signal });
  await rejects(iterator.next(), (error) => error === reason);
  await runtime.close();
  // Allow Node to report any unhandled rejection from the discarded item.
  await new Promise<void>((resolve) => setImmediate(resolve));
  strictEqual(closed, true);
  strictEqual(last().status, "cancelled");
  deepStrictEqual(last().ownProgress, { kind: "none" });
});

test("iterate propagates an abort during the final pull even when it reports done", async () => {
  const { runtime, last } = recorder();
  const controller = new AbortController();
  const reason = new Error("stop before completion");
  async function* source() {
    yield 1;
    controller.abort(reason);
  }
  const iterator = runtime.iterate(source(), { signal: controller.signal });
  deepStrictEqual(await iterator.next(), { done: false, value: 1 });
  await rejects(iterator.next(), (error) => error === reason);
  await runtime.close();
  strictEqual(last().status, "cancelled");
  deepStrictEqual(last().ownProgress, { kind: "counter", current: 1 });
});

test("iterator cleanup after runtime close does not replace the original failure", async () => {
  const { runtime } = recorder();
  const iterator = runtime.iterate([1, 2]);
  await iterator.next();
  await runtime.close();
  const original = new Error("caller failed");
  await rejects(iterator.throw!(original), (error) => error === original);
});

test("meter passes binary content through and counts UTF-8 bytes", async () => {
  const { runtime, last } = recorder();
  const received: Buffer[] = [];
  const bytes = [Buffer.from("hello"), Buffer.from("한글")];
  await pipeline(
    Readable.from(bytes),
    runtime.meter(runtime.createTask("copy", { total: 11 })),
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        received.push(chunk);
        callback();
      },
    }),
  );
  await runtime.close();
  deepStrictEqual(Buffer.concat(received), Buffer.concat(bytes));
  strictEqual(last().status, "succeeded");
  deepStrictEqual(last().ownProgress, {
    kind: "determinate",
    current: 11,
    total: 11,
    ratio: 1,
    overrun: false,
  });
});

test("object meters forward undefined chunks in order and count them", async () => {
  const { runtime, last } = recorder();
  const values = [1, undefined, 2];
  const received: unknown[] = [];
  await pipeline(
    Readable.from(values),
    runtime.meter(runtime.createTask("objects"), { objectMode: true, highWaterMark: 1 }),
    new Writable({
      objectMode: true,
      write(chunk: unknown, _encoding, callback) {
        received.push(chunk);
        callback();
      },
    }),
  );
  await runtime.close();
  deepStrictEqual(received, values);
  strictEqual(last().status, "succeeded");
  deepStrictEqual(last().ownProgress, { kind: "counter", current: 3 });
});

test("object meters preserve object identity and support custom sizes", async () => {
  for (const custom of [false, true]) {
    const { runtime, last } = recorder();
    const values = [{ size: 3 }, { size: 7 }];
    const received: unknown[] = [];
    await pipeline(
      Readable.from(values),
      runtime.meter(runtime.createTask("objects"), {
        objectMode: true,
        ...(custom ? { size: (chunk: unknown) => (chunk as { size: number }).size } : {}),
      }),
      new Writable({
        objectMode: true,
        write(chunk: unknown, _encoding, callback) {
          received.push(chunk);
          callback();
        },
      }),
    );
    await runtime.close();
    strictEqual(received[0], values[0]);
    deepStrictEqual(last().ownProgress, { kind: "counter", current: custom ? 10 : 2 });
  }
});

test("pipeline source failure preserves the error and fails the meter task", async () => {
  const { runtime, last } = recorder();
  const original = new Error("read failed");
  async function* source() {
    yield Buffer.from("a");
    throw original;
  }
  await rejects(
    pipeline(
      Readable.from(source()),
      runtime.meter(runtime.createTask("copy")),
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      }),
    ),
    (error) => error === original,
  );
  await runtime.close();
  strictEqual(last().status, "failed");
});

test("meter callback failures reach the pipeline and fail the task", async () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  for (const original of [new Error("size failed"), proxy]) {
    const { runtime, last } = recorder();
    await rejects(
      pipeline(
        Readable.from([Buffer.from("a")]),
        runtime.meter(runtime.createTask("copy"), {
          size() {
            throw original;
          },
        }),
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
      ),
      (error: unknown) =>
        error instanceof Error && (error === original || error.cause === original),
    );
    await runtime.close();
    strictEqual(last().status, "failed");
  }
});

test("invalid sizes fail without changing the counter", async () => {
  for (const size of [-1, Infinity, NaN]) {
    const { runtime, last } = recorder();
    await rejects(
      pipeline(
        Readable.from([Buffer.from("a")]),
        runtime.meter(runtime.createTask("invalid", { total: 1 }), { size: () => size }),
        new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
      ),
      RangeError,
    );
    await runtime.close();
    strictEqual(last().status, "failed");
    deepStrictEqual(last().ownProgress, {
      kind: "determinate",
      current: 0,
      total: 1,
      ratio: 0,
      overrun: false,
    });
  }
});

test("JavaScript size callbacks cannot return null or undefined", () => {
  const entry = new URL("../src/compat.js", import.meta.url).href;
  execFileSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `
      import { rejects } from "node:assert/strict";
      import { Readable, Writable } from "node:stream";
      import { pipeline } from "node:stream/promises";
      import { createLaqu } from ${JSON.stringify(entry)};

      for (const size of [null, undefined]) {
        const runtime = createLaqu({ format: "ndjson", env: {}, stderr: { write: () => true } });
        const meter = runtime.meter(runtime.createTask("invalid"), { size: () => size });
        const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
        try {
          await rejects(pipeline(Readable.from([Buffer.from("a")]), meter, sink), RangeError);
        } finally {
          await runtime.close();
        }
      }
    `,
  ]);
});

test("meter respects slow consumers without reading the entire source ahead", async () => {
  const { runtime, last } = recorder();
  let produced = 0;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  async function* source() {
    while (produced < 100) {
      produced += 1;
      yield produced;
    }
  }
  const copying = pipeline(
    Readable.from(source(), { highWaterMark: 1 }),
    runtime.meter(runtime.createTask("slow"), { objectMode: true, highWaterMark: 1 }),
    new Writable({
      objectMode: true,
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        started();
        void gate.then(() => callback());
      },
    }),
  );
  await ready;
  strictEqual(produced < 100, true);
  release();
  await copying;
  await runtime.close();
  deepStrictEqual(last().ownProgress, { kind: "counter", current: 100 });
});

test("aborting or destroying a meter cancels its task", async () => {
  for (const abort of [false, true]) {
    const { runtime, last } = recorder();
    const controller = new AbortController();
    const meter = runtime.meter(runtime.createTask("cancel"), { signal: controller.signal });
    const closed = new Promise<void>((resolve) => meter.once("close", resolve));
    meter.on("error", () => {});
    if (abort) controller.abort();
    else meter.destroy();
    await closed;
    await runtime.close();
    strictEqual(last().status, "cancelled");
  }
});
