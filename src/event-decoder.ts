import { environment } from "./recording-environment.js";
import { types } from "node:util";
import type {
  LaquEvent,
  LaquEventOwnProgress,
  LaquEventProgress,
  LaquTaskEvent,
  LaquWorkflowStepIdentity,
  LaquWorkflowStepMetrics,
} from "./events.js";
import { LAQU_EVENT_SCHEMA, LAQU_EVENT_SCHEMA_VERSION } from "./events.js";
import { assertTaskLocation } from "./task-location.js";
import { isTaskStatus } from "./task-status.js";
import type { TaskLocation, TaskTiming } from "./types.js";

export const defaultMaxEventLineBytes = 1_048_576;

export class EventLineLimitError extends Error {
  constructor(line: number, limit: number) {
    super(`line ${line}: record exceeds ${limit} bytes`);
  }
}

export interface EventRecord {
  readonly event: LaquEvent;
  /** UTF-8 bytes excluding LF, including a CR when present. */
  readonly bytes: number;
  /** One-based physical input line, including blank lines. */
  readonly line: number;
}

export interface EventReaderOptions {
  /** UTF-8 input bytes per line. Defaults to 1 MiB. */
  readonly maxLineBytes?: number;
  /** Optional maximum UTF-16 code units per recognized string field in an event payload. */
  readonly maxFieldChars?: number;
  /** Optional maximum task depth. Zero permits root tasks only. */
  readonly maxTaskDepth?: number;
}

export interface EventFieldLimits {
  readonly text?: number | undefined;
  readonly log?: number | undefined;
  readonly id?: number | undefined;
  readonly unit?: number | undefined;
  readonly file?: number | undefined;
  readonly depth?: number | undefined;
}

export async function* readEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  options: EventReaderOptions = {},
): AsyncGenerator<EventRecord> {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("event reader options must be an object");
  const { maxLineBytes = defaultMaxEventLineBytes, maxFieldChars, maxTaskDepth } = options;
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1)
    throw new RangeError("maxLineBytes must be a positive safe integer");
  if (maxFieldChars !== undefined && (!Number.isSafeInteger(maxFieldChars) || maxFieldChars < 0))
    throw new RangeError("maxFieldChars must be a non-negative safe integer");
  if (maxTaskDepth !== undefined && (!Number.isSafeInteger(maxTaskDepth) || maxTaskDepth < 0))
    throw new RangeError("maxTaskDepth must be a non-negative safe integer");
  yield* scanEventRecords(source, maxLineBytes, { text: maxFieldChars, depth: maxTaskDepth });
}

