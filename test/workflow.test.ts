import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";

import { createLaqu, type LaquEvent, type LaquTaskEvent, type WorkflowTask } from "../src/index.js";
import { createTestStream, parseEvents } from "../src/testing-entry.js";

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
    tasks().some((task) => task.title === "queued"),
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
  strictEqual(ran, false);
  deepStrictEqual(await runtime.workflow([]), []);
  await runtime.close();
});
