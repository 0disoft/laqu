import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { getEventListeners } from "node:events";
import { Readable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";

import {
  createLaqu,
  type LaquEvent,
  type LaquTaskEvent,
  type WorkflowTask,
} from "../src/compat.js";
import { runInspectCommand } from "../src/inspect-cli.js";
import { createRuntime } from "../src/runtime.js";
import {
  assertSummaryEvent,
  createTestClock,
  createTestProgress,
  createTestStream,
  parseEvents,
} from "../src/testing-entry.js";

function recorder() {
  const chunks: string[] = [];
  const runtime = createLaqu({
    format: "ndjson",
    env: {},
    retention: { maxTerminalTasks: 0 },
    stderr: {
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    },
  });
  return {
    runtime,
    recording: () => chunks.join(""),
    tasks() {
      const latest = new Map<string, LaquTaskEvent["task"]>();
      for (const line of chunks.join("").trim().split("\n").filter(Boolean)) {
        const event = JSON.parse(line) as LaquEvent;
        if (event.type === "task") latest.set(event.task.id, event.task);
      }
      return [...latest.values()];
    },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("workflow runs sequentially with shared typed context and ordered results", async () => {
  const { runtime, tasks } = recorder();
  const context = { values: [] as number[] };
  const results = await runtime.workflow(
    [
      {
        title: "first",
        options: { total: 1 },
        task: ({ context: ctx, task, signal, attempt }) => {
          strictEqual(signal.aborted, false);
          strictEqual(attempt, 1);
          task.advance(1);
          ctx.values.push(1);
          return 42;
        },
      },
      {
        title: "second",
        task: ({ context: ctx }) => {
          ctx.values.push(2);
          return "done";
        },
      },
    ],
    { context, title: "Build" },
  );
  await runtime.close();
  deepStrictEqual(context.values, [1, 2]);
  deepStrictEqual(results, [
    { status: "succeeded", attempts: 1, value: 42 },
    { status: "succeeded", attempts: 1, value: "done" },
  ]);
  const recorded = tasks();
  strictEqual(recorded.length, 3);
  const parent = recorded.find((task) => task.title === "Build")!;
  strictEqual(parent.status, "succeeded");
  for (const child of recorded.filter((task) => task.title !== "Build")) {
    strictEqual(child.parentId, parent.id);
    strictEqual(child.depth, 1);
    strictEqual(child.status, "succeeded");
  }
});

test("workflow bounds parallelism and keeps definition order after out-of-order completion", async () => {
  const { runtime } = recorder();
  const gates = [deferred(), deferred(), deferred()];
  const started: number[] = [];
  const running = runtime.workflow(
    gates.map((gate, index) => ({
      title: String(index),
      task: async () => {
        started.push(index);
        await gate.promise;
        return index;
      },
    })),
    { concurrency: 2 },
  );
  await turn();
  deepStrictEqual(started, [0, 1]);
  gates[1]!.resolve();
  await turn();
  deepStrictEqual(started, [0, 1, 2]);
  gates[2]!.resolve();
  gates[0]!.resolve();
  deepStrictEqual(
    (await running).map((result) => (result.status === "succeeded" ? result.value : null)),
    [0, 1, 2],
  );
  await runtime.close();
});

test("dependencies support forward references, wait for every prerequisite, and prioritize ready steps by definition order", async () => {
  const { runtime } = recorder();
  const prerequisites = ["b", "c"];
  const started: string[] = [];
  const a = deferred();
  const b = deferred();
  const c = deferred();
  const afterA = deferred();
  const running = runtime.workflow(
    [
      {
        title: "join",
        dependsOn: prerequisites,
        task: () => {
          started.push("join");
          return "joined";
        },
      },
      {
        title: "after a",
        dependsOn: ["a"],
        task: async () => {
          started.push("after a");
          await afterA.promise;
        },
      },
      {
        id: "a",
        title: "same title",
        task: () => {
          started.push("a");
          return a.promise;
        },
      },
      {
        id: "b",
        title: "same title",
        task: () => {
          started.push("b");
          return b.promise;
        },
      },
      {
        id: "c",
        title: "third root",
        task: () => {
          started.push("c");
          return c.promise;
        },
      },
      { title: "last root", task: () => started.push("last root") },
    ],
    { concurrency: 2 },
  );
  prerequisites.splice(0, prerequisites.length, "missing");
  try {
    await turn();
    deepStrictEqual(started, ["a", "b"]);
    a.resolve();
    await turn();
    deepStrictEqual(started, ["a", "b", "after a"]);
    b.resolve();
    await turn();
    deepStrictEqual(started, ["a", "b", "after a", "c"]);
    c.resolve();
    await turn();
    deepStrictEqual(started, ["a", "b", "after a", "c", "join", "last root"]);
    afterA.resolve();
    deepStrictEqual((await running).slice(0, 2), [
      { status: "succeeded", attempts: 1, value: "joined" },
      { status: "succeeded", attempts: 1, value: undefined },
    ]);
  } finally {
    a.resolve();
    b.resolve();
    c.resolve();
    afterA.resolve();
    await runtime.close();
  }
});

test("invalid step IDs and dependency graphs reject before either callbacks or task events", async () => {
  const { runtime, tasks } = recorder();
  let calls = 0;
  const step = {
    title: "step",
    skip: () => {
      calls++;
      return false;
    },
    task: () => calls++,
  };
  const valid = { ...step, id: "valid" };
  const cases: [unknown[], RegExp][] = [
    [[{ ...step, id: " " }], /step id/],
    [[{ ...step, id: 2 }], /step id/],
    [[valid, valid], /duplicate workflow step id/],
    [[{ ...step, dependsOn: "valid" }], /dependsOn must be an array/],
    [[{ ...step, dependsOn: [undefined] }], /dependency id/],
    [[{ ...step, dependsOn: ["missing"] }], /unknown workflow dependency/],
    [[{ ...step, dependsOn: ["valid", "valid"] }], /duplicate workflow dependency/],
    [[{ ...step, id: "self", dependsOn: ["self"] }], /cycle/],
    [
      [
        { ...step, id: "a", dependsOn: ["b"] },
        { ...step, id: "b", dependsOn: ["a"] },
      ],
      /cycle/,
    ],
  ];
  for (const [definitions, pattern] of cases)
    await rejects(runtime.workflow([valid, ...(definitions as WorkflowTask[])]), {
      name: "TypeError",
      message: pattern,
    });
  await runtime.close();
  strictEqual(calls, 0);
  deepStrictEqual(tasks(), []);
});

test("collect mode skips blocked steps transitively and records failures and skips in NDJSON", async () => {
  const { runtime, tasks, recording } = recorder();
  const original = { code: "build" };
  let blockedCalls = 0;
  const blocked = () => {
    blockedCalls++;
    return false;
  };
  const results = await runtime.workflow(
    [
      { title: "package", id: "package", dependsOn: ["build"], skip: blocked, task: blocked },
      { title: "publish", dependsOn: ["package"], task: blocked },
      {
        title: "build",
        id: "build",
        task: () => {
          throw original;
        },
      },
      { title: "independent", task: () => "ok" },
      { title: "optional", id: "optional", skip: "disabled", task: blocked },
      { title: "consumer", dependsOn: ["optional"], task: blocked },
    ],
    { exitOnError: false, concurrency: 3 },
  );
  await runtime.close();
  strictEqual(blockedCalls, 0);
  deepStrictEqual(results, [
    { status: "skipped", attempts: 0, message: 'dependency "build" did not succeed' },
    { status: "skipped", attempts: 0, message: 'dependency "package" did not succeed' },
    { status: "failed", attempts: 1, error: original },
    { status: "succeeded", attempts: 1, value: "ok" },
    { status: "skipped", attempts: 0, message: "disabled" },
    { status: "skipped", attempts: 0, message: 'dependency "optional" did not succeed' },
  ]);
  const recorded = new Map(tasks().map((task) => [task.title, task]));
  strictEqual(recorded.get("Workflow")?.status, "failed");
  strictEqual(recorded.get("publish")?.message, 'dependency "package" did not succeed');
  strictEqual(recorded.get("consumer")?.status, "skipped");
  const summary = {
    total: 7,
    running: 0,
    succeeded: 1,
    failed: 2,
    cancelled: 0,
    skipped: 4,
  };
  assertSummaryEvent(parseEvents(recording()), summary);
  const stdout = createTestStream();
  const stderr = createTestStream();
  strictEqual(
    await runInspectCommand(["inspect", "--json"], {
      stdin: Readable.from([recording()]),
      stdout,
      stderr,
      env: {},
    }),
    0,
  );
  strictEqual(stderr.text(), "");
  const report = JSON.parse(stdout.text());
  deepStrictEqual(report.tasks, summary);
  deepStrictEqual(
    report.failedTasks.map(({ title }: { title: string }) => title),
    ["Workflow", "build"],
  );
});

test("skip predicates run once, may be async, and preserve reasons without calling tasks", async () => {
  const { runtime, tasks } = recorder();
  let predicates = 0;
  const forbidden = () => {
    throw new Error("must not run");
  };
  const results = await runtime.workflow([
    { title: "disabled", skip: true, task: forbidden },
    {
      title: "cache",
      skip: async () => {
        predicates++;
        return "cache hit";
      },
      task: forbidden,
    },
    { title: "empty reason", skip: "", task: forbidden },
    { title: "enabled", skip: false, task: () => 1 },
  ]);
  await runtime.close();
  strictEqual(predicates, 1);
  deepStrictEqual(
    results.map((result) => result.status),
    ["skipped", "skipped", "skipped", "succeeded"],
  );
  strictEqual(tasks().find((task) => task.title === "cache")!.message, "cache hit");
});

test("default failure stops the queue, waits for active cleanup and preserves error identity", async () => {
  const { runtime, tasks } = recorder();
  const gate = deferred();
  const active = deferred();
  const original = new Error("build failed");
  let pendingStarted = false;
  let settled = false;
  const running = runtime.workflow(
    [
      {
        id: "failure",
        title: "failure",
        task: async () => {
          await active.promise;
          throw original;
        },
      },
      {
        title: "active",
        task: async () => {
          active.resolve();
          await gate.promise;
        },
      },
      {
        title: "queued",
        dependsOn: ["failure"],
        task: () => {
          pendingStarted = true;
        },
      },
      {
        title: "independent queued",
        task: () => {
          pendingStarted = true;
        },
      },
    ],
    { concurrency: 2 },
  );
  const checked = rejects(running, (error) => error === original).then(() => {
    settled = true;
  });
  await turn();
  strictEqual(settled, false);
  strictEqual(pendingStarted, false);
  gate.resolve();
  await checked;
  await runtime.close();
  strictEqual(tasks().find((task) => task.title === "failure")!.status, "failed");
  strictEqual(
    tasks().some((task) => task.title.endsWith("queued")),
    false,
  );
});

test("collect mode continues after failures and keeps the workflow failed", async () => {
  const { runtime, tasks } = recorder();
  const original = { code: "domain-failure" };
  const results = await runtime.workflow(
    [
      {
        title: "failure",
        task: () => {
          throw original;
        },
      },
      { title: "success", task: () => "ok" },
    ],
    { exitOnError: false },
  );
  await runtime.close();
  deepStrictEqual(results, [
    { status: "failed", attempts: 1, error: original },
    { status: "succeeded", attempts: 1, value: "ok" },
  ]);
  strictEqual(tasks().find((task) => task.title === "Workflow")!.status, "failed");
});

test(
  "opt-in fail-fast cancels active peers and retry waits while preserving the first failure",
  { timeout: 7_000 },
  async () => {
    const { runtime, tasks } = recorder();
    const failureGate = deferred();
    const listening = deferred();
    const retryWaiting = deferred();
    const peerAborted = deferred();
    const cleanup = deferred();
    const failure = new Error("first failure");
    let startedQueued = false;
    let attempts = 0;
    let settled = false;
    let peerReason: unknown;
    const running = runtime.workflow(
      [
        {
          title: "failed",
          task: async () => {
            await failureGate.promise;
            throw failure;
          },
        },
        {
          title: "cooperative",
          task: async ({ signal }) => {
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  peerReason = signal.reason;
                  peerAborted.resolve();
                  resolve();
                },
                { once: true },
              );
              listening.resolve();
            });
            await cleanup.promise;
          },
        },
        {
          title: "retry timer",
          retry: 1,
          retryDelayMs: 4_000,
          task: () => {
            attempts++;
            retryWaiting.resolve();
            throw new Error("retry later");
          },
        },
        {
          title: "queued",
          task: () => {
            startedQueued = true;
          },
        },
      ],
      { concurrency: 3, cancelRunningOnError: true },
    );
    const checked = rejects(running, (error) => error === failure).then(() => {
      settled = true;
    });
    try {
      await Promise.all([listening.promise, retryWaiting.promise]);
      await turn();
      failureGate.resolve();
      await peerAborted.promise;
      strictEqual(peerReason, failure);
      await turn();
      strictEqual(settled, false);
    } finally {
      failureGate.resolve();
      cleanup.resolve();
      await runtime.close();
    }
    await checked;
    strictEqual(attempts, 1);
    strictEqual(startedQueued, false);
    const statuses = new Map(tasks().map(({ title, status }) => [title, status]));
    strictEqual(statuses.get("Workflow"), "failed");
    strictEqual(statuses.get("failed"), "failed");
    strictEqual(statuses.get("cooperative"), "cancelled");
    strictEqual(statuses.get("retry timer"), "cancelled");
  },
);

