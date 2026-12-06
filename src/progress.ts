import type { TaskOptions } from "./types.js";

export type ProgressState =
  | { readonly kind: "none" }
  | { readonly kind: "ratio"; readonly ratio: number; readonly overrun: boolean }
  | {
      readonly kind: "determinate";
      readonly current: number;
      readonly total: number;
      readonly ratio: number;
      readonly overrun: boolean;
    }
  | { readonly kind: "indeterminate" }
  | { readonly kind: "counter"; readonly current: number };

export type AggregateProgress =
  | { readonly kind: "none" }
  | { readonly kind: "ratio"; readonly ratio: number; readonly overrun: boolean }
  | { readonly kind: "mixed" };

interface WeightedProgress {
  weightedRatio: number;
  totalWeight: number;
  weightScale: number;
  overrun: boolean;
}

export interface PrunedProgress extends WeightedProgress {
  mixed: boolean;
}

interface WeightedChild {
  readonly weight: number;
  readonly aggregate: AggregateProgress;
}

export function currentProgressValue(progress: ProgressState): number {
  return progress.kind === "counter" || progress.kind === "determinate" ? progress.current : 0;
}

export function recordPrunedProgress(
  previous: PrunedProgress | undefined,
  progress: AggregateProgress,
  weight: number,
): PrunedProgress {
  const pruned = previous ?? {
    weightedRatio: 0,
    totalWeight: 0,
    weightScale: 0,
    mixed: false,
    overrun: false,
  };
  if (weight > 0) {
    if (progress.kind === "ratio") addWeightedProgress(pruned, progress, weight);
    else pruned.mixed = true;
  }
  return pruned;
}

export function setTotalProgress(total: number, current = 0): ProgressState {
  assertFiniteNonNegative(total, "total");
  assertFiniteNonNegative(current, "current");
  return determinate(current, total);
}

export function setCompletedProgress(current: number, previous: ProgressState): ProgressState {
  assertFiniteNonNegative(current, "current");
  if (previous.kind === "determinate") {
    return determinate(current, previous.total);
  }
  return { kind: "counter", current };
}

export function advanceProgress(delta: number, previous: ProgressState): ProgressState {
  if (!Number.isFinite(delta)) {
    throw new TypeError("delta must be finite");
  }
  const current = Math.max(0, currentProgressValue(previous) + delta);
  assertFiniteNonNegative(current, "advanced completed");
  return previous.kind === "determinate"
    ? determinate(current, previous.total)
    : { kind: "counter", current };
}

export function ratioProgress(ratio: number): ProgressState {
  if (!Number.isFinite(ratio)) {
    throw new TypeError("ratio must be finite");
  }
  return { kind: "ratio", ratio: clamp01(ratio), overrun: ratio > 1 };
}

export function progressFromOptions(options: TaskOptions): ProgressState {
  if (options.total !== undefined) {
    return setTotalProgress(options.total, options.completed ?? 0);
  }
  if (options.ratio !== undefined) {
    return ratioProgress(options.ratio);
  }
  if (options.completed !== undefined) {
    assertFiniteNonNegative(options.completed, "completed");
    return { kind: "counter", current: options.completed };
  }
  return { kind: "none" };
}

function determinate(current: number, total: number): ProgressState {
  const safeTotal = total === 0 ? 1 : total;
  return {
    kind: "determinate",
    current,
    total,
    ratio: clamp01(current / safeTotal),
    overrun: current > total,
  };
}

export function aggregateProgress(
  ownProgress: ProgressState,
  children: readonly WeightedChild[],
  pruned: PrunedProgress | undefined,
): AggregateProgress {
  if (children.length === 0 && pruned === undefined) {
    return aggregateFromProgress(ownProgress);
  }

  if (pruned?.mixed === true) {
    return { kind: "mixed" };
  }
  const combined: WeightedProgress = {
    weightedRatio: pruned?.weightedRatio ?? 0,
    totalWeight: pruned?.totalWeight ?? 0,
    weightScale: pruned?.weightScale ?? 0,
    overrun: pruned?.overrun ?? false,
  };

  for (const child of children) {
    if (child.weight === 0) {
      continue;
    }
    if (child.aggregate.kind === "mixed" || child.aggregate.kind === "none") {
      return { kind: "mixed" };
    }
    addWeightedProgress(combined, child.aggregate, child.weight);
  }

  if (combined.totalWeight === 0) {
    return { kind: "none" };
  }

  return {
    kind: "ratio",
    ratio: clamp01(combined.weightedRatio / combined.totalWeight),
    overrun: combined.overrun,
  };
}

function addWeightedProgress(
  combined: WeightedProgress,
  progress: Extract<AggregateProgress, { readonly kind: "ratio" }>,
  weight: number,
): void {
  // Normalize by the largest weight, including the retained contribution of pruned children.
  if (weight > combined.weightScale) {
    const scale = combined.weightScale / weight;
    combined.weightedRatio *= scale;
    combined.totalWeight *= scale;
    combined.weightScale = weight;
  }
  const normalizedWeight = weight / combined.weightScale;
  combined.weightedRatio += progress.ratio * normalizedWeight;
  combined.totalWeight += normalizedWeight;
  combined.overrun ||= progress.overrun;
}

function aggregateFromProgress(progress: ProgressState): AggregateProgress {
  switch (progress.kind) {
    case "determinate":
    case "ratio":
      return { kind: "ratio", ratio: progress.ratio, overrun: progress.overrun };
    case "counter":
    case "indeterminate":
      return { kind: "mixed" };
    case "none":
      return { kind: "none" };
  }
}

function assertFiniteNonNegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number`);
  }
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
