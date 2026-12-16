import type { ProgressState } from "./progress.js";
import type { RuntimeOptions, TaskTiming, TimingColumn } from "./types.js";

const windowMs = 5_000;
const minimumSampleMs = 250;

export function timingColumns(value: RuntimeOptions["timing"]): readonly TimingColumn[] {
  if (value === undefined || value === false) return [];
  if (value === true) return ["eta", "rate", "elapsed"];
  if (
    !Array.isArray(value) ||
    value.some((column) => !["eta", "rate", "elapsed"].includes(column))
  ) {
    throw new TypeError("timing must be a boolean or an array of eta, rate, elapsed columns");
  }
  return [...new Set(value)];
}

export class ProgressTiming {
  readonly #startedAt: number;
  #endedAt: number | undefined;
  #progress: ProgressState;
  #samples: { at: number; current: number }[] = [];

  constructor(
    progress: ProgressState,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.#startedAt = now();
    this.#progress = progress;
    this.#record(this.#startedAt, progress);
  }

  update(progress: ProgressState, terminal: boolean): void {
    if (this.#endedAt !== undefined) return;
    const now = this.now();
    const current = count(progress);
    const previous = count(this.#progress);
    if (
      progress.kind !== this.#progress.kind ||
      (current !== undefined && previous !== undefined && current < previous) ||
      (progress.kind === "determinate" &&
        this.#progress.kind === "determinate" &&
        progress.total !== this.#progress.total)
    )
      this.#samples = [];
    this.#record(now, progress);
    this.#progress = progress;
    if (terminal) this.#endedAt = now;
  }

  read(aggregateFromChildren: boolean): TaskTiming {
    const now = this.#endedAt ?? this.now();
    const elapsedMs = Math.max(0, now - this.#startedAt);
    const current = count(this.#progress);
    if (aggregateFromChildren || current === undefined) return { elapsedMs };
    const first = this.#samples[0];
    if (first === undefined) return { elapsedMs };
    const since = Math.max(first.at, now - windowMs);
    let baseline = first.current;
    for (let index = 1; index < this.#samples.length; index++) {
      const sample = this.#samples[index]!;
      const previous = this.#samples[index - 1]!;
      if (sample.at <= since) baseline = sample.current;
      else {
        // Interpolate the window boundary between sparse progress observations;
        // after the last observation the count stays flat, so idle time lowers rate.
        if (previous.at < since)
          baseline =
            previous.current +
            (sample.current - previous.current) *
              ((since - previous.at) / (sample.at - previous.at));
        break;
      }
    }
    let rate: number | undefined;
    if (now - since >= minimumSampleMs) {
      rate = (current - baseline) / ((now - since) / 1_000);
    }
    if (rate === undefined || !Number.isFinite(rate) || rate < 0) return { elapsedMs };
    const remaining =
      this.#progress.kind === "determinate"
        ? Math.max(0, this.#progress.total - current)
        : undefined;
    const etaMs =
      this.#endedAt === undefined && rate > 0 && remaining !== undefined
        ? (remaining / rate) * 1_000
        : undefined;
    return {
      elapsedMs,
      ratePerSecond: rate,
      ...(etaMs === undefined || !Number.isFinite(etaMs) ? {} : { etaMs }),
    };
  }

  #record(now: number, progress: ProgressState): void {
    const current = count(progress);
    if (current === undefined) return;
    const last = this.#samples.at(-1);
    // Keep the baseline and coalesce bursts into 100 ms buckets (at most 64 points).
    if (
      this.#samples.length > 1 &&
      last !== undefined &&
      Math.floor(last.at / 100) === Math.floor(now / 100)
    ) {
      this.#samples[this.#samples.length - 1] = { at: now, current };
    } else this.#samples.push({ at: now, current });
    while (this.#samples.length > 64 || (this.#samples[1]?.at ?? now) < now - windowMs)
      this.#samples.shift();
  }
}

function count(progress: ProgressState): number | undefined {
  return progress.kind === "determinate" || progress.kind === "counter"
    ? progress.current
    : undefined;
}

export function formatDuration(milliseconds: number, roundUp = false): string {
  const seconds = roundUp ? Math.ceil(milliseconds / 1_000) : Math.floor(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600)
    return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
  if (seconds < 86_400)
    return `${Math.floor(seconds / 3_600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
  return `${Math.floor(seconds / 86_400)}d${Math.floor(seconds / 3_600) % 24}h`;
}

export function timingValue(timing: TaskTiming | undefined, column: TimingColumn): string {
  if (timing === undefined) return "--";
  if (column === "elapsed") return formatDuration(timing.elapsedMs);
  if (column === "eta")
    return timing.etaMs === undefined ? "--" : formatDuration(timing.etaMs, true);
  if (timing.ratePerSecond === undefined) return "--";
  const rate = timing.ratePerSecond;
  return `${rate >= 1_000_000 ? rate.toExponential(1) : rate >= 100 ? rate.toFixed(0) : rate.toFixed(1)}/s`;
}