test(
  "external abort during fail-fast cleanup still takes precedence",
  { timeout: 5_000 },
  async () => {
    const { runtime, tasks } = recorder();
    const external = new AbortController();
    const listening = deferred();
    const cancelling = deferred();
    const cleanup = deferred();
    const externalReason = { code: "external abort" };
    const running = runtime.workflow(
      [
        {
          title: "failure",
          task: async () => {
            await listening.promise;
            throw undefined;
          },
        },
        {
          title: "cleanup",
          task: async ({ signal }) => {
            signal.addEventListener("abort", cancelling.resolve, { once: true });
            listening.resolve();
            await cleanup.promise;
          },
        },
      ],
      { concurrency: 2, cancelRunningOnError: true, signal: external.signal },
    );
    const checked = rejects(running, (reason) => reason === externalReason);
    await cancelling.promise;
    await turn();
    external.abort(externalReason);
    cleanup.resolve();
    await checked;
    await runtime.close();
    strictEqual(tasks().find(({ title }) => title === "failure")?.status, "failed");
    strictEqual(tasks().find(({ title }) => title === "Workflow")?.status, "cancelled");
    deepStrictEqual(getEventListeners(external.signal, "abort"), []);
  },
);

test("retry is explicit, resets progress, and uses one task without transient failures", async () => {
  const stderr = createTestStream();
  const runtime = createLaqu({
    format: "ndjson",
    stderr,
    env: {},
    retention: { maxTerminalTasks: 0 },
  });
  const attempts: number[] = [];
  const ids = new Set<string>();
  let retryState: LaquTaskEvent["task"] | undefined;
  const results = await runtime.workflow([
    {
      title: "retry",
      retry: 1,
      options: { total: 2, detail: "starting detail" },
      task: async ({ task, attempt }) => {
        ids.add(task.id);
        attempts.push(attempt);
        if (attempt === 1) {
          task.advance(2);
          task.setDetail("first attempt detail");
          await runtime.flush();
          throw new Error("temporary");
        }
        await runtime.flush();
        const latest = parseEvents(stderr.text()).findLast(
          (event) => event.type === "task" && event.task.id === task.id,
        );
        if (latest?.type !== "task") throw new Error("missing retry task event");
        retryState = latest.task;
        task.advance(2);
        return "ok";
      },
    },
  ]);
  await runtime.close();
  deepStrictEqual(attempts, [1, 2]);
  strictEqual(ids.size, 1);
  deepStrictEqual(results, [{ status: "succeeded", attempts: 2, value: "ok" }]);
  const states = parseEvents(stderr.text()).flatMap((event) =>
    event.type === "task" && event.task.title === "retry" ? [event.task] : [],
  );
  deepStrictEqual(new Set(states.map((task) => task.id)), ids);
  deepStrictEqual(
    states.filter(({ status }) => status !== "running").map(({ status }) => status),
    ["succeeded"],
  );
  strictEqual(
    states.some((task) => task.detail === "first attempt detail"),
    true,
  );
  strictEqual(retryState?.status, "running");
  strictEqual(retryState?.detail, "starting detail");
  deepStrictEqual(retryState?.ownProgress, {
    kind: "determinate",
    current: 0,
    total: 2,
    ratio: 0,
    overrun: false,
  });
  strictEqual(states.at(-1)?.status, "succeeded");
  deepStrictEqual(states.at(-1)?.ownProgress, {
    kind: "determinate",
    current: 2,
    total: 2,
    ratio: 1,
    overrun: false,
  });
});

