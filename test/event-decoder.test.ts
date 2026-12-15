import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { Readable } from "node:stream";
import test from "node:test";

import {
  logEvent,
  readEventRecords,
  type EventReaderOptions,
  type EventRecord,
} from "../src/legacy-events.js";

async function collect(input: AsyncIterable<Uint8Array | string>, options?: EventReaderOptions) {
  const records: EventRecord[] = [];
  for await (const record of readEventRecords(input, options)) records.push(record);
  return records;
}

test("the public decoder streams fragmented bytes without retaining reusable chunks", async () => {
  const event = logEvent("한글 😀", 1);
  const json = JSON.stringify(event);
  const bytes = Buffer.from(`\n${json}\r\n\n${json}`);
  async function* source() {
    const buffer = new Uint8Array(3);
    for (const byte of bytes) {
      buffer[1] = byte;
      yield buffer.subarray(1, 2);
    }
  }
  deepStrictEqual(await collect(source()), [
    { event, line: 2, bytes: Buffer.byteLength(json) + 1 },
    { event, line: 4, bytes: Buffer.byteLength(json) },
  ]);
  const middle = json.indexOf("😀") + 1;
  deepStrictEqual(await collect(Readable.from([json.slice(0, middle), "", json.slice(middle)])), [
    { event, line: 1, bytes: Buffer.byteLength(json) },
  ]);
});

test("schema-compatible text can exceed the viewer's caps and readers can set their own limits", async () => {
  const title = "x".repeat(70_000);
  const line = JSON.stringify({
    schema: "laqu.event",
    version: 1,
    type: "task",
    createdAt: 1,
    task: {
      id: "task",
      title,
      depth: 300,
      status: "failed",
      progress: { kind: "ratio", ratio: 0.5, overrun: false },
      extension: "ignored",
    },
  });
  const [record] = await collect(Readable.from([line]));
  if (record?.event.type !== "task") throw new Error("expected a task event");
  strictEqual(record.event.task.title, title);
  strictEqual(record.event.task.depth, 300);
  strictEqual("extension" in record.event.task, false);
  deepStrictEqual(record.event.task.ownProgress, { kind: "ratio", ratio: 0.5, overrun: false });
  await rejects(
    collect(Readable.from([line]), { maxFieldChars: 65_536 }),
    /line 1: invalid title/u,
  );
  await rejects(
    collect(Readable.from([line]), { maxTaskDepth: 0 }),
    /line 1: task depth exceeds 0/u,
  );

  const large = JSON.stringify(logEvent("x".repeat(1_048_576), 1));
  await rejects(collect(Readable.from([large])), /line 1: record exceeds 1048576 bytes/u);
  const decoded = await collect(Readable.from([large]), { maxLineBytes: Buffer.byteLength(large) });
  strictEqual(decoded[0]?.event.type === "log" && decoded[0].event.message.length, 1_048_576);
});

test("the decoder validates optional workflow metrics on terminal events", async () => {
  const task = {
    id: "task",
    title: "Build",
    depth: 0,
    status: "skipped",
    progress: { kind: "none" },
  };
  const metrics = { attempts: 0, executionMs: 0, retryWaitMs: 0 };
  const line = (fields: object) =>
    JSON.stringify({
      schema: "laqu.event",
      version: 1,
      type: "task",
      createdAt: 1,
      task: { ...task, ...fields },
    });
  const [legacy, recorded] = await collect(
    Readable.from([
      line({}) + "\n",
      line({ workflowStepMetrics: { ...metrics, extension: true } }),
    ]),
  );
  if (legacy?.event.type !== "task" || recorded?.event.type !== "task")
    throw new Error("expected task events");
  strictEqual("workflowStepMetrics" in legacy.event.task, false);
  deepStrictEqual(recorded.event.task.workflowStepMetrics, metrics);

  const bad = [
    [{ status: "running", workflowStepMetrics: metrics }, /require a terminal task status/u],
    [{ workflowStepMetrics: { ...metrics, attempts: 0.5 } }, /workflowStepMetrics.attempts/u],
    [
      { workflowStepMetrics: { ...metrics, attempts: Number.MAX_SAFE_INTEGER + 1 } },
      /workflowStepMetrics.attempts/u,
    ],
    [{ workflowStepMetrics: { ...metrics, executionMs: -1 } }, /workflowStepMetrics.executionMs/u],
    [{ workflowStepMetrics: { ...metrics, retryWaitMs: "0" } }, /workflowStepMetrics.retryWaitMs/u],
  ] as const;
  for (const [fields, error] of bad) {
    await rejects(collect(Readable.from([line(fields)])), error);
  }
});

test("decoder failures preserve line numbers without copying an invalid payload into diagnostics", async () => {
  await rejects(collect(Readable.from(["\nprivate-invalid-json"])), /line 2: invalid JSON/u);
  await rejects(collect(Readable.from([Buffer.from([10, 255])])), /line 2:/u);
  await rejects(collect(Readable.from(["bounded"]), { maxLineBytes: 0 }), /maxLineBytes/u);
  await rejects(collect(Readable.from(["bounded"]), { maxFieldChars: -1 }), /maxFieldChars/u);
  await rejects(collect(Readable.from(["bounded"]), { maxTaskDepth: 1.5 }), /maxTaskDepth/u);
});

test("returning early from the decoder releases its source without reading ahead", async () => {
  let closed = false;
  let requested = 0;
  async function* source() {
    try {
      for (let index = 0; index < 2; index++) {
        requested++;
        yield `${JSON.stringify(logEvent("record", index))}\n`;
      }
    } finally {
      closed = true;
    }
  }
  for await (const record of readEventRecords(source())) {
    strictEqual(record.line, 1);
    break;
  }
  strictEqual(requested, 1);
  strictEqual(closed, true);
});
