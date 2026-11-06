import { validateTaskOptions } from "./task-store.js";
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
) => Promise<T>;

/** Snapshot and validate all definitions before executing application code. */
export function prepareWorkflow<Context>(
  tasks: readonly WorkflowTask<Context>[],
  options: WorkflowOptions<Context>,
): WorkflowTask<Context>[] {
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
  validateTaskOptions(options.signal === undefined ? {} : { signal: options.signal });
  return Array.from(tasks, (definition) => {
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
    if (
      definition.skip !== undefined &&
      !["boolean", "string", "function"].includes(typeof definition.skip)
    )
      throw new TypeError("workflow skip must be a boolean, string or function");
    validateTaskOptions(definition.options ?? {});
    if (definition.options !== undefined && "signal" in definition.options)
      throw new TypeError("use the workflow signal instead of a step signal");
    return { ...definition, options: { ...definition.options }, retry };
  });
}

export async function runWorkflow<Context>(
  definitions: readonly WorkflowTask<Context>[],
  options: WorkflowOptions<Context>,
  parent: TaskHandle,
  run: ScopeRunner,
): Promise<readonly WorkflowTaskResult[]> {
  const signal = options.signal ?? new AbortController().signal;
  const results: WorkflowTaskResult[] = [];
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (!signal.aborted && !(failure !== undefined && options.exitOnError !== false)) {
      const index = next++;
      if (index >= definitions.length) return;
      const definition = definitions[index]!;
      let attempts = 0;
      try {
        results[index] = await run(
          definition.title,
          {
            ...definition.options,
            signal,
          },
          async (handle): Promise<WorkflowTaskResult> => {
            try {
              signal.throwIfAborted();
              const skip =
                typeof definition.skip === "function"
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
              const task = controlledHandle(handle);
              for (;;) {
                signal.throwIfAborted();
                attempts++;
                try {
                  const value = await definition.task({
                    context: options.context as Context,
                    task,
                    signal,
                    attempt: attempts,
                  });
                  signal.throwIfAborted();
                  return { status: "succeeded", attempts, value };
                } catch (error) {
                  if (signal.aborted || attempts > (definition.retry ?? 0)) throw error;
                  resetProgress(handle, definition.options ?? {});
                  handle.setMessage(`Retrying (attempt ${attempts + 1})`);
                }
              }
            } catch (error) {
              // Stop dispatch before scoped output cleanup yields to another worker.
              failure ??= { error };
              throw error;
            }
          },
        );
      } catch (error) {
        results[index] = { status: "failed", attempts, error };
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(options.concurrency ?? 1, definitions.length) }, worker),
  );
  signal.throwIfAborted();
  if (failure !== undefined) {
    if (options.exitOnError !== false) throw failure.error;
    parent.fail("Workflow completed with failed steps");
  }
  return results;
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