test("opt-in NDJSON measures callback attempts and omits metrics until a step terminates", async () => {
  const { runtime, clock, events, close } = createTestProgress({
    retention: { maxTerminalTasks: 0 },
  });
  const failure = new Error("permanent failure");
  const results = await runtime.workflow(
    [
      {
        id: "compile",
        title: "Compile",
        retry: 1,
        skip: () => {
          clock.advance(5);
          return false;
        },
        task: async ({ attempt }) => {
          clock.advance(attempt * 10);
          await runtime.flush();
          if (attempt === 1) throw new Error("temporary");
        },
      },
      {
        title: "Skipped",
        skip: () => {
          clock.advance(14);
          return true;
        },
        task: () => {
          throw new Error("must not run");
        },
      },
      {
        title: "Failed",
        task: () => {
          clock.advance(6);
          throw failure;
        },
      },
    ],
    { recordingKey: "build", recordStepMetrics: true, exitOnError: false },
  );
  await runtime.workflow([{ title: "Default", task: () => clock.advance(8) }], {
    title: "Default workflow",
  });
  await close();

  deepStrictEqual(results, [
    { status: "succeeded", attempts: 2, value: undefined },
    { status: "skipped", attempts: 0, message: "skipped" },
    { status: "failed", attempts: 1, error: failure },
  ]);
  deepStrictEqual(
    events().flatMap((event) =>
      event.type === "task" && event.task.workflowStepMetrics !== undefined
        ? [[event.task.title, event.task.status, event.task.workflowStepMetrics]]
        : [],
    ),
    [
      ["Compile", "succeeded", { attempts: 2, executionMs: 30, retryWaitMs: 0 }],
      ["Skipped", "skipped", { attempts: 0, executionMs: 0, retryWaitMs: 0 }],
      ["Failed", "failed", { attempts: 1, executionMs: 6, retryWaitMs: 0 }],
    ],
  );
});

