import { readEventRecords } from "./event-decoder.js";
import {
  defaultMaxRecordingTasks,
  defaultMaxRetainedBytes,
  RecordingState,
  type RecordingInspectionReport,
} from "./recording-state.js";

export interface RecordingInspectionOptions {
  /** Maximum retained tasks. Defaults to 1,000. */
  readonly maxTasks?: number;
  /** UTF-8 input bytes per line. Defaults to 1 MiB. */
  readonly maxLineBytes?: number;
  /** UTF-8 bytes for retained task records. Defaults to 16 MiB. */
  readonly maxRetainedBytes?: number;
  /** Checked between records. A blocked source must also observe cancellation. */
  readonly signal?: AbortSignal;
}

export async function inspectRecording(
  source: AsyncIterable<Uint8Array | string>,
  options: RecordingInspectionOptions = {},
): Promise<RecordingInspectionReport> {
  return (await readRecordingState(source, options)).inspect();
}

export async function readRecordingState(
  source: AsyncIterable<Uint8Array | string>,
  options: RecordingInspectionOptions = {},
): Promise<RecordingState> {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("recording inspection options must be an object");
  const {
    maxTasks = defaultMaxRecordingTasks,
    maxRetainedBytes = defaultMaxRetainedBytes,
    maxLineBytes,
    signal,
  } = options;
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1)
    throw new RangeError("maxTasks must be a positive safe integer");
  if (!Number.isSafeInteger(maxRetainedBytes) || maxRetainedBytes < 1)
    throw new RangeError("maxRetainedBytes must be a positive safe integer");

  const state = new RecordingState({ maxTasks, maxBytes: maxRetainedBytes });
  signal?.throwIfAborted();
  try {
    const reader = readEventRecords(source, maxLineBytes === undefined ? {} : { maxLineBytes });
    for await (const record of reader) {
      signal?.throwIfAborted();
      state.applyRecord(record);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  signal?.throwIfAborted();
  return state;
}
