import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import { fork, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createLaqu, type LaquEvent, type LaquTaskEvent } from "../src/compat.js";
import { AnsiLiveRenderer, PlainLogRenderer } from "../src/renderer.js";
import { compileTheme } from "../src/theme.js";
import { runViewCommand } from "../src/view-cli.js";
import { createTestRecording } from "../src/testing-entry.js";
import { parseEvent } from "../src/event-decoder.js";
import { readViewEventRecords as readEventRecords, viewerEventLimits } from "../src/view-parse.js";
import { ViewState } from "../src/view-state.js";

const base = { schema: "laqu.event", version: 1, createdAt: 1000 } as const;
function task(
  id: string,
  status: LaquTaskEvent["task"]["status"] = "running",
  extra: Partial<LaquTaskEvent["task"]> = {},
): LaquTaskEvent {
  return {
    ...base,
    type: "task",
    task: {
      id,
      title: id,
      status,
      depth: 0,
      progress: { kind: "none" },
      ownProgress: { kind: "none" },
      ...extra,
    },
  };
}
function summary(total = 1, failed = 0): LaquEvent {
  return {
    ...base,
    type: "summary",
    tasks: { total, running: 0, succeeded: total - failed, failed, skipped: 0, cancelled: 0 },
  };
}
function encoded(...events: LaquEvent[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

class Terminal extends EventEmitter {
  isTTY = false;
  columns = 120;
  rows = 12;
  chunks: string[] = [];
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  text() {
    return this.chunks.join("");
  }
}
function io(text: string) {
  return {
    stdin: Readable.from([Buffer.from(text)]),
    stdout: new Terminal(),
    stderr: new Terminal(),
    env: {},
  };
}

test("decimal second boundaries include the exact millisecond without rounding neighbors", async () => {
  const recording = createTestRecording();
  recording.clock.advance(1001);
  recording.runtime.log("first-boundary");
  recording.clock.advance(0.25);
  recording.runtime.log("inner-event");
  recording.clock.advance(1005.75);
  recording.runtime.log("last-boundary");
  await recording.close();
  for (const [at, until, expected] of [
    ["1.001s", "1.001s", "first-boundary"],
    ["1.00125s", "1.00125s", "inner-event"],
    ["2.007s", "2.007s", "last-boundary"],
  ] as const) {
    const streams = io(recording.stderr.text());
    strictEqual(
      await runViewCommand(["view", "--plain", "--at", at, "--until", until], streams),
      0,
    );
    deepStrictEqual(streams.stderr.text().match(/first-boundary|inner-event|last-boundary/gu), [
      expected,
    ]);
  }
});

test("viewer can raise its UTF-8 line limit while preserving display validation and output", async () => {
  const completed = task("compile", "succeeded");
  const original = io(encoded(completed, summary()));
  strictEqual(await runViewCommand(["view", "--plain"], original), 0);

  const longLine = JSON.stringify({ ...completed, extra: "한".repeat(350_000) });
  const bytes = Buffer.byteLength(longLine);
  const recording = `${longLine}\n${encoded(summary())}`;
  const defaults = io(recording);
  strictEqual(await runViewCommand(["view", "--plain"], defaults), 2);
  strictEqual(defaults.stdout.text(), "");
  ok(defaults.stderr.text().includes("1048576 bytes"));

  const tooLow = io(recording);
  strictEqual(
    await runViewCommand(["view", "--plain", "--max-line-bytes", `${bytes - 1}`], tooLow),
    2,
  );
  strictEqual(tooLow.stdout.text(), "");
  ok(tooLow.stderr.text().includes("increase --max-line-bytes"));

  const raised = io(recording);
  strictEqual(await runViewCommand(["view", "--plain", "--max-line-bytes", `${bytes}`], raised), 0);
  strictEqual(raised.stdout.text(), "");
  strictEqual(raised.stderr.text(), original.stderr.text());

  const invalid = io(encoded(task("compile", "succeeded", { title: "a".repeat(65_537) })));
  strictEqual(
    await runViewCommand(["view", "--plain", "--max-line-bytes", `${bytes}`], invalid),
    2,
  );
  ok(invalid.stderr.text().includes("line 1: invalid title"));
});

test("seek limits source lines separately from reconstructed task bytes", async () => {
  const t = createTestRecording();
  const job = t.runtime.createTask("a".repeat(1000));
  job.setMessage("b".repeat(1000));
  job.setMessage("");
  job.succeed();
  await t.close();
  const input = t.stderr.text();
  const limit = Math.max(...input.split("\n").map((line) => Buffer.byteLength(line)));
  ok(limit < 2000);
  const args = ["view", "--plain", "--require-summary", "--max-line-bytes"];
  const seek = ["--from-sequence", "1"];
  const original = io(input);
  const replay = io(input);
  strictEqual(await runViewCommand([...args, String(limit)], original), 0);
  strictEqual(await runViewCommand([...args, String(limit), ...seek], replay), 0);
  strictEqual(replay.stderr.text(), original.stderr.text());
  const oversized = io(input);
  strictEqual(await runViewCommand([...args, String(limit - 1), ...seek], oversized), 2);
  ok(oversized.stderr.text().includes("increase --max-line-bytes"));
  const retained = io(input);
  strictEqual(
    await runViewCommand(
      [...args, String(limit), ...seek, "--max-retained-bytes", "2000"],
      retained,
    ),
    2,
  );
  ok(retained.stderr.text().includes("retained bytes exceed"));
});

test("native updates charge the restored task without changing reader line bytes", async () => {
  const t = createTestRecording();
  const job = t.runtime.createTask("a".repeat(1000));
  job.setMessage("b".repeat(1000));
  job.succeed();
  await t.close();
  const lines = t.stderr.text().trim().split("\n").slice(0, 3);
  const input = lines.join("\n");
  const compat = await import("../src/compat.js");
  const records = [];
  for await (const record of compat.readEventRecords(Readable.from([input]))) records.push(record);
  const update = records.at(-1)!;
  strictEqual(update.bytes, Buffer.byteLength(lines[2]!));
  const restored = Buffer.byteLength(JSON.stringify(update.event));
  ok(lines.every((line) => Buffer.byteLength(line) < restored - 1));
  await rejects(
    compat.inspectRecording(Readable.from([input]), { maxRetainedBytes: restored - 1 }),
    /retention limit/,
  );
  for (const limit of [restored - 1, restored]) {
    const streams = io(input);
    strictEqual(
      await runViewCommand(["view", "--plain", "--max-retained-bytes", String(limit)], streams),
      limit === restored ? 0 : 2,
    );
    if (limit < restored) ok(streams.stderr.text().includes("retained bytes exceed"));
  }
});

test("viewer byte retention evicts old terminal tasks and rejects an oversized active set", async () => {
  const first = task("작업1", "succeeded");
  const second = task("작업2", "succeeded");
  const recorded = encoded(first, second, summary(2));
  const baseline = io(recorded);
  strictEqual(await runViewCommand(["view", "--plain"], baseline), 0);
  ok(!baseline.stderr.text().includes("Older completed rows"));

  const restricted = io(recorded);
  const terminalBytes = Buffer.byteLength(encoded(first));
  strictEqual(
    await runViewCommand(
      ["view", "--plain", "--max-retained-bytes", `${terminalBytes}`],
      restricted,
    ),
    0,
  );
  strictEqual(restricted.stdout.text(), "");
  ok(restricted.stderr.text().includes("Older completed rows were omitted"));
  ok(restricted.stderr.text().includes("Recorded summary: 2 total"));

  const activeLine = encoded(task("작업1"));
  const activeBytes = Buffer.byteLength(activeLine);
  const tooLow = io(activeLine);
  strictEqual(
    await runViewCommand(["view", "--plain", "--max-retained-bytes", `${activeBytes - 1}`], tooLow),
    2,
  );
  strictEqual(tooLow.stdout.text(), "");
  ok(
    tooLow.stderr
      .text()
      .includes(`retained bytes exceed ${activeBytes - 1}, increase --max-retained-bytes`),
  );

  const fits = io(activeLine);
  strictEqual(
    await runViewCommand(["view", "--plain", "--max-retained-bytes", `${activeBytes}`], fits),
    0,
  );
  strictEqual(fits.stdout.text(), "");
  ok(fits.stderr.text().includes("No final summary; retained task counts: 1 total"));
});

test("viewer byte options reject invalid values before emitting a frame", async () => {
  for (const flag of ["--max-line-bytes", "--max-retained-bytes"]) {
    for (const value of [[], ["0"], ["-1"], ["1.5"], ["9007199254740992"]]) {
      const target = io(encoded(summary(0)));
      strictEqual(await runViewCommand(["view", flag, ...value], target), 2);
      strictEqual(target.stdout.text(), "");
      strictEqual(
        target.stderr.text(),
        `laqu: ${flag} requires an integer between 1 and 9007199254740991\n`,
      );
    }
  }
});

test("plain replay matches full snapshots across updates, late links, eviction and reinsertion", () => {
  const full = new ViewState({ maxTasks: 4 });
  const replay = new ViewState({ maxTasks: 4 });
  const theme = compileTheme({ useColor: false });
  const fullRenderer = new PlainLogRenderer(theme);
  const replayRenderer = new PlainLogRenderer(theme);
  const branchProgress = {
    progress: { kind: "ratio", ratio: 0.5, overrun: false },
    ownProgress: { kind: "determinate", current: 1, total: 2, ratio: 0.5, overrun: false },
  } as const;
  const batches: { fast: boolean; events: LaquEvent[] }[] = [
    {
      fast: false,
      events: [
        task("orphan", "running", { parentId: "late", depth: 1 }),
        task("old", "succeeded"),
        task("branch", "running", branchProgress),
      ],
    },
    {
      fast: true,
      events: [
        { ...base, type: "log", message: "before children" },
        task("branch", "running", branchProgress),
      ],
    },
    {
      fast: false,
      events: [task("child", "running", { parentId: "branch", depth: 1 }), task("late")],
    },
    {
      fast: true,
      events: [
        task("branch", "succeeded", branchProgress),
        task("orphan", "succeeded", { parentId: "late", depth: 1 }),
      ],
    },
    { fast: false, events: [task("old", "succeeded", { title: "returned after eviction" })] },
    { fast: true, events: [{ ...base, type: "log", message: "finished" }, summary(5)] },
  ];
  for (const { fast, events } of batches) {
    for (const event of events) {
      full.apply(event);
      replay.apply(event);
    }
    const records = replay.takePlainRecords();
    strictEqual(records !== undefined, fast);
    const actual =
      records === undefined
        ? replayRenderer.render(replay.snapshot())
        : replayRenderer.renderRecords(records);
    deepStrictEqual(actual, fullRenderer.render(full.snapshot()));
  }
  const final = replay.snapshot();
  deepStrictEqual(final, full.snapshot());
  ok(replay.summaryText(final).some((line) => line.startsWith("Older completed rows")));
});

test("live replay deltas preserve screen and scrollback through resize, relinking and finalization", () => {
  const full = new ViewState({ maxTasks: 5 });
  const replay = new ViewState({ maxTasks: 5, live: true });
  const theme = compileTheme({ useColor: false });
  let columns = 90;
  let rows = 10;
  const fullRenderer = new AnsiLiveRenderer(
    theme,
    () => columns,
    () => rows,
  );
  const renderer = new AnsiLiveRenderer(
    theme,
    () => columns,
    () => rows,
  );
  const orphan = { parentId: "late", depth: 1 };
  const child = { parentId: "root", depth: 1 };
  function apply(...events: LaquEvent[]): void {
    for (const event of events) {
      full.apply(event);
      replay.apply(event);
    }
  }
  function compare(mode: "full" | "changed" | "structure", changed?: string[]) {
    const snapshot = replay.snapshot("live");
    strictEqual(snapshot.liveTasks, mode);
    if (changed !== undefined)
      deepStrictEqual(
        snapshot.tasks.map((task) => task.id),
        changed,
      );
    const fullSnapshot = full.snapshot();
    deepStrictEqual(snapshot.summary, fullSnapshot.summary);
    const frame = renderer.render(snapshot);
    deepStrictEqual(frame, fullRenderer.render(fullSnapshot));
    return { snapshot, frame };
  }

  apply(
    task("orphan", "pending", orphan),
    task("old", "succeeded"),
    task("root"),
    task("child", "running", child),
  );
  const initial = compare("full").snapshot;
  strictEqual(initial.summary.total, 4);
  strictEqual(initial.summary.running, 2);
  apply(
    task("root", "failed", { detail: "unpublished" }),
    task("orphan", "running", orphan),
    task("root", "failed", { detail: "first diagnostic" }),
    { ...base, type: "log", message: "recorded log" },
  );
  const failed = compare("changed", ["root", "orphan"]);
  strictEqual(failed.snapshot.summary.failed, 1);
  strictEqual(failed.snapshot.summary.running, 2);
  strictEqual(initial.summary.failed, 0);
  ok(JSON.stringify(failed.frame).includes("first diagnostic"));
  ok(!JSON.stringify(failed.frame).includes("unpublished"));

  columns = 28;
  rows = 4;
  compare("changed", []);
  apply(task("late"));
  compare("full");
  apply(task("child", "succeeded", child));
  compare("changed", ["child"]);
  apply(task("extra"));
  const evicted = compare("structure", ["extra"]).snapshot;
  deepStrictEqual(evicted.removedTaskIds, ["old"]);
  strictEqual(evicted.summary.total, 5);
  strictEqual(evicted.summary.succeeded, 1);
  apply(task("old", "succeeded", { title: "old task returns" }));
  compare("full");
  apply({ ...base, type: "log", message: "done" }, summary(8, 3));
  compare("changed", []);
  const final = replay.snapshot();
  const expected = full.snapshot();
  deepStrictEqual(renderer.render(final), fullRenderer.render(expected));
  deepStrictEqual(replay.summaryText(final), full.summaryText(expected));
  strictEqual(final.summary.total, 8);
  strictEqual(final.summary.failed, 3);
});

test("flat replay adds and removes rows incrementally while preserving ordering and failure scrollback", () => {
  const full = new ViewState({ maxTasks: 4 });
  const replay = new ViewState({ maxTasks: 4, live: true });
  const theme = compileTheme({ useColor: false });
  let columns = 85;
  const fullRenderer = new AnsiLiveRenderer(theme, () => columns, 9);
  const renderer = new AnsiLiveRenderer(theme, () => columns, 9);
  function apply(...events: LaquEvent[]): void {
    for (const event of events) {
      full.apply(event);
      replay.apply(event);
    }
  }
  function compare(mode: "full" | "changed" | "structure", ids?: string[], removed?: string[]) {
    const snapshot = replay.snapshot("live");
    strictEqual(snapshot.liveTasks, mode);
    if (ids !== undefined)
      deepStrictEqual(
        snapshot.tasks.map(({ id }) => id),
        ids,
      );
    deepStrictEqual(snapshot.removedTaskIds, removed);
    const expected = full.snapshot();
    deepStrictEqual(snapshot.summary, expected.summary);
    const frame = renderer.render(snapshot);
    deepStrictEqual(frame, fullRenderer.render(expected));
    return frame;
  }

  const old = task("old", "failed", { detail: "recoverable diagnostics" });
  apply(old, task("running"), task("waiting", "pending"));
  compare("full");
  apply(task("first", "failed"));
  compare("structure", ["first"], []);
  columns = 37;
  apply(task("waiting", "running"), task("last", "pending"));
  compare("structure", ["waiting", "last"], ["old"]);
  apply(old);
  const returned = compare("structure", ["old"], ["first"]);
  ok(returned.kind === "live" && returned.scrollbackLines.join(" ").includes("diagnostics"));

  apply(task("tail", "pending"), old);
  compare("full");
  apply(task("transient", "failed"));
  const transient = compare("structure", [], []);
  ok(transient.kind === "live" && transient.scrollbackLines.length === 0);
  apply(summary(9, 4));
  compare("changed", []);
  deepStrictEqual(renderer.render(replay.snapshot()), fullRenderer.render(full.snapshot()));
});

test("flat replay falls back to a full snapshot when a batch exceeds its structural change journal", () => {
  const replay = new ViewState({ maxTasks: 100, live: true });
  const theme = compileTheme({ useColor: false });
  const renderer = new AnsiLiveRenderer(theme, 80, 8);
  const fullRenderer = new AnsiLiveRenderer(theme, 80, 8);
  renderer.render(replay.snapshot("live"));
  for (let index = 0; index < 100; index++) replay.apply(task(`root-${index}`, "succeeded"));
  const full = replay.snapshot("live");
  strictEqual(full.liveTasks, "full");
  strictEqual(full.tasks.length, 100);
  deepStrictEqual(renderer.render(full), fullRenderer.render(full));
  replay.apply(task("new-root", "succeeded"));
  const delta = replay.snapshot("live");
  strictEqual(delta.liveTasks, "structure");
  deepStrictEqual(delta.removedTaskIds, ["root-0"]);
  deepStrictEqual(renderer.render(delta), fullRenderer.render(replay.snapshot()));
});

test("NDJSON reader handles split UTF-8, CRLF, blanks and missing final newline", async () => {
  const event: LaquEvent = { ...base, type: "log", message: "한글 😀" };
  const bytes = Buffer.from(`\r\n${JSON.stringify(event)}\r\n\n${JSON.stringify(event)}`);
  const source = Readable.from([...bytes].map((byte) => Buffer.from([byte])));
  const records = [];
  for await (const record of readEventRecords(source)) records.push(record);
  deepStrictEqual(
    records.map((record) => record.event),
    [event, event],
  );
  deepStrictEqual(
    records.map((record) => record.line),
    [2, 4],
  );
});

test("parser accepts additive fields and legacy schema-v1 task records without ownProgress", () => {
  const legacy = JSON.parse(JSON.stringify(task("legacy"))) as Record<string, unknown>;
  const body = legacy["task"] as Record<string, unknown>;
  delete body["ownProgress"];
  legacy["future"] = { ignored: true };
  const event = parseEvent(JSON.stringify(legacy), viewerEventLimits);
  ok(event.type === "task");
  deepStrictEqual(event.task.ownProgress, { kind: "none" });
  strictEqual("future" in event, false);
});

test("parser rejects invalid versions, nonfinite numbers, malformed counts and excessive depth", () => {
  for (const raw of [
    { ...task("a"), version: 2 },
    { ...task("a"), createdAt: -1 },
    task("a", "running", { depth: 257 }),
    task("a", "running", { timing: { elapsedMs: Infinity } }),
    { ...summary(), tasks: { total: 0, succeeded: 2 } },
  ])
    throws(() => parseEvent(JSON.stringify(raw), viewerEventLimits));
});

test("line limits and errors identify the line without echoing untrusted input", async () => {
  await rejects(async () => {
    for await (const _record of readEventRecords(
      Readable.from([encoded(task("safe")) + "\nsecret-payload"]),
    )) {
      /* consume */
    }
  }, /line 2: invalid JSON/u);
  await rejects(async () => {
    for await (const _record of readEventRecords(Readable.from(["x".repeat(100)]), 20)) {
      /* consume */
    }
  }, /line 1: record exceeds 20/u);
  await rejects(async () => {
    for await (const _record of readEventRecords(Readable.from([Buffer.from([255])]))) {
      /* consume */
    }
  }, /line 1:/u);
});

test("viewer state restores hierarchy and uses recorded aggregates/timing without recalculation", () => {
  const state = new ViewState();
  state.apply(
    task("parent", "running", { progress: { kind: "ratio", ratio: 0.75, overrun: false } }),
  );
  state.apply(
    task("child", "running", {
      parentId: "parent",
      depth: 1,
      ownProgress: { kind: "determinate", current: 1, total: 10, ratio: 0.1, overrun: false },
      progress: { kind: "ratio", ratio: 0.1, overrun: false },
      timing: { elapsedMs: 1000, ratePerSecond: 5, etaMs: 1800 },
    }),
  );
  const snapshot = state.snapshot();
  strictEqual(snapshot.tasks.length, 1);
  strictEqual(snapshot.tasks[0]?.children[0]?.id, "child");
  deepStrictEqual(snapshot.tasks[0]?.aggregate, { kind: "ratio", ratio: 0.75, overrun: false });
  deepStrictEqual(snapshot.tasks[0]?.children[0]?.timing, {
    elapsedMs: 1000,
    ratePerSecond: 5,
    etaMs: 1800,
  });
  strictEqual(snapshot.tasks[0]?.aggregateFromChildren, true);
});

test("viewer state bounds terminal rows and takes final counts from the source summary", () => {
  const state = new ViewState({ maxTasks: 1 });
  for (let index = 0; index < 3; index++) state.apply(task(`task-${index}`, "succeeded"));
  state.apply(summary(3));
  const snapshot = state.snapshot();
  strictEqual(snapshot.tasks.length, 1);
  strictEqual(snapshot.summary.total, 3);
  ok(state.summaryText(snapshot).join("\n").includes("Older completed rows"));
  throws(() => state.apply(task("next")), /one run per input/u);
});

test("viewer rejects cyclic trees, changed parents, wrong depth and active retention overflow", () => {
  const state = new ViewState({ maxTasks: 2 });
  throws(() => state.apply(task("self", "running", { parentId: "self" })), /cyclic/u);
  state.apply(task("parent"));
  throws(() => state.apply(task("child", "running", { parentId: "parent", depth: 0 })), /depth/u);
  state.apply(task("child", "running", { parentId: "parent", depth: 1 }));
  throws(() => state.apply(task("child", "running", { depth: 1 })), /parent changed/u);
  throws(() => state.apply(task("third")), /retention limit/u);
});

test("viewer validates reinserted parents against children retained across eviction", () => {
  const state = new ViewState({ maxTasks: 2 });
  const child = { parentId: "parent", depth: 1 };
  state.apply(task("parent", "succeeded"));
  state.apply(task("child", "running", child));
  state.apply(task("other", "succeeded"));
  state.apply(task("child", "running", { ...child, message: "still running" }));
  deepStrictEqual(
    state.snapshot().tasks.map(({ id }) => id),
    ["child", "other"],
  );

  throws(
    () => state.apply(task("parent", "running", { depth: 1 })),
    /task depth does not match children/u,
  );
  state.apply(task("parent"));
  const [parent, ...otherRoots] = state.snapshot().tasks;
  deepStrictEqual(otherRoots, []);
  ok(parent);
  strictEqual(parent.id, "parent");
  strictEqual(parent.aggregateFromChildren, true);
  deepStrictEqual(
    parent.children.map(({ id, message }) => [id, message]),
    [["child", "still running"]],
  );
});

test("real producer records can be viewed with clean stdout, failure details and final summary", async () => {
  const chunks: string[] = [];
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    stderr: {
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    },
    retention: { maxTerminalTasks: 0 },
  });
  runtime.createTask("build").succeed();
  runtime.createTask("failed download").fail(new Error("connection refused"));
  await runtime.close();
  const target = io(chunks.join(""));
  strictEqual(await runViewCommand(["view", "--plain"], target), 0);
  strictEqual(target.stdout.text(), "");
  ok(target.stderr.text().includes("connection refused"));
  ok(target.stderr.text().includes("Recorded summary: 2 total"));
  ok(target.stderr.text().includes("1 failed"));
});