test(
  "NDJSON metrics freeze at cancellation during execution or retry wait",
  { timeout: 5_000 },
  async () => {
    for (const retrying of [false, true]) {
      const { runtime, clock, events, close } = createTestProgress();
      const controller = new AbortController();
      const callbackStarted = deferred();
      const releaseCallback = deferred();
      const reason = new Error("cancel metrics step");
      const running = runtime.workflow(
        [
          {
            title: "Step",
            retry: 1,
            retryDelayMs: 4_000,
            task: async () => {
              clock.advance(7);
              callbackStarted.resolve();
              if (retrying) throw new Error("retry later");
              await releaseCallback.promise;
            },
          },
        ],
        { recordStepMetrics: true, signal: controller.signal },
      );
      const checked = rejects(running, (error) => error === reason);
      await callbackStarted.promise;
      await turn();
      clock.advance(25);
      controller.abort(reason);
      clock.advance(100);
      releaseCallback.resolve();
      await checked;
      await close();
      deepStrictEqual(
        events().flatMap((event) =>
          event.type === "task" && event.task.workflowStepMetrics !== undefined
            ? [[event.task.title, event.task.status, event.task.workflowStepMetrics]]
            : [],
        ),
        [
          [
            "Step",
            "cancelled",
            {
              attempts: 1,
              executionMs: retrying ? 7 : 32,
              retryWaitMs: retrying ? 25 : 0,
            },
          ],
        ],
      );
    }
  },
);