import { Verifier } from "./verify.js";
export async function* scanEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes: number,
  limits: EventFieldLimits,
  byteMode: "source" | "retained" = "source",
): AsyncGenerator<EventRecord> {
  let verifier: Verifier | undefined;
  let legacy = false;
  for await (const record of scanLines(source, maxLineBytes)) {
    try {
      const raw = JSON.parse(record.text);
      if (raw?.version === 2 && !legacy) {
        verifier ??= new Verifier();
        const event = verifier.apply(raw, limits);
        if (event) {
          const bytes =
            byteMode === "retained" && event.type === "task"
              ? Buffer.byteLength(JSON.stringify(event))
              : record.bytes;
          yield { event, line: record.line, bytes };
        }
      } else {
        if (verifier) throw new Error("mixed event versions");
        legacy = true;
        yield { event: decodeEvent(raw, limits), line: record.line, bytes: record.bytes };
      }
    } catch (error) {
      throw new Error(
        "line " +
          record.line +
          ": " +
          (error instanceof SyntaxError
            ? "invalid JSON"
            : error instanceof Error
              ? error.message
              : "invalid event"),
      );
    }
  }
}
interface Line {
  offset: number;
  text: string;
  bytes: number;
  line: number;
}
export async function* scanLines(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes: number,
): AsyncGenerator<Line> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let offset = 0;
  let pending = Buffer.alloc(0);
  let size = 0;
  let line = 1;
  const decode = (bytes: Uint8Array): Line | undefined => {
    try {
      const text = decoder.decode(bytes);
      const start = offset;
      offset += bytes.length + 1;
      return text.trim() === "" ? undefined : { offset: start, text, bytes: bytes.length, line };
    } catch (error) {
      throw new Error(`line ${line}: ${error instanceof Error ? error.message : "invalid NDJSON"}`);
    }
  };
  for await (const bytes of byteChunks(source)) {
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      if (size + part.length > maxLineBytes) throw new EventLineLimitError(line, maxLineBytes);
      if (size === 0 && newline >= 0) {
        const record = decode(part);
        line++;
        if (record !== undefined) yield record;
        start = newline + 1;
        continue;
      }
      const nextSize = size + part.length;
      if (nextSize > pending.length) {
        // Grow by bytes rather than retaining a view for every upstream chunk.
        const next = Buffer.allocUnsafe(
          Math.min(maxLineBytes, Math.max(nextSize, pending.length * 2, 4096)),
        );
        pending.copy(next, 0, 0, size);
        pending = next;
      }
      part.copy(pending, size);
      size = nextSize;
      if (newline < 0) break;
      const record = decode(pending.subarray(0, size));
      size = 0;
      line++;
      if (record !== undefined) yield record;
      start = newline + 1;
    }
  }
  if (size > 0) {
    const record = decode(pending.subarray(0, size));
    if (record !== undefined) yield record;
  }
}

