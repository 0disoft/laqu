import { ProgressTiming } from "./timing.js";
import { assertTaskLocation } from "./github-actions.js";
import { assertTaskFormatting } from "./format.js";
import type { ByteBase, TaskFormatters, TaskLocation, TaskOptions, TaskTiming } from "./types.js";

export type TaskStatus = "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled";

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

export interface TaskSnapshot {
  readonly location?: TaskLocation;
  readonly unit?: string;
  readonly byteBase?: ByteBase;
  readonly formatters?: TaskFormatters;
  readonly timing?: TaskTiming;
  readonly id: string;
  readonly parentId: string | undefined;
  readonly title: string;
  readonly status: TaskStatus;
  readonly progress: ProgressState;
  readonly aggregate: AggregateProgress;
  readonly aggregateFromChildren: boolean;
  readonly message: string | undefined;
  readonly detail: string | undefined;
  readonly weight: number;
  readonly depth: number;
  readonly children: readonly TaskSnapshot[];
  readonly updatedAt: number;
}

export interface RuntimeSnapshot {
  readonly tasks: readonly TaskSnapshot[];
  readonly logs: readonly LogRecord[];
  readonly summary: TaskSummaryCounts;
  readonly createdAt: number;
  readonly outputRecords?: readonly OutputRecord[];
  readonly outputOverflowed?: boolean;
  readonly removedTaskIds?: readonly string[];
}

export type OutputRecord =
  | { readonly kind: "task"; readonly task: TaskSnapshot; readonly createdAt: number }
  | { readonly kind: "log"; readonly log: LogRecord };

export interface TaskSummaryCounts {
  readonly total: number;
  readonly running: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly skipped: number;
}

export interface LogRecord {
  readonly message: string;
  readonly createdAt: number;
  readonly sequence: number;
}

interface TaskNode {
  location: TaskLocation | undefined;
  unit: string | undefined;
  byteBase: ByteBase | undefined;
  formatters: TaskFormatters | undefined;
  timing: ProgressTiming | undefined;
  id: string;
  parentId: string | undefined;
  title: string;
  status: TaskStatus;
  progress: ProgressState;
  message: string | undefined;
  detail: string | undefined;
  weight: number;
  depth: number;
  children: Set<string>;
  updatedAt: number;
  snapshottedTerminal: boolean;
  pruneCandidateQueued: boolean;
  prunedChildren: PrunedChildren | undefined;
}

interface WeightedProgress {
  weightedRatio: number;
  totalWeight: number;
  weightScale: number;
  overrun: boolean;
}

interface PrunedChildren extends WeightedProgress {
  count: number;
  mixed: boolean;
}

type TaskNodeUpdate = Partial<
  Pick<TaskNode, "title" | "status" | "progress" | "message" | "detail" | "weight">
>;