test("the workflow metrics opt-in leaves JSON array output unchanged", async () => {
  const record = async (recordStepMetrics: boolean) => {
    const stderr = createTestStream();
    const clock = createTestClock();
    const runtime = createRuntime({ format: "json", stderr, env: {} }, clock);
    await runtime.workflow([{ title: "Step", task: () => clock.advance(15) }], {
      recordStepMetrics,
    });
    await runtime.close();
    return stderr.text();
  };
  const optedIn = await record(true);
  strictEqual(optedIn, await record(false));
  const events: LaquEvent[] = JSON.parse(optedIn);
  assertSummaryEvent(events, { succeeded: 2 });
  strictEqual(
    events.some((event) => event.type === "task" && "workflowStepMetrics" in event.task),
    false,
  );
});

test("retry delay holds a concurrency slot and unlocks dependents only after success", async () => {
  const { runtime, tasks } = recorder();
  const order: string[] = [];
  const retryDelayMs = 50;
  const failures: number[] = [];
  const results = await runtime.workflow([
    {
      title: "after",
      dependsOn: ["retry"],
      task: () => {
        order.push("after");
      },
    },
    {
      id: "retry",
      title: "retry",
      retry: 2,
      retryDelayMs,
      task: ({ attempt }) => {
        order.push(`attempt ${attempt}`);
        if (attempt < 3) {
          failures.push(performance.now());
          throw new Error("temporary");
        }
        strictEqual(failures.at(-1)! + retryDelayMs - 5 <= performance.now(), true);
        return "ok";
      },
    },
    {
      title: "independent",
      task: () => {
        order.push("independent");
      },
    },
  ]);
  await runtime.close();
  strictEqual(failures[1]! - failures[0]! >= retryDelayMs - 5, true);
  deepStrictEqual(order, ["attempt 1", "attempt 2", "attempt 3", "after", "independent"]);
  deepStrictEqual(results[1], { status: "succeeded", attempts: 3, value: "ok" });
  strictEqual(tasks().find(({ title }) => title === "retry")?.status, "succeeded");
});