async function* byteChunks(source: AsyncIterable<Uint8Array | string>): AsyncGenerator<Buffer> {
  let trailingHighSurrogate = "";
  for await (const chunk of source) {
    if (typeof chunk === "string") {
      const text = trailingHighSurrogate + chunk;
      const last = text.charCodeAt(text.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) {
        trailingHighSurrogate = text.slice(-1);
        if (text.length > 1) yield Buffer.from(text.slice(0, -1));
      } else {
        trailingHighSurrogate = "";
        if (text.length > 0) yield Buffer.from(text);
      }
    } else {
      if (!types.isUint8Array(chunk))
        throw new TypeError("NDJSON chunks must be strings or Uint8Array values");
      if (chunk.length === 0) continue;
      if (trailingHighSurrogate.length > 0) {
        yield Buffer.from(trailingHighSurrogate);
        trailingHighSurrogate = "";
      }
      yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
  }
  if (trailingHighSurrogate.length > 0) yield Buffer.from(trailingHighSurrogate);
}

export function parseEvent(text: string, limits: EventFieldLimits = {}): LaquEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
  return decodeEvent(raw, limits);
}
export function decodeEvent(raw: unknown, limits: EventFieldLimits = {}): LaquEvent {
  const textLimit = limits.text ?? Infinity;
  const event = object(raw);
  if (event["schema"] !== LAQU_EVENT_SCHEMA || event["version"] !== LAQU_EVENT_SCHEMA_VERSION)
    throw new Error("unsupported event schema or version");
  const base = {
    schema: LAQU_EVENT_SCHEMA,
    version: LAQU_EVENT_SCHEMA_VERSION,
    createdAt: number(event["createdAt"], "createdAt"),
  } as const;
  if (event["type"] === "log")
    return {
      ...base,
      type: "log",
      message: string(event["message"], "message", limits.log ?? textLimit),
    };
  if (event["type"] === "summary") {
    const rawCounts = object(event["tasks"]);
    const tasks = {
      total: integer(rawCounts["total"], "total"),
      running: integer(rawCounts["running"], "running"),
      succeeded: integer(rawCounts["succeeded"], "succeeded"),
      failed: integer(rawCounts["failed"], "failed"),
      cancelled: integer(rawCounts["cancelled"], "cancelled"),
      skipped: integer(rawCounts["skipped"], "skipped"),
    };
    if (
      tasks.running + tasks.succeeded + tasks.failed + tasks.cancelled + tasks.skipped >
      tasks.total
    )
      throw new Error("summary counts exceed total");
    return {
      ...base,
      type: "summary",
      tasks,
      ...(event["recordingEnvironment"] === undefined
        ? {}
        : { recordingEnvironment: environment(event["recordingEnvironment"]) }),
    };
  }
  if (event["type"] !== "task") throw new Error("unsupported event type");
  return { ...base, type: "task", task: decodeTask(event["task"], limits, true) };
}
export function decodeTask(
  raw: unknown,
  limits: EventFieldLimits,
  project: true,
): LaquTaskEvent["task"];
export function decodeTask(raw: unknown, limits: EventFieldLimits, project: false): undefined;
export function decodeTask(raw: unknown, limits: EventFieldLimits, project: boolean) {
  const textLimit = limits.text ?? Infinity;
  const task = object(raw);
  const status = task["status"];
  if (!isTaskStatus(status)) throw new Error("invalid task status");
  const depth = integer(task["depth"], "depth");
  if (limits.depth !== undefined && depth > limits.depth)
    throw new Error(`task depth exceeds ${limits.depth}`);
  const progress = aggregate(task["progress"]);
  const ownProgress =
    task["ownProgress"] === undefined
      ? progress.kind === "ratio"
        ? progress
        : ({ kind: "none" } as const)
      : own(task["ownProgress"]);
  const byteBase = task["byteBase"];
  if (byteBase !== undefined && byteBase !== 1000 && byteBase !== 1024)
    throw new Error("invalid byteBase");
  const id = nonempty(task["id"], "id", limits.id ?? textLimit);
  const title = string(task["title"], "title", textLimit);
  const parentId =
    task["parentId"] === undefined
      ? undefined
      : nonempty(task["parentId"], "parentId", limits.id ?? textLimit);
  const message =
    task["message"] === undefined ? undefined : string(task["message"], "message", textLimit);
  const detail =
    task["detail"] === undefined ? undefined : string(task["detail"], "detail", textLimit);
  const unit =
    task["unit"] === undefined
      ? undefined
      : nonempty(task["unit"], "unit", limits.unit ?? textLimit);
  const time = task["timing"] === undefined ? undefined : timing(task["timing"]);
  const loc =
    task["location"] === undefined
      ? undefined
      : location(task["location"], limits.file ?? textLimit);
  const step =
    task["workflowStep"] === undefined ? undefined : workflowStep(task["workflowStep"], textLimit);
  const metrics =
    task["workflowStepMetrics"] === undefined
      ? undefined
      : workflowStepMetrics(task["workflowStepMetrics"], status);
  if (!project) return undefined;
  return {
    id,
    title,
    status,
    depth,
    progress,
    ownProgress,
    ...(parentId !== undefined && { parentId }),
    ...(message !== undefined && { message }),
    ...(detail !== undefined && { detail }),
    ...(unit !== undefined && { unit }),
    ...(byteBase !== undefined && { byteBase }),
    ...(time && { timing: time }),
    ...(loc && { location: loc }),
    ...(step && { workflowStep: step }),
    ...(metrics && { workflowStepMetrics: metrics }),
  };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected an object");
  return value as Record<string, unknown>;
}

export function string(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || value.length > limit) throw new Error(`invalid ${field}`);
  return value;
}

function nonempty(value: unknown, field: string, limit: number): string {
  const result = string(value, field, limit);
  if (result.length === 0) throw new Error(`invalid ${field}`);
  return result;
}

function workflowStep(value: unknown, limit: number): LaquWorkflowStepIdentity {
  const source = object(value);
  const workflowKey = string(source["workflowKey"], "workflowStep.workflowKey", limit);
  const stepId = string(source["stepId"], "workflowStep.stepId", limit);
  if (workflowKey.trim() === "" || stepId.trim() === "")
    throw new Error("invalid workflowStep identity");
  return { workflowKey, stepId };
}