export class TaskStore {
  readonly #tasks = new Map<string, TaskNode>();
  readonly #activeScopes = new Set<string>();
  readonly #rootIds = new Set<string>();
  readonly #changedTaskIds = new Set<string>();
  readonly #removedTaskIds = new Set<string>();
  readonly #snapshotCache = new Map<string, TaskSnapshot>();
  readonly #logs: LogRecord[] = [];
  #logHead = 0;
  readonly #pendingTerminalSnapshots: string[] = [];
  readonly #pruneCandidates: string[] = [];
  readonly #maxLogs: number;
  readonly #maxTerminalTasks: number;
  readonly #recordOutput: boolean;
  readonly #trackTiming: boolean;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  #outputRecords: OutputRecord[] = [];
  #outputOverflowed = false;
  readonly #summaryCounts = {
    total: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };
  #nextId = 1;
  #nextLogSequence = 1;
  #retainedTerminalTasks = 0;
  #pruneCandidateHead = 0;

  constructor(
    options: {
      readonly maxLogs?: number | undefined;
      readonly maxTerminalTasks?: number | undefined;
      readonly recordOutput?: boolean | undefined;
      readonly trackTiming?: boolean;
      readonly now?: () => number;
      readonly wallNow?: () => number;
    } = {},
  ) {
    this.#maxLogs = validatedMaxRecords(options.maxLogs ?? 1_000, "maxLogs");
    this.#maxTerminalTasks = validatedMaxRecords(
      options.maxTerminalTasks ?? 1_000,
      "maxTerminalTasks",
    );
    this.#recordOutput = options.recordOutput ?? false;
    this.#trackTiming = options.trackTiming ?? false;
    this.#now = options.now ?? (() => performance.now());
    this.#wallNow = options.wallNow ?? (() => Date.now());
  }

  createTask(title: string, options: TaskOptions = {}, parentId?: string): string {
    assertString(title, "title");
    assertTaskOptions(options);
    const parent = parentId === undefined ? undefined : this.#requireOpenParent(parentId);
    const progress = progressFromOptions(options);
    const weight = validatedWeight(options.weight);
    const id = `task-${this.#nextId}`;
    this.#nextId += 1;
    const now = this.#wallNow();
    const node: TaskNode = {
      location: options.location === undefined ? undefined : { ...options.location },
      unit: options.unit,
      byteBase: options.unit === "bytes" ? (options.byteBase ?? 1000) : options.byteBase,
      formatters: options.formatters === undefined ? undefined : { ...options.formatters },
      timing: this.#trackTiming ? new ProgressTiming(progress, this.#now) : undefined,
      id,
      parentId,
      title,
      status: "running",
      progress,
      message: options.message,
      detail: options.detail,
      weight,
      depth: parent === undefined ? 0 : parent.depth + 1,
      children: new Set(),
      updatedAt: now,
      snapshottedTerminal: false,
      pruneCandidateQueued: false,
      prunedChildren: undefined,
    };
    this.#tasks.set(id, node);
    this.#summaryCounts.total += 1;
    this.#summaryCounts.running += 1;

    if (parentId === undefined) {
      this.#rootIds.add(id);
    } else if (parent !== undefined) {
      parent.children.add(id);
      parent.updatedAt = now;
    }

    this.#markChanged(node);
    this.#recordTaskOutput(node);

    return id;
  }

  update(id: string, update: TaskNodeUpdate): void {
    const node = this.#tasks.get(id);
    if (node === undefined) {
      throw new Error(`Unknown task id: ${id}`);
    }
    if (isTerminalStatus(node.status)) {
      return;
    }
    const previousStatus = node.status;
    applyUpdate(node, update, this.#wallNow());
    node.timing?.update(node.progress, isTerminalStatus(node.status));
    this.#markChanged(node);
    this.#recordStatusTransition(node.id, previousStatus, node.status);
  }

  forceTerminalUpdate(id: string, update: Pick<TaskNodeUpdate, "status" | "message">): void {
    const node = this.#tasks.get(id);
    if (node === undefined) {
      throw new Error(`Unknown task id: ${id}`);
    }
    const previousStatus = node.status;
    applyUpdate(node, update, this.#wallNow());
    node.timing?.update(node.progress, isTerminalStatus(node.status));
    this.#markChanged(node);
    this.#recordStatusTransition(node.id, previousStatus, node.status);
  }

  retainForScope(id: string): void {
    this.#requireNode(id);
    this.#activeScopes.add(id);
  }

  releaseScope(id: string): void {
    if (this.#activeScopes.delete(id)) {
      this.#enqueuePruneCandidate(this.#requireNode(id));
    }
  }

  getProgress(id: string): ProgressState {
    const node = this.#tasks.get(id);
    if (node === undefined) {
      throw new Error(`Unknown task id: ${id}`);
    }
    return node.progress;
  }

  addLog(message: string): void {
    assertString(message, "message");
    if (this.#maxLogs === 0) {
      this.#nextLogSequence += 1;
      return;
    }
    const log = { message, createdAt: this.#wallNow(), sequence: this.#nextLogSequence };
    this.#nextLogSequence += 1;
    if (this.#logs.length < this.#maxLogs) {
      this.#logs.push(log);
    } else {
      this.#logs[this.#logHead] = log;
      this.#logHead = (this.#logHead + 1) % this.#maxLogs;
    }
    if (this.#recordOutput) {
      this.#appendOutput({ kind: "log", log });
    }
  }

  needsOutputDrain(): boolean {
    return this.#outputRecords.length >= 1_024;
  }

  get outputOverflowed(): boolean {
    return this.#outputOverflowed;
  }

  snapshot(incrementalOutput = false): RuntimeSnapshot {
    if (this.#trackTiming) {
      for (const node of this.#tasks.values()) {
        if (!isTerminalStatus(node.status)) this.#markChanged(node);
      }
    }
    const incremental = incrementalOutput && this.#recordOutput;
    const snapshot = {
      tasks: incremental
        ? this.#snapshotTasks([...this.#changedTaskIds]).map((task) => ({ ...task, children: [] }))
        : this.#snapshotTasks(),
      logs: this.#snapshotLogs(),
      summary: { ...this.#summaryCounts },
      createdAt: this.#wallNow(),
      ...(incremental ? { removedTaskIds: [...this.#removedTaskIds] } : {}),
      ...(this.#recordOutput
        ? {
            outputRecords: this.#drainOutputRecords(),
            outputOverflowed: this.#outputOverflowed,
          }
        : {}),
    };
    this.#changedTaskIds.clear();
    this.#removedTaskIds.clear();
    this.#pruneTerminalTasks();
    this.#markTerminalTasksSnapshotted();
    return snapshot;
  }

  pruneWithoutOutput(): void {
    this.#markTerminalTasksSnapshotted();
    this.#pruneTerminalTasks();
  }

  retentionStats(): {
    readonly retainedTasks: number;
    readonly retainedTerminalTasks: number;
    readonly pendingTerminalSnapshots: number;
    readonly pendingPruneCandidates: number;
  } {
    return {
      retainedTasks: this.#tasks.size,
      retainedTerminalTasks: this.#retainedTerminalTasks,
      pendingTerminalSnapshots: this.#pendingTerminalSnapshots.length,
      pendingPruneCandidates: this.#pruneCandidates.length - this.#pruneCandidateHead,
    };
  }

  #snapshotLogs(): LogRecord[] {
    if (this.#logHead === 0) {
      return [...this.#logs];
    }
    const logs: LogRecord[] = [];
    for (let offset = 0; offset < this.#logs.length; offset += 1) {
      const log = this.#logs[(this.#logHead + offset) % this.#logs.length];
      if (log !== undefined) {
        logs.push(log);
      }
    }
    return logs;
  }

  #snapshotTasks(rootIds: readonly string[] = [...this.#rootIds]): readonly TaskSnapshot[] {
    const snapshots = this.#snapshotCache;
    const stack: { readonly id: string; readonly depth: number; readonly visited: boolean }[] = [];

    for (let index = rootIds.length - 1; index >= 0; index -= 1) {
      const id = rootIds[index];
      if (id !== undefined) {
        stack.push({ id, depth: this.#requireNode(id).depth, visited: false });
      }
    }

    while (stack.length > 0) {
      const item = stack.pop();
      if (item === undefined) {
        continue;
      }
      if (snapshots.has(item.id)) {
        continue;
      }
      const node = this.#requireNode(item.id);
      if (!item.visited) {
        stack.push({ id: item.id, depth: item.depth, visited: true });
        const childIds = [...node.children];
        for (let index = childIds.length - 1; index >= 0; index -= 1) {
          const childId = childIds[index];
          if (childId !== undefined) {
            stack.push({ id: childId, depth: item.depth + 1, visited: false });
          }
        }
        continue;
      }

      const children = [...node.children].map((childId) => requireSnapshot(snapshots, childId));
      const aggregateFromChildren = children.length > 0 || node.prunedChildren !== undefined;
      snapshots.set(node.id, {
        ...(node.location === undefined ? {} : { location: node.location }),
        ...(node.unit === undefined ? {} : { unit: node.unit }),
        ...(node.byteBase === undefined ? {} : { byteBase: node.byteBase }),
        ...(node.formatters === undefined ? {} : { formatters: node.formatters }),
        id: node.id,
        parentId: node.parentId,
        title: node.title,
        status: node.status,
        progress: node.progress,
        aggregate: aggregateProgress(node.progress, children, node.prunedChildren),
        aggregateFromChildren,
        ...(node.timing === undefined ? {} : { timing: node.timing.read(aggregateFromChildren) }),
        message: node.message,
        detail: node.detail,
        weight: node.weight,
        depth: item.depth,
        children,
        updatedAt: node.updatedAt,
      });
    }

    return rootIds.map((id) => requireSnapshot(snapshots, id));
  }

  #markChanged(node: TaskNode): void {
    const path: string[] = [];
    let current: TaskNode | undefined = node;
    while (current !== undefined) {
      const hadSnapshot = this.#snapshotCache.delete(current.id);
      // This node's ancestors are already invalidated unless a snapshot was rebuilt.
      if (!hadSnapshot && this.#changedTaskIds.has(current.id)) break;
      path.push(current.id);
      current = current.parentId === undefined ? undefined : this.#tasks.get(current.parentId);
    }
    // Parents precede their changed descendants without scanning unrelated retained tasks.
    for (let index = path.length - 1; index >= 0; index -= 1) {
      const id = path[index];
      if (id !== undefined) this.#changedTaskIds.add(id);
    }
  }

  #requireNode(id: string): TaskNode {
    const node = this.#tasks.get(id);
    if (node === undefined) {
      throw new Error(`Unknown task id: ${id}`);
    }
    return node;
  }

  #requireOpenParent(id: string): TaskNode {
    const parent = this.#requireNode(id);
    if (isTerminalStatus(parent.status)) {
      throw new Error(`Cannot create child task under terminal task: ${id}`);
    }
    return parent;
  }

  #recordStatusTransition(id: string, previousStatus: TaskStatus, nextStatus: TaskStatus): void {
    if (previousStatus === nextStatus) {
      return;
    }
    decrementSummaryStatus(this.#summaryCounts, previousStatus);
    incrementSummaryStatus(this.#summaryCounts, nextStatus);
    if (!isTerminalStatus(previousStatus) && isTerminalStatus(nextStatus)) {
      this.#retainedTerminalTasks += 1;
      this.#pendingTerminalSnapshots.push(id);
    }
    this.#recordTaskOutput(this.#requireNode(id));
  }

  #recordTaskOutput(node: TaskNode): void {
    if (!this.#recordOutput || this.#outputOverflowed) {
      return;
    }
    const snapshot = this.#snapshotTasks([node.id])[0];
    if (snapshot !== undefined) {
      this.#appendOutput({
        kind: "task",
        task: { ...snapshot, children: [] },
        createdAt: this.#wallNow(),
      });
    }
  }

  #appendOutput(record: OutputRecord): void {
    if (this.#outputOverflowed) {
      return;
    }
    const maxPendingRecords = 4_096;
    if (this.#outputRecords.length >= maxPendingRecords) {
      const oldestRetainedLog = this.#logs[this.#logHead]?.sequence ?? Number.POSITIVE_INFINITY;
      this.#outputRecords = this.#outputRecords.filter(
        (entry) => entry.kind === "task" || entry.log.sequence >= oldestRetainedLog,
      );
    }
    if (this.#outputRecords.length >= maxPendingRecords) {
      this.#outputOverflowed = true;
      return;
    }
    this.#outputRecords.push(record);
  }

  #drainOutputRecords(): OutputRecord[] {
    const oldestRetainedLog = this.#logs[this.#logHead]?.sequence ?? Number.POSITIVE_INFINITY;
    const records = this.#outputRecords.filter(
      (entry) => entry.kind === "task" || entry.log.sequence >= oldestRetainedLog,
    );
    this.#outputRecords.length = 0;
    return records;
  }

  #pruneTerminalTasks(): void {
    while (this.#retainedTerminalTasks > this.#maxTerminalTasks) {
      const id = this.#pruneCandidates[this.#pruneCandidateHead];
      if (id === undefined) {
        break;
      }
      this.#pruneCandidateHead += 1;
      const node = this.#tasks.get(id);
      if (node === undefined) {
        continue;
      }
      node.pruneCandidateQueued = false;
      if (
        this.#activeScopes.has(id) ||
        !node.snapshottedTerminal ||
        !isTerminalStatus(node.status) ||
        node.children.size > 0
      ) {
        continue;
      }
      this.#removeTaskNode(node);
    }
    this.#compactPruneCandidates();
  }

  #markTerminalTasksSnapshotted(): void {
    for (const id of this.#pendingTerminalSnapshots) {
      const node = this.#tasks.get(id);
      if (node !== undefined && isTerminalStatus(node.status)) {
        node.snapshottedTerminal = true;
        this.#enqueuePruneCandidate(node);
      }
    }
    this.#pendingTerminalSnapshots.length = 0;
  }

  #enqueuePruneCandidate(node: TaskNode): void {
    if (
      node.pruneCandidateQueued ||
      !node.snapshottedTerminal ||
      !isTerminalStatus(node.status) ||
      node.children.size > 0
    ) {
      return;
    }
    node.pruneCandidateQueued = true;
    this.#pruneCandidates.push(node.id);
  }

  #removeTaskNode(node: TaskNode): void {
    this.#tasks.delete(node.id);
    this.#snapshotCache.delete(node.id);
    this.#changedTaskIds.delete(node.id);
    if (this.#recordOutput) this.#removedTaskIds.add(node.id);
    this.#retainedTerminalTasks -= 1;
    if (node.parentId === undefined) {
      this.#rootIds.delete(node.id);
      return;
    }
    const parent = this.#tasks.get(node.parentId);
    if (parent !== undefined) {
      const aggregate = aggregateProgress(node.progress, [], node.prunedChildren);
      const pruned = (parent.prunedChildren ??= {
        count: 0,
        weightedRatio: 0,
        totalWeight: 0,
        weightScale: 0,
        mixed: false,
        overrun: false,
      });
      pruned.count += 1;
      if (node.weight > 0) {
        if (aggregate.kind === "ratio") {
          addWeightedProgress(pruned, aggregate, node.weight);
        } else {
          pruned.mixed = true;
        }
      }
      parent.children.delete(node.id);
      this.#markChanged(parent);
      this.#enqueuePruneCandidate(parent);
    }
  }

  #compactPruneCandidates(): void {
    if (this.#pruneCandidateHead === this.#pruneCandidates.length) {
      this.#pruneCandidates.length = 0;
      this.#pruneCandidateHead = 0;
      return;
    }
    if (
      this.#pruneCandidateHead >= 1_024 &&
      this.#pruneCandidateHead * 2 >= this.#pruneCandidates.length
    ) {
      this.#pruneCandidates.splice(0, this.#pruneCandidateHead);
      this.#pruneCandidateHead = 0;
    }
  }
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
  const previousCurrent =
    previous.kind === "determinate" || previous.kind === "counter" ? previous.current : 0;
  const current = Math.max(0, previousCurrent + delta);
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