test(
  "abort releases a long retry delay, preserves the reason, and lets close drain",
  { timeout: 5_000 },
  async () => {
    const { runtime, tasks } = recorder();
    const controller = new AbortController();
    const reason = { code: "cancel delayed retry" };
    const callbackStarted = deferred();
    let calls = 0;
    const queued = () => calls++;
    const running = runtime.workflow(
      [
        {
          id: "retry",
          title: "retry",
          retry: 1,
          retryDelayMs: 4_000,
          task: () => {
            calls++;
            callbackStarted.resolve();
            throw new Error("temporary");
          },
        },
        { title: "dependent", dependsOn: ["retry"], task: queued },
        { title: "independent", task: queued },
      ],
      { signal: controller.signal, exitOnError: false },
    );
    const checked = rejects(running, (error) => error === reason);
    await callbackStarted.promise;
    await turn();
    const closing = runtime.close();
    const abortStarted = performance.now();
    controller.abort(reason);
    await checked;
    await closing;
    strictEqual(performance.now() - abortStarted < 3_000, true);
    strictEqual(calls, 1);
    deepStrictEqual(getEventListeners(controller.signal, "abort"), []);
    deepStrictEqual(
      tasks().map(({ title, status }) => [title, status]),
      [
        ["Workflow", "cancelled"],
        ["retry", "cancelled"],
      ],
    );
  },
);

