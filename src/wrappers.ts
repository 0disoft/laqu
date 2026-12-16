import { Transform } from "node:stream";
import { isPromise } from "node:util/types";

import type { IterateOptions, MeterOptions, TaskHandle, TaskOptions } from "./types.js";

export async function* iterateProgress<T>(
  createTask: (title: string, options: TaskOptions) => TaskHandle,
  source: Iterable<T> | AsyncIterable<T>,
  options: IterateOptions = {},
): AsyncGenerator<Awaited<T>, void, unknown> {
  const { title = "Processing", ...taskOptions } = options;
  const task = createTask(title, {
    ...taskOptions,
    ...(taskOptions.total === undefined && Array.isArray(source) ? { total: source.length } : {}),
  });
  let finished = false;
  try {
    options.signal?.throwIfAborted();
    for await (const item of source) {
      if (options.signal?.aborted) {
        // An async iterator can return a pending promise as its value even after cancellation.
        if (isPromise(item)) void item.catch(() => undefined);
        options.signal.throwIfAborted();
      }
      const value = await item;
      options.signal?.throwIfAborted();
      task.advance(1);
      yield value;
      options.signal?.throwIfAborted();
    }
    options.signal?.throwIfAborted();
    task.succeed();
    finished = true;
  } catch (error) {
    cleanupTask(() => {
      if (options.signal?.aborted === true) task.cancel("aborted");
      else task.fail(error);
    });
    finished = true;
    throw error;
  } finally {
    if (!finished) cleanupTask(() => task.cancel("iteration stopped"));
  }
}

export function createMeter(task: TaskHandle, options: MeterOptions = {}): Transform {
  if (options.size !== undefined && typeof options.size !== "function") {
    throw new TypeError("size must be a function");
  }
  let finished = false;
  return new Transform({
    ...(options.objectMode === undefined ? {} : { objectMode: options.objectMode }),
    ...(options.highWaterMark === undefined ? {} : { highWaterMark: options.highWaterMark }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    transform(chunk: unknown, _encoding, callback) {
      try {
        const measure = options.size;
        const size =
          measure === undefined
            ? options.objectMode
              ? 1
              : byteLength(chunk)
            : Reflect.apply(measure, options, [chunk]);
        if (!Number.isFinite(size) || size < 0) {
          throw new RangeError("chunk size must be a non-negative finite number");
        }
        task.advance(size);
        if (chunk === undefined) {
          // Transform callbacks treat undefined as no output, even in object mode.
          this.push(chunk);
          callback();
        } else callback(null, chunk);
      } catch (error) {
        callback(asError(error));
      }
    },
    flush(callback) {
      try {
        task.succeed();
        finished = true;
        callback();
      } catch (error) {
        callback(asError(error));
      }
    },
    destroy(error, callback) {
      if (!finished) {
        cleanupTask(() => {
          if (
            error === null ||
            options.signal?.aborted === true ||
            error.name === "AbortError" ||
            ("code" in error && error.code === "ERR_STREAM_PREMATURE_CLOSE")
          )
            task.cancel("stream stopped");
          else task.fail(error);
        });
      }
      callback(error);
    },
  });
}

function byteLength(chunk: unknown): number {
  if (typeof chunk === "string") return Buffer.byteLength(chunk);
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  throw new TypeError("byte meter requires a string or byte chunk");
}

function asError(error: unknown): Error {
  try {
    if (error instanceof Error) return error;
  } catch {
    // Inspecting a thrown proxy can itself throw.
  }
  return new Error("Stream meter failed", { cause: error });
}

function cleanupTask(callback: () => void): void {
  try {
    callback();
  } catch {
    // Closing the runtime may have already cancelled/disposed this task. Never
    // replace an iterator/pipeline failure with a secondary status-update error.
  }
}