export function recordedMetrics(task: LaquTaskEvent["task"]): LaquWorkflowStepMetrics {
  const raw = task.workflowStepMetrics;
  if (!raw) throw new Error("missing workflow step metrics");
  const metrics = workflowStepMetrics(raw, task.status);
  return {
    ...metrics,
    ...(raw.firstAttemptMs !== undefined && {
      firstAttemptMs: number(raw.firstAttemptMs, "workflowStepMetrics.firstAttemptMs"),
    }),
    ...(raw.failedAttempts !== undefined && {
      failedAttempts: integer(raw.failedAttempts, "workflowStepMetrics.failedAttempts"),
    }),
    ...(raw.failedAttemptTimeMs !== undefined && {
      failedAttemptTimeMs: number(
        raw.failedAttemptTimeMs,
        "workflowStepMetrics.failedAttemptTimeMs",
      ),
    }),
  };
}

function workflowStepMetrics(
  value: unknown,
  status: LaquTaskEvent["task"]["status"],
): LaquWorkflowStepMetrics {
  if (status === "pending" || status === "running")
    throw new Error("workflowStepMetrics require a terminal task status");
  const source = object(value);
  return {
    attempts: integer(source["attempts"], "workflowStepMetrics.attempts"),
    executionMs: number(source["executionMs"], "workflowStepMetrics.executionMs"),
    retryWaitMs: number(source["retryWaitMs"], "workflowStepMetrics.retryWaitMs"),
    ...(source["queueWaitMs"] === undefined
      ? {}
      : { queueWaitMs: number(source["queueWaitMs"], "workflowStepMetrics.queueWaitMs") }),
    ...(source["dependencyWaitMs"] === undefined
      ? {}
      : {
          dependencyWaitMs: number(
            source["dependencyWaitMs"],
            "workflowStepMetrics.dependencyWaitMs",
          ),
        }),
  };
}

function number(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`invalid ${field}`);
  return value;
}

function integer(value: unknown, field: string): number {
  const result = number(value, field);
  if (!Number.isSafeInteger(result)) throw new Error(`invalid ${field}`);
  return result;
}

function ratio(progress: Record<string, unknown>) {
  const value = number(progress["ratio"], "ratio");
  if (value > 1 || typeof progress["overrun"] !== "boolean")
    throw new Error("invalid progress ratio");
  return { ratio: value, overrun: progress["overrun"] };
}

function aggregate(value: unknown): LaquEventProgress {
  const progress = object(value);
  const kind = progress["kind"];
  if (kind === "none" || kind === "mixed") return { kind };
  if (kind === "ratio") return { kind, ...ratio(progress) };
  throw new Error("invalid aggregate progress");
}

function own(value: unknown): LaquEventOwnProgress {
  const progress = object(value);
  const kind = progress["kind"];
  if (kind === "none" || kind === "indeterminate") return { kind };
  if (kind === "ratio") return { kind, ...ratio(progress) };
  if (kind === "counter") return { kind, current: number(progress["current"], "current") };
  if (kind === "determinate")
    return {
      kind,
      current: number(progress["current"], "current"),
      total: number(progress["total"], "total"),
      ...ratio(progress),
    };
  throw new Error("invalid own progress");
}

function timing(value: unknown): TaskTiming {
  const source = object(value);
  return {
    elapsedMs: number(source["elapsedMs"], "elapsedMs"),
    ...(source["ratePerSecond"] === undefined
      ? {}
      : { ratePerSecond: number(source["ratePerSecond"], "ratePerSecond") }),
    ...(source["etaMs"] === undefined ? {} : { etaMs: number(source["etaMs"], "etaMs") }),
  };
}

function location(value: unknown, maxFileLength: number): TaskLocation {
  const source = object(value);
  const result = {
    file: nonempty(source["file"], "file", maxFileLength),
    ...(source["line"] === undefined ? {} : { line: integer(source["line"], "line") }),
    ...(source["column"] === undefined ? {} : { column: integer(source["column"], "column") }),
  };
  assertTaskLocation(result);
  return result;
}