test("exhausted retries preserve arbitrary rejection values including undefined", async () => {
  for (const original of [undefined, null, "failure", Symbol("failure")]) {
    const { runtime } = recorder();
    let attempts = 0;
    let rejected = false;
    await runtime
      .workflow([
        {
          title: "fail",
          retry: 1,
          task: () => {
            attempts++;
            throw original;
          },
        },
      ])
      .then(
        () => {
          throw new Error("expected rejection");
        },
        (error) => {
          rejected = true;
          strictEqual(error, original);
        },
      );
    strictEqual(rejected, true);
    strictEqual(attempts, 2);
    await runtime.close();
  }
});

test("skip errors are failures and are never retried", async () => {
  const { runtime } = recorder();
  const original = new Error("predicate failed");
  let calls = 0;
  const results = await runtime.workflow(
    [
      {
        title: "skip error",
        retry: 2,
        skip: () => {
          calls++;
          throw original;
        },
        task: () => {
          throw new Error("not called");
        },
      },
    ],
    { exitOnError: false },
  );
  deepStrictEqual(results, [{ status: "failed", attempts: 0, error: original }]);
  strictEqual(calls, 1);
  await runtime.close();
});

test("abort stops queued work, waits for cooperative cleanup, and suppresses retries", async () => {
  const { runtime, tasks } = recorder();
  const controller = new AbortController();
  const ready = deferred();
  const cleanup = deferred();
  const original = new Error("user cancelled");
  let attempts = 0;
  let queued = false;
  const running = runtime.workflow(
    [
      {
        title: "active",
        retry: 3,
        task: async ({ signal }) => {
          attempts++;
          ready.resolve();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          await cleanup.promise;
          throw new Error("cleanup result");
        },
      },
      {
        title: "queued",
        task: () => {
          queued = true;
        },
      },
    ],
    { signal: controller.signal },
  );
  const checked = rejects(running, (error) => error === original);
  await ready.promise;
  controller.abort(original);
  cleanup.resolve();
  await checked;
  await runtime.close();
  strictEqual(attempts, 1);
  strictEqual(queued, false);
  strictEqual(tasks().find((task) => task.title === "active")!.status, "cancelled");
  strictEqual(tasks().find((task) => task.title === "Workflow")!.status, "cancelled");
});

test("pre-aborted workflows do not call predicates or callbacks", async () => {
  const { runtime } = recorder();
  const original = new Error("already cancelled");
  const forbidden = () => {
    throw new Error("must not run");
  };
  await rejects(
    runtime.workflow([{ title: "queued", skip: forbidden, task: forbidden }], {
      signal: AbortSignal.abort(original),
    }),
    (error) => error === original,
  );
  await runtime.close();
});