test("viewer shows recorded byte counts and rates and neutralizes terminal/CI commands", async () => {
  const target = io(
    encoded(
      task("download", "succeeded", {
        unit: "bytes",
        byteBase: 1024,
        ownProgress: {
          kind: "determinate",
          current: 1_048_576,
          total: 2_097_152,
          ratio: 0.5,
          overrun: false,
        },
        progress: { kind: "ratio", ratio: 0.5, overrun: false },
        timing: { elapsedMs: 1000, ratePerSecond: 1_048_576 },
      }),
      { ...base, type: "log", message: "\u001b[2J::error::forged ##[error]legacy" },
      summary(),
    ),
  );
  strictEqual(await runViewCommand(["view", "--plain"], target), 0);
  const text = target.stderr.text();
  ok(text.includes("1 MiB / 2 MiB"));
  ok(text.includes("RATE 1 MiB/s"));
  strictEqual(text.includes("\u001b[2J"), false);
  strictEqual(text.includes("::error::"), false);
  strictEqual(text.includes("##[error]"), false);
});

test("viewer reports incomplete input, invalid arguments and line-numbered parse errors", async () => {
  const incomplete = io(encoded(task("unfinished")));
  strictEqual(await runViewCommand(["view"], incomplete), 0);
  strictEqual(incomplete.stdout.text(), "");
  ok(incomplete.stderr.text().includes("No final summary"));
  for (const args of [
    ["bad"],
    ["view", "--unknown"],
    ["view", "a", "b"],
    ["view", "--max-tasks", "0"],
  ])
    strictEqual(await runViewCommand(args, io("")), 2);
  const bad = io("{}\nsecret-invalid-input");
  strictEqual(await runViewCommand(["view"], bad), 2);
  ok(bad.stderr.text().includes("line 1: unsupported event schema"));
  strictEqual(bad.stderr.text().includes("secret-invalid-input"), false);
});