function progressFromOptions(options: TaskOptions): ProgressState {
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

function aggregateProgress(
  ownProgress: ProgressState,
  children: readonly TaskSnapshot[],
  pruned: PrunedChildren | undefined = undefined,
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

function isTerminalStatus(status: TaskStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "skipped" || status === "cancelled"
  );
}

function incrementSummaryStatus(
  counts: {
    running: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    skipped: number;
  },
  status: TaskStatus,
): void {
  switch (status) {
    case "running":
      counts.running += 1;
      return;
    case "succeeded":
      counts.succeeded += 1;
      return;
    case "failed":
      counts.failed += 1;
      return;
    case "cancelled":
      counts.cancelled += 1;
      return;
    case "skipped":
      counts.skipped += 1;
      return;
    case "pending":
      return;
  }
}

function decrementSummaryStatus(
  counts: {
    running: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    skipped: number;
  },
  status: TaskStatus,
): void {
  switch (status) {
    case "running":
      counts.running -= 1;
      return;
    case "succeeded":
      counts.succeeded -= 1;
      return;
    case "failed":
      counts.failed -= 1;
      return;
    case "cancelled":
      counts.cancelled -= 1;
      return;
    case "skipped":
      counts.skipped -= 1;
      return;
    case "pending":
      return;
  }
}

function validatedWeight(weight: number | undefined): number {
  if (weight === undefined) {
    return 1;
  }
  assertFiniteNonNegative(weight, "weight");
  return weight;
}

function validatedMaxRecords(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a safe non-negative integer`);
  }
  return value;
}

export function validateTaskOptions(options: TaskOptions): void {
  assertTaskOptions(options);
  progressFromOptions(options);
  validatedWeight(options.weight);
}

function assertTaskOptions(options: TaskOptions): void {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("task options must be an object");
  }
  assertTaskFormatting(options);
  assertTaskLocation(options.location);
  if (options.message !== undefined) {
    assertString(options.message, "message");
  }
  if (options.detail !== undefined) {
    assertString(options.detail, "detail");
  }
  if (
    options.ratio !== undefined &&
    (options.total !== undefined || options.completed !== undefined)
  ) {
    throw new TypeError("task options must not mix ratio with total or completed progress");
  }
  if (options.signal !== undefined) {
    const signal = options.signal;
    if (
      typeof signal !== "object" ||
      signal === null ||
      typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" ||
      typeof signal.removeEventListener !== "function"
    ) {
      throw new TypeError("signal must be an AbortSignal-compatible object");
    }
  }
}

function assertString(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string`);
  }
}

