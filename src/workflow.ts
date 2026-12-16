import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { LaquWorkflowStepIdentity, LaquWorkflowStepMetrics } from "./events.js";
import { validateTaskOptions } from "./task-store.js";
import {
  prepareDependencies,
  WorkflowReadySteps,
  type WorkflowDependencies,
} from "./workflow-dependencies.js";
import type {
  TaskHandle,
  TaskOptions,
  WorkflowOptions,
  WorkflowTask,
  WorkflowTaskHandle,
  WorkflowTaskResult,
} from "./types.js";

type ScopeRunner = <T>(
  title: string,
  options: TaskOptions,
  callback: (task: TaskHandle) => Promise<T>,
  workflowStep?: LaquWorkflowStepIdentity,
  readStepMetrics?: () => LaquWorkflowStepMetrics,
) => Promise<T>;

type PreparedStep<Context> = WorkflowTask<Context> & {
  options: NonNullable<WorkflowTask<Context>["options"]>;
  retry: number;
  retryDelayMs: NonNullable<WorkflowTask<Context>["retryDelayMs"]>;
};

interface WorkflowPlan<Context> {
  steps: readonly PreparedStep<Context>[];
  dependencies: WorkflowDependencies | undefined;
}

/** Snapshot and validate all definitions before executing application code. */
export function prepareWorkflow<Context>(
  tasks: readonly WorkflowTask<Context>[],
  options: WorkflowOptions<Context>,
): WorkflowPlan<Context> {
  if (!Array.isArray(tasks)) throw new TypeError("workflow tasks must be an array");
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("workflow options must be an object");
  if (options.title !== undefined && typeof options.title !== "string")
    throw new TypeError("workflow title must be a string");
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new TypeError("workflow concurrency must be a positive safe integer");
  if (options.exitOnError !== undefined && typeof options.exitOnError !== "boolean")
    throw new TypeError("workflow exitOnError must be a boolean");
  if (
    options.recordingKey !== undefined &&
    (typeof options.recordingKey !== "string" || options.recordingKey.trim() === "")
  )
    throw new TypeError("workflow recordingKey must be a non-blank string");
  if (options.recordStepMetrics !== undefined && typeof options.recordStepMetrics !== "boolean")
    throw new TypeError("workflow recordStepMetrics must be a boolean");
  if (
    options.cancelRunningOnError !== undefined &&
    typeof options.cancelRunningOnError !== "boolean"
  )
    throw new TypeError("workflow cancelRunningOnError must be a boolean");
  if (options.cancelRunningOnError === true && options.exitOnError === false)
    throw new TypeError("workflow cancelRunningOnError requires exitOnError");
  if (options.recordWaitMetrics !== undefined && typeof options.recordWaitMetrics !== "boolean")
    throw new TypeError("workflow recordWaitMetrics must be a boolean");
  validateTaskOptions(options.signal === undefined ? {} : { signal: options.signal });
  const steps = Array.from(tasks, (definition): PreparedStep<Context> => {
    if (
      definition === null ||
      typeof definition !== "object" ||
      typeof definition.title !== "string" ||
      typeof definition.task !== "function"
    )
      throw new TypeError("workflow steps require a title and task function");
    const retry = definition.retry ?? 0;
    if (!Number.isSafeInteger(retry) || retry < 0 || retry >= Number.MAX_SAFE_INTEGER)
      throw new TypeError(
        "workflow retry must be a non-negative safe integer below MAX_SAFE_INTEGER",
      );
    const retryDelayMs = definition.retryDelayMs === undefined ? 0 : definition.retryDelayMs;
    if (typeof retryDelayMs !== "function") validateDelay(retryDelayMs);
    if (definition.shouldRetry !== undefined && typeof definition.shouldRetry !== "function")
      throw new TypeError("workflow shouldRetry must be a function");
    if (
      definition.skip !== undefined &&
      !["boolean", "string", "function"].includes(typeof definition.skip)
    )
      throw new TypeError("workflow skip must be a boolean, string or function");
    validateTaskOptions(definition.options ?? {});
    if (definition.options !== undefined && "signal" in definition.options)
      throw new TypeError("use the workflow signal instead of a step signal");
    return { ...definition, options: { ...definition.options }, retry, retryDelayMs };
  });
  return { steps, dependencies: prepareDependencies(steps) };
}