test("runtime close drains queued workflow steps and allows scoped logs", async () => {
  const { runtime, tasks } = recorder();
  const gate = deferred();
  const running = runtime.workflow([
    {
      title: "first",
      task: async () => {
        await gate.promise;
      },
    },
    {
      title: "second",
      task: ({ task }) => {
        runtime.log("draining");
        task.advance(1);
        return 2;
      },
    },
  ]);
  const closing = runtime.close();
  gate.resolve();
  const results = await running;
  await closing;
  strictEqual(results.length, 2);
  strictEqual(tasks().find((task) => task.title === "second")!.status, "succeeded");
});

test("closing from a workflow callback does not deadlock", async () => {
  const { runtime } = recorder();
  const results = await runtime.workflow([
    {
      title: "close",
      task: async () => {
        await runtime.close();
        return 1;
      },
    },
    { title: "drain", task: () => 2 },
  ]);
  await runtime.close();
  strictEqual(results.length, 2);
});

test("workflow validates every definition before running application code", async () => {
  const { runtime } = recorder();
  let ran = false;
  const valid = {
    title: "valid",
    task: () => {
      ran = true;
    },
  };
  for (const bad of [
    { title: "bad" },
    { title: "bad", task: () => {}, retry: -1 },
    { title: "bad", task: () => {}, options: { total: NaN } },
    { title: "bad", task: () => {}, skip: 1 },
  ])
    await rejects(runtime.workflow([valid, bad as WorkflowTask]), TypeError);
  for (const concurrency of [0, -1, 1.5, Infinity])
    await rejects(runtime.workflow([valid], { concurrency }), TypeError);
  await rejects(
    runtime.workflow([valid], { cancelRunningOnError: true, exitOnError: false }),
    /cancelRunningOnError requires exitOnError/u,
  );
  await rejects(runtime.workflow([valid], { recordingKey: "  " }), /recordingKey/u);
  await rejects(
    runtime.workflow([valid], { recordStepMetrics: "true" as unknown as boolean }),
    /recordStepMetrics must be a boolean/u,
  );
  for (const retryDelayMs of [-1, 1.5, Infinity, NaN, 2_147_483_648, "5", null])
    await rejects(runtime.workflow([valid, { ...valid, retryDelayMs } as WorkflowTask]), {
      name: "TypeError",
      message: /retryDelayMs/,
    });
  strictEqual(ran, false);
  deepStrictEqual(await runtime.workflow([]), []);
  await runtime.close();
});

test("retry predicates and delays use the failed attempt and preserve the final error", async () => {
  const { runtime } = recorder();
  const calls: number[] = [];
  const failure = new Error("stop");
  await rejects(
    runtime.workflow([
      {
        title: "retry",
        retry: 4,
        shouldRetry: ({ attempt, error }) => {
          strictEqual(error, failure);
          return attempt < 2;
        },
        retryDelayMs: ({ attempt }) => {
          calls.push(attempt);
          return 0;
        },
        task: () => {
          throw failure;
        },
      },
    ]),
    failure,
  );
  deepStrictEqual(calls, [1]);
  await rejects(
    runtime.workflow([
      {
        title: "invalid",
        retry: 1,
        retryDelayMs: () => -1,
        task: () => {
          throw failure;
        },
      },
    ]),
    /retryDelayMs/u,
  );
  await runtime.close();
});

test("wait metrics separate dependency and ready queue time", async () => {
  const { runtime, clock, events, close } = createTestProgress();
  await runtime.workflow(
    [
      { id: "a", title: "a", task: () => clock.advance(5) },
      { id: "b", title: "b", task: () => clock.advance(3) },
      { id: "c", title: "c", dependsOn: ["a"], task: () => clock.advance(1) },
    ],
    { recordWaitMetrics: true, recordingKey: "build" },
  );
  await close();
  deepStrictEqual(
    events().flatMap((e) =>
      e.type === "task" && e.task.workflowStepMetrics
        ? [[e.task.workflowStepMetrics.dependencyWaitMs, e.task.workflowStepMetrics.queueWaitMs]]
        : [],
    ),
    [
      [0, 0],
      [0, 5],
      [5, 3],
    ],
  );
});