function requireSnapshot(snapshots: ReadonlyMap<string, TaskSnapshot>, id: string): TaskSnapshot {
  const snapshot = snapshots.get(id);
  if (snapshot === undefined) {
    throw new Error(`Missing task snapshot: ${id}`);
  }
  return snapshot;
}

function applyUpdate(node: TaskNode, update: TaskNodeUpdate, now: number): void {
  const { title, status, progress, weight } = update;
  const hasMessage = Object.hasOwn(update, "message");
  const hasDetail = Object.hasOwn(update, "detail");
  const message = hasMessage ? update.message : undefined;
  const detail = hasDetail ? update.detail : undefined;

  // Reject the whole update before mutating fields or lifecycle bookkeeping.
  if (title !== undefined) {
    assertString(title, "title");
  }
  if (message !== undefined) {
    assertString(message, "message");
  }
  if (detail !== undefined) {
    assertString(detail, "detail");
  }
  const nextWeight = weight === undefined ? undefined : validatedWeight(weight);

  if (title !== undefined) {
    node.title = title;
  }
  if (status !== undefined) {
    node.status = status;
  }
  if (progress !== undefined) {
    node.progress = progress;
  }
  if (hasMessage) {
    node.message = message;
  }
  if (hasDetail) {
    node.detail = detail;
  }
  if (nextWeight !== undefined) {
    node.weight = nextWeight;
  }
  node.updatedAt = now;
}

function assertFiniteNonNegative(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number`);
  }
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}
