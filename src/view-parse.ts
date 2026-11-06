import type { LaquEvent, LaquEventOwnProgress, LaquEventProgress } from "./events.js";
import { LAQU_EVENT_SCHEMA, LAQU_EVENT_SCHEMA_VERSION } from "./events.js";
import { assertTaskLocation } from "./github-actions.js";
import type { TaskLocation, TaskTiming } from "./types.js";

export interface EventRecord {
  readonly event: LaquEvent;
  readonly bytes: number;
  readonly line: number;
}

export async function* readEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes = 1_048_576,
): AsyncGenerator<EventRecord> {
  let parts: Buffer[] = [];
  let size = 0;
  let line = 1;
  const decode = (): EventRecord | undefined => {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, size));
      return text.trim() === "" ? undefined : { event: parseEvent(text), bytes: size, line };
    } catch (error) {
      throw new Error(`line ${line}: ${error instanceof Error ? error.message : "invalid NDJSON"}`);
    }
  };
  for await (const chunk of source) {
    const bytes =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const part = bytes.subarray(start, end);
      if (size + part.length > maxLineBytes)
        throw new Error(`line ${line}: record exceeds ${maxLineBytes} bytes`);
      parts.push(part);
      size += part.length;
      if (newline < 0) break;
      const record = decode();
      parts = [];
      size = 0;
      line++;
      if (record !== undefined) yield record;
      start = newline + 1;
    }
  }
  if (size > 0) {
    const record = decode();
    if (record !== undefined) yield record;
  }
}

export function parseEvent(text: string, viewerLimits = true): LaquEvent {
  const textLimit = viewerLimits ? 65_536 : Infinity;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("invalid JSON");
  }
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
      message: string(event["message"], "message", viewerLimits ? 1_048_576 : Infinity),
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
    return { ...base, type: "summary", tasks };
  }
  if (event["type"] !== "task") throw new Error("unsupported event type");
  const task = object(event["task"]);
  const status = task["status"];
  if (
    status !== "pending" &&
    status !== "running" &&
    status !== "succeeded" &&
    status !== "failed" &&
    status !== "cancelled" &&
    status !== "skipped"
  )
    throw new Error("invalid task status");
  const depth = integer(task["depth"], "depth");
  if (viewerLimits && depth > 256) throw new Error("task depth exceeds 256");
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
  return {
    ...base,
    type: "task",
    task: {
      id: nonempty(task["id"], "id", viewerLimits ? 1024 : Infinity),
      title: string(task["title"], "title", textLimit),
      status,
      depth,
      progress,
      ownProgress,
      ...(task["parentId"] === undefined
        ? {}
        : { parentId: nonempty(task["parentId"], "parentId", viewerLimits ? 1024 : Infinity) }),
      ...(task["message"] === undefined
        ? {}
        : { message: string(task["message"], "message", textLimit) }),
      ...(task["detail"] === undefined
        ? {}
        : { detail: string(task["detail"], "detail", textLimit) }),
      ...(task["unit"] === undefined
        ? {}
        : { unit: nonempty(task["unit"], "unit", viewerLimits ? 256 : Infinity) }),
      ...(byteBase === undefined ? {} : { byteBase }),
      ...(task["timing"] === undefined ? {} : { timing: timing(task["timing"]) }),
      ...(task["location"] === undefined
        ? {}
        : { location: location(task["location"], viewerLimits ? 4096 : Infinity) }),
    },
  };
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string, limit = 65_536): string {
  if (typeof value !== "string" || value.length > limit) throw new Error(`invalid ${field}`);
  return value;
}

function nonempty(value: unknown, field: string, limit: number): string {
  const result = string(value, field, limit);
  if (result.length === 0) throw new Error(`invalid ${field}`);
  return result;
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