export async function runWorkflow<Context>(
  { steps, dependencies }: WorkflowPlan<Context>,
  options: WorkflowOptions<Context>,
  parent: TaskHandle,
  run: ScopeRunner,
  metricsClock?: () => number,
  journal?: import("./journal.js").Journal,
  planSequence?: number,
): Promise<readonly WorkflowTaskResult[]> {
  const workflowSignal = options.signal ?? new AbortController().signal;
  const activeSteps =
    options.cancelRunningOnError === true ? new Map<number, AbortController>() : undefined;
  const concurrency = options.concurrency ?? 1;
  const ready = dependencies === undefined ? undefined : new WorkflowReadySteps(dependencies);
  const results: WorkflowTaskResult[] = [];
  const started = options.recordWaitMetrics ? metricsClock?.() : undefined;
  const readyAt = started === undefined ? undefined : new Map<number, number>();
  const onReady =
    readyAt && metricsClock ? (i: number) => readyAt.set(i, metricsClock()) : undefined;
  let next = 0;
  let failure: { error: unknown } | undefined;
  const markFailure = (index: number, error: unknown): void => {
    if (failure !== undefined) return;
    failure = { error };
    if (activeSteps === undefined || workflowSignal.aborted) return;
    for (const [activeIndex, controller] of activeSteps) {
      if (activeIndex !== index) controller.abort(error);
    }
  };
  const execute = async (index: number): Promise<WorkflowTaskResult> => {
    const definition = steps[index]!;
    const blockedBy = dependencies?.prerequisites[index]!.find(
      (dependency) => results[dependency]!.status !== "succeeded",
    );
    const workflowStep =
      options.recordingKey === undefined || definition.id === undefined
        ? undefined
        : {
            workflowKey: options.recordingKey,
            stepId: definition.id,
            ...(planSequence !== undefined && {
              planSequence,
              ...(blockedBy !== undefined && { blockedBy: steps[blockedBy]!.id! }),
            }),
          };
    const metrics = metricsClock === undefined ? undefined : new StepMetrics(metricsClock);
    const eligible = readyAt?.get(index) ?? started;
    const waits =
      started !== undefined && eligible !== undefined && metricsClock
        ? { dependencyWaitMs: eligible - started, queueWaitMs: metricsClock() - eligible }
        : {};
    const state = { attempts: 0 };
    try {
      let signal = workflowSignal;
      if (activeSteps !== undefined) {
        const controller = new AbortController();
        activeSteps.set(index, controller);
        signal = AbortSignal.any([workflowSignal, controller.signal]);
      }
      return await run(
        definition.title,
        { ...definition.options, signal },
        async (handle): Promise<WorkflowTaskResult> => {
          try {
            signal.throwIfAborted();
            const skip =
              blockedBy !== undefined
                ? `dependency ${JSON.stringify(steps[blockedBy]!.id)} did not succeed`
                : typeof definition.skip === "function"
                  ? await definition.skip(options.context as Context)
                  : (definition.skip ?? false);
            signal.throwIfAborted();
            if (typeof skip !== "boolean" && typeof skip !== "string")
              throw new TypeError("workflow skip must return a boolean or string");
            if (skip !== false) {
              const message = typeof skip === "string" ? skip : "skipped";
              handle.skip(message);
              return { status: "skipped", attempts: 0, message };
            }
            return await runAttempts(
              definition,
              options.context as Context,
              handle,
              signal,
              state,
              metrics,
              (error) => markFailure(index, error),
              journal,
            );
          } catch (error) {
            // Stop dispatch before scoped output cleanup yields to another step.
            markFailure(index, error);
            throw error;
          } finally {
            activeSteps?.delete(index);
          }
        },
        workflowStep,
        metrics === undefined ? undefined : () => ({ ...metrics.finish(state.attempts), ...waits }),
      );
    } catch (error) {
      markFailure(index, error);
      return { status: "failed", attempts: state.attempts, error };
    } finally {
      activeSteps?.delete(index);
    }
  };

  await new Promise<void>((resolve, reject) => {
    let active = 0;
    function dispatch(): void {
      while (
        active < concurrency &&
        !workflowSignal.aborted &&
        (failure === undefined || options.exitOnError === false)
      ) {
        const index =
          ready === undefined ? (next < steps.length ? next++ : undefined) : ready.take();
        if (index === undefined) break;
        active++;
        void execute(index)
          .then((result) => {
            results[index] = result;
            ready?.release(index, onReady);
            active--;
            dispatch();
          })
          .catch(reject);
      }
      if (active === 0) resolve();
    }
    dispatch();
  });
  workflowSignal.throwIfAborted();
  if (failure !== undefined) {
    if (options.exitOnError !== false) throw failure.error;
    parent.fail("Workflow completed with failed steps");
  }
  return results;
}