test("empty and log-only recordings are valid without a final summary by default", async () => {
  for (const input of ["", encoded({ ...base, type: "log", message: "log-only run" })]) {
    const target = io(input);
    strictEqual(await runViewCommand(["view", "--plain"], target), 0);
    strictEqual(target.stdout.text(), "");
    ok(target.stderr.text().includes("No final summary; retained task counts: 0 total"));
  }
});

test("requiring the summary preserves output for complete recordings, including recorded failures", async () => {
  for (const input of [
    encoded(task("failed step", "failed"), summary(1, 1)),
    encoded(summary(0)),
  ]) {
    const standard = io(input);
    const strict = io(input);
    strictEqual(await runViewCommand(["view", "--plain"], standard), 0);
    strictEqual(await runViewCommand(["view", "--plain", "--require-summary"], strict), 0);
    strictEqual(strict.stdout.text(), "");
    strictEqual(strict.stderr.text(), standard.stderr.text());
  }
});

test("requiring the summary rejects valid but incomplete recordings after displaying them", async () => {
  for (const input of [
    "",
    encoded({ ...base, type: "log", message: "log-only run" }),
    encoded(task("unfinished")),
  ]) {
    const target = io(input);
    strictEqual(await runViewCommand(["view", "--plain", "--require-summary"], target), 2);
    strictEqual(target.stdout.text(), "");
    ok(target.stderr.text().includes("No final summary; retained task counts"));
    ok(target.stderr.text().endsWith("laqu: recording is missing a final summary\n"));
  }
});

