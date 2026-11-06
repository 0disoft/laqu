import type { TaskSnapshot } from "./task-store.js";
import type { ByteBase, TaskOptions, TimingColumn } from "./types.js";
import { timingValue } from "./timing.js";
import { sanitizeText } from "./width.js";

export function assertTaskFormatting(options: TaskOptions): void {
  if (
    options.unit !== undefined &&
    (typeof options.unit !== "string" || options.unit.trim() === "")
  ) {
    throw new TypeError("unit must be a non-empty string");
  }
  if (options.byteBase !== undefined && options.byteBase !== 1000 && options.byteBase !== 1024) {
    throw new TypeError("byteBase must be 1000 or 1024");
  }
  if (options.formatters !== undefined) {
    if (
      typeof options.formatters !== "object" ||
      options.formatters === null ||
      Array.isArray(options.formatters)
    ) {
      throw new TypeError("formatters must be an object");
    }
    for (const field of ["count", "rate"] as const) {
      if (
        options.formatters[field] !== undefined &&
        typeof options.formatters[field] !== "function"
      ) {
        throw new TypeError(`formatters.${field} must be a function`);
      }
    }
  }
}

export function formatBytes(value: number, base: ByteBase = 1000): string {
  if (!Number.isFinite(value) || value < 0)
    throw new RangeError("bytes must be finite and non-negative");
  if (base !== 1000 && base !== 1024) throw new TypeError("byte base must be 1000 or 1024");
  const units =
    base === 1000
      ? ["B", "kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]
      : ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"];
  let scaled = value;
  let index = 0;
  while (scaled >= base && index < units.length - 1) {
    scaled /= base;
    index++;
  }
  // Promote values that round across a unit boundary, keeping labels consistent.
  if (Math.round(scaled * 10) / 10 >= base && index < units.length - 1) {
    scaled /= base;
    index++;
  }
  const number = scaled >= 1_000_000 ? scaled.toExponential(1) : String(Number(scaled.toFixed(1)));
  return `${number} ${units[index]}`;
}

export function formatCount(task: TaskSnapshot): string {
  if (
    task.aggregateFromChildren ||
    (task.progress.kind !== "counter" && task.progress.kind !== "determinate")
  )
    return "";
  const { current } = task.progress;
  const total = task.progress.kind === "determinate" ? task.progress.total : undefined;
  const context = {
    current,
    byteBase: task.byteBase ?? 1000,
    ...(total === undefined ? {} : { total }),
    ...(task.unit === undefined ? {} : { unit: task.unit }),
  } as const;
  const renderValue = (value: number) =>
    task.unit === "bytes" ? formatBytes(value, context.byteBase) : String(value);
  const fallback = `${renderValue(current)}${total === undefined ? "" : `${task.unit === undefined ? "/" : " / "}${renderValue(total)}`}${task.unit === undefined || task.unit === "bytes" ? "" : ` ${task.unit}`}`;
  return safeFormat(
    task.formatters?.count === undefined ? undefined : () => task.formatters!.count!(context),
    fallback,
  );
}

export function formatTiming(task: TaskSnapshot, column: TimingColumn): string {
  const rate = task.timing?.ratePerSecond;
  if (column !== "rate" || rate === undefined) return timingValue(task.timing, column);
  const context = {
    ratePerSecond: rate,
    byteBase: task.byteBase ?? 1000,
    ...(task.unit === undefined ? {} : { unit: task.unit }),
  } as const;
  const fallback =
    task.unit === "bytes"
      ? `${formatBytes(rate, context.byteBase)}/s`
      : task.unit === undefined
        ? timingValue(task.timing, column)
        : `${rate >= 1_000_000 ? rate.toExponential(1) : String(Number(rate.toFixed(1)))} ${task.unit}/s`;
  return safeFormat(
    task.formatters?.rate === undefined ? undefined : () => task.formatters!.rate!(context),
    fallback,
  );
}

function safeFormat(formatter: (() => string) | undefined, fallback: string): string {
  try {
    const formatted = formatter?.();
    return sanitizeText(typeof formatted === "string" ? formatted : fallback);
  } catch {
    return sanitizeText(fallback);
  }
}