type StepDuration = "executionMs" | "retryWaitMs";

class StepMetrics {
  readonly #totals = { executionMs: 0, retryWaitMs: 0 };
  #phase: { kind: StepDuration; start: number } | undefined;

  constructor(private readonly now: () => number) {}

  start(kind: StepDuration): void {
    this.#phase = { kind, start: this.now() };
  }

  stop(): void {
    if (this.#phase === undefined) return;
    this.#totals[this.#phase.kind] += this.now() - this.#phase.start;
    this.#phase = undefined;
  }

  finish(attempts: number): LaquWorkflowStepMetrics {
    this.stop();
    return { attempts, ...this.#totals };
  }
}

function controlledHandle(handle: TaskHandle): WorkflowTaskHandle {
  return {
    id: handle.id,
    setTotal: (value) => handle.setTotal(value),
    setCompleted: (value) => handle.setCompleted(value),
    advance: (value) => handle.advance(value),
    setRatio: (value) => handle.setRatio(value),
    setPercent: (value) => handle.setPercent(value),
    setIndeterminate: (message) => handle.setIndeterminate(message),
    setMessage: (message) => handle.setMessage(message),
    setDetail: (detail) => handle.setDetail(detail),
    child: (title, options) => handle.child(title, options),
  };
}

function resetProgress(handle: TaskHandle, options: TaskOptions): void {
  // Clear any progress mode selected by the preceding attempt first.
  handle.setIndeterminate();
  if (options.total !== undefined) handle.setTotal(options.total);
  if (options.completed !== undefined || options.total !== undefined)
    handle.setCompleted(options.completed ?? 0);
  if (options.ratio !== undefined) handle.setRatio(options.ratio);
  handle.setDetail(options.detail ?? "");
}

function validateDelay(ms: number) {
  if (!Number.isInteger(ms) || ms < 0 || ms > 2147483647)
    throw new TypeError("workflow retryDelayMs must be an integer between 0 and 2147483647");
}
async function runAttempts<Context>(
  definition: PreparedStep<Context>,
  context: Context,
  handle: TaskHandle,
  signal: AbortSignal,
  state: { attempts: number },
  metrics: StepMetrics | undefined,
  fail: (error: unknown) => void,
  journal?: import("./journal.js").Journal,
): Promise<WorkflowTaskResult> {
  try {
    const task = controlledHandle(handle);
    for (;;) {
      signal.throwIfAborted();
      state.attempts++;
      try {
        let value: unknown;
        const info = { id: handle.id, attempt: state.attempts };
        journal?.emit({ type: "attempt.started", ...info });
        let ok = false;
        const cancellation =
          journal &&
          addAbortListener(signal, () => {
            journal.emit({ type: "attempt.finished", ...info, outcome: "cancelled" });
          });
        metrics?.start("executionMs");
        try {
          value = await definition.task({
            context: context,
            task,
            signal,
            attempt: state.attempts,
          });
          ok = true;
        } finally {
          metrics?.stop();
          cancellation?.[Symbol.dispose]();
          if (!signal.aborted)
            journal?.emit({
              type: "attempt.finished",
              ...info,
              outcome: ok ? "succeeded" : "failed",
            });
        }
        signal.throwIfAborted();
        return { status: "succeeded", attempts: state.attempts, value };
      } catch (error) {
        if (signal.aborted || state.attempts > definition.retry) throw error;
        const failure = { attempt: state.attempts, error, signal };
        if (definition.shouldRetry) {
          const retry = definition.shouldRetry(failure);
          if (typeof retry !== "boolean") throw new TypeError("shouldRetry must return a boolean");
          if (!retry) throw error;
          signal.throwIfAborted();
        }
        const wait =
          typeof definition.retryDelayMs === "function"
            ? definition.retryDelayMs(failure)
            : definition.retryDelayMs;
        validateDelay(wait);
        signal.throwIfAborted();
        resetProgress(handle, definition.options);
        handle.setMessage(`Retrying (attempt ${state.attempts + 1})`);
        if (wait > 0) {
          metrics?.start("retryWaitMs");
          try {
            await delay(wait, undefined, { signal });
          } finally {
            metrics?.stop();
          }
        }
      }
    }
  } catch (error) {
    fail(error);
    throw error;
  }
}