test("requiring the summary preserves invalid-input errors and restores a live terminal", async () => {
  const trailing = io(encoded(summary(0), task("after summary")));
  strictEqual(await runViewCommand(["view", "--require-summary"], trailing), 2);
  ok(trailing.stderr.text().includes("line 2: events after the final summary"));

  const invalid = io(encoded(task("unfinished")) + "\nnot-json");
  strictEqual(await runViewCommand(["view", "--require-summary"], invalid), 2);
  ok(invalid.stderr.text().includes("line 2: invalid JSON"));
  strictEqual(invalid.stderr.text().includes("recording is missing a final summary"), false);

  const live = io(encoded(task("unfinished")));
  live.stderr.isTTY = true;
  strictEqual(await runViewCommand(["view", "--require-summary"], live), 2);
  strictEqual(live.stdout.text(), "");
  const output = live.stderr.text();
  ok(output.includes("\u001b[?25l"));
  ok(output.indexOf("\u001b[?25h") > output.indexOf("\u001b[?25l"));
  ok(output.indexOf("recording is missing a final summary") > output.indexOf("\u001b[?25h"));
});

test("live viewer updates before EOF, handles resize and restores the cursor on abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const input = new PassThrough();
  const stderr = new Terminal();
  stderr.isTTY = true;
  const controller = new AbortController();
  const viewing = runViewCommand(["view"], {
    stdin: input,
    stdout: new Terminal(),
    stderr,
    env: {},
    signal: controller.signal,
  });
  input.write(encoded(task("live task")) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(67);
  await new Promise<void>((resolve) => setImmediate(resolve));
  ok(stderr.text().includes("live task"));
  input.write(encoded(task("live task", "failed", { detail: "delta arrived before EOF" })) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(67);
  await new Promise<void>((resolve) => setImmediate(resolve));
  ok(stderr.text().includes("delta arrived before EOF"));
  stderr.columns = 24;
  stderr.emit("resize");
  controller.abort();
  strictEqual(await viewing, 130);
  ok(stderr.text().includes("\u001b[?25h"));
  strictEqual(stderr.listenerCount("resize"), 0);
});

test(
  "viewer cancels a pending read when the idle status stream fails",
  { timeout: 5_000 },
  async (t) => {
    const stdin = new PassThrough();
    t.after(() => {
      stdin.destroy();
    });
    const firstWrite = Promise.withResolvers<void>();
    class StatusStream extends Terminal {
      override write(chunk: string) {
        const written = super.write(chunk);
        firstWrite.resolve();
        return written;
      }
    }
    const stderr = new StatusStream();
    const stdout = new Terminal();
    const viewing = runViewCommand(["view", "--plain"], { stdin, stderr, stdout, env: {} });
    stdin.write(encoded(task("shown before failure")) + "\n");
    await firstWrite.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    ok(stderr.text().includes("shown before failure"));

    stderr.emit("error", new Error("status transport failed"));
    strictEqual(await viewing, 2);
    strictEqual(stdin.destroyed, true);
    strictEqual(stdout.text(), "");
    ok(stderr.text().includes("status stream emitted an error"));
    strictEqual(stderr.listenerCount("error"), 0);
  },
);

test("viewer throttles input while its status stream is backpressured", async () => {
  let read = 0;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  class SlowTerminal extends Terminal {
    first = true;
    override write(chunk: string) {
      this.chunks.push(chunk);
      if (this.first) {
        this.first = false;
        ready();
        return false;
      }
      return true;
    }
  }
  async function* source() {
    while (read < 100) {
      read++;
      yield Buffer.from(encoded({ ...base, type: "log", message: `line-${read}` }) + "\n");
    }
  }
  const stderr = new SlowTerminal();
  const viewing = runViewCommand(["view", "--plain"], {
    stdin: Readable.from(source(), { highWaterMark: 1 }),
    stdout: new Terminal(),
    stderr,
    env: {},
  });
  await started;
  ok(read < 100);
  stderr.emit("drain");
  strictEqual(await viewing, 0);
  ok(stderr.text().includes("line-100"));
});

test("packaged CLI entry reads files/stdin, prints help and reports missing files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "laqu-view-"));
  try {
    const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const file = join(directory, "events.ndjson");
    const events = encoded(task("from-file", "succeeded"), summary());
    await writeFile(file, events);
    for (const args of [
      ["view", file, "--plain"],
      ["view", "-", "--plain"],
    ]) {
      const result = spawnSync(process.execPath, [entry, ...args], {
        input: events,
        encoding: "utf8",
        env: { ...process.env, CI: "true" },
      });
      strictEqual(result.status, 0, result.stderr);
      strictEqual(result.stdout, "");
      ok(result.stderr.includes("from-file"));
    }
    const help = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
    strictEqual(help.status, 0);
    const [viewUsage = ""] = help.stdout.split("\n");
    ok(viewUsage.includes("Usage: laqu view"));
    ok(viewUsage.includes("--max-line-bytes N"));
    ok(viewUsage.includes("--max-retained-bytes N"));
    const missing = spawnSync(
      process.execPath,
      [entry, "view", join(directory, "missing.ndjson")],
      { encoding: "utf8" },
    );
    strictEqual(missing.status, 2);
    ok(missing.stderr.includes("ENOENT"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test(
  "packaged CLI exits with distinct signal codes while reading stdin",
  { timeout: 10_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "laqu-cli-signal-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const baseline = join(directory, "baseline.ndjson");
    await writeFile(baseline, encoded(summary(0)));
    const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    // IPC delivers the process signal event after stdin is being read on every platform.
    const preload = `data:text/javascript,${encodeURIComponent(`
    const onListener = (event) => {
      if (event !== "readable") return;
      process.stdin.off("newListener", onListener);
      process.send("reading");
    };
    process.stdin.on("newListener", onListener);
    process.once("message", (signal) => {
      process.disconnect();
      process.emit(signal, signal);
    });
  `)}`;

    for (const { args, signal, code } of [
      { args: ["view", "-", "--max-line-bytes", "1024"], signal: "SIGINT", code: 130 },
      { args: ["view", "-", "--max-retained-bytes", "1024"], signal: "SIGTERM", code: 143 },
      { args: ["inspect", "-"], signal: "SIGINT", code: 130 },
      { args: ["compare", baseline, "-"], signal: "SIGTERM", code: 143 },
    ]) {
      const subprocess = fork(entry, args, {
        execArgv: ["--import", preload],
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
      const closed = once(subprocess, "close");
      t.after(() => {
        subprocess.stdin?.destroy();
        if (subprocess.exitCode === null && subprocess.signalCode === null) subprocess.kill();
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      subprocess.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      subprocess.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

      const ready = await Promise.race([
        once(subprocess, "message").then(([message]) => message),
        closed.then(() => undefined),
      ]);
      strictEqual(ready, "reading", Buffer.concat(stderr).toString());
      subprocess.send(signal);
      deepStrictEqual(await closed, [code, null]);
      strictEqual(Buffer.concat(stdout).toString(), "");
      strictEqual(
        Buffer.concat(stderr).toString(),
        args[0] === "view"
          ? "No final summary; retained task counts: 0 total · 0 running · 0 succeeded · 0 failed · 0 cancelled · 0 skipped\n"
          : "",
      );
    }
  },
);

test("mixed trees batch independent root evictions across priority groups", () => {
  const live = new ViewState({ maxTasks: 100, live: true }),
    full = new ViewState({ maxTasks: 100 });
  const theme = compileTheme({ useColor: false });
  const a = new AnsiLiveRenderer(theme, 90, 10),
    b = new AnsiLiveRenderer(theme, 90, 10);
  function apply(event: LaquEvent) {
    live.apply(event);
    full.apply(event);
  }
  apply(task("root"));
  apply(task("child", "running", { parentId: "root", depth: 1 }));
  for (let i = 0; i < 98; i++) apply(task(String(i), i % 3 ? "succeeded" : "failed"));
  deepStrictEqual(a.render(live.snapshot("live")), b.render(full.snapshot()));
  for (let i = 98; i < 130; i++) apply(task(String(i), "succeeded"));
  const delta = live.snapshot("live");
  strictEqual(delta.liveTasks, "structure");
  strictEqual(delta.tasks.length, 32);
  strictEqual(delta.removedTaskIds?.length, 32);
  deepStrictEqual(a.render(delta), b.render(full.snapshot()));
});
