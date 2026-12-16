import {
  aggregateProgress,
  progressFromOptions,
  recordPrunedProgress,
  type AggregateProgress,
  type ProgressState,
  type PrunedProgress,
} from "./progress.js";
import { ProgressTiming } from "./timing.js";
import type { LaquWorkflowStepIdentity, LaquWorkflowStepMetrics } from "./events.js";
import { assertTaskLocation, locationFields } from "./task-location.js";
import { isTerminalStatus, type TaskStatus } from "./task-status.js";
import { assertTaskFormatting } from "./format.js";
import type { PendingOutputBudget } from "./output-budget.js";
import type { ByteBase, TaskFormatters, TaskLocation, TaskOptions, TaskTiming } from "./types.js";

export interface TaskSnapshot {
  readonly workflowStep?: LaquWorkflowStepIdentity;
  readonly workflowStepMetrics?: LaquWorkflowStepMetrics;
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
  readonly startedAt?: number;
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
  readonly liveTasks?: "full" | "changed" | "structure";
}

export type OutputRecord =
  | { readonly kind: "task"; readonly task: TaskSnapshot; readonly createdAt: number }
  | { readonly kind: "log"; readonly log: LogRecord };

interface PendingOutputRecord {
  readonly record: OutputRecord;
  readonly bytes: number;
}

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
  readonly workflowStep?: LaquWorkflowStepIdentity;
  readStepMetrics?: () => LaquWorkflowStepMetrics;
  workflowStepMetrics?: LaquWorkflowStepMetrics;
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
  readonly startedAt: number;
  updatedAt: number;
  snapshottedTerminal: boolean;
  pruneCandidateQueued: boolean;
  prunedChildren: PrunedProgress | undefined;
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
  journal?: import("./journal.js").Journal;
  readonly #recordLiveLogs: boolean;
  readonly #outputBudget: PendingOutputBudget | undefined;
  readonly #trackTiming: boolean;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  #outputRecords: PendingOutputRecord[] = [];
  #outputRecordBytes = 0;
  #outputOverflow: "records" | "bytes" | undefined;
  #taskStructureChanged = true;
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
      readonly recordLiveLogs?: boolean | undefined;
      readonly outputBudget?: PendingOutputBudget | undefined;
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
    this.#recordLiveLogs = options.recordLiveLogs ?? false;
    this.#outputBudget = options.outputBudget;
    this.#trackTiming = options.trackTiming ?? false;
    this.#now = options.now ?? (() => performance.now());
    this.#wallNow = options.wallNow ?? (() => Date.now());
  }

  createTask(
    title: string,
    options: TaskOptions = {},
    parentId?: string,
    workflowStep?: LaquWorkflowStepIdentity,
    readStepMetrics?: () => LaquWorkflowStepMetrics,
  ): string {
    assertString(title, "title");
    assertTaskOptions(options);
    const parent = parentId === undefined ? undefined : this.#requireOpenParent(parentId);
    const progress = progressFromOptions(options);
    const weight = validatedWeight(options.weight);
    const id = `task-${this.#nextId}`;
    this.#nextId += 1;
    const now = this.#wallNow();
    const node: TaskNode = {
      ...(workflowStep === undefined ? {} : { workflowStep }),
      ...(readStepMetrics === undefined ? {} : { readStepMetrics }),
      location: options.location === undefined ? undefined : locationFields(options.location),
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
      startedAt: now,
      updatedAt: now,
      snapshottedTerminal: false,
      pruneCandidateQueued: false,
      prunedChildren: undefined,
    };
    this.#tasks.set(id, node);
    this.#taskStructureChanged = true;
    this.#summaryCounts.total += 1;
    adjustSummaryStatus(this.#summaryCounts, node.status, 1);

    if (parentId === undefined) {
      this.#rootIds.add(id);
    } else if (parent !== undefined) {
      parent.children.add(id);
      parent.updatedAt = now;
    }

    this.#markChanged(node);
    this.#capture(node);
    this.#recordTaskOutput(node);

    return id;
  }

  update(id: string, update: TaskNodeUpdate): void {
    const node = this.#requireNode(id);
    if (!isTerminalStatus(node.status)) this.#updateNode(node, update);
  }

  forceTerminalUpdate(id: string, update: Pick<TaskNodeUpdate, "status" | "message">): void {
    this.#updateNode(this.#requireNode(id), update);
  }

  retainForScope(id: string): void {
    this.#requireNode(id);
    this.#activeScopes.add(id);
  }

  releaseScope(id: string): void {
    if (this.#activeScopes.delete(id)) {
      this.#capture(this.#requireNode(id));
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
    if (this.journal) {
      this.journal.emit({ type: "log.recorded", message });
      return;
    }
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
    if (this.#recordOutput || this.#recordLiveLogs) {
      this.#appendOutput({ kind: "log", log });
    }
  }

  needsOutputDrain(): boolean {
    return (
      this.journal?.drain === true ||
      this.#outputRecords.length >= 1_024 ||
      (this.#outputBudget !== undefined && this.#outputRecordBytes >= this.#outputBudget.limit / 2)
    );
  }

  get outputOverflowed(): boolean {
    return this.outputOverflow !== undefined;
  }

  get outputOverflow(): "records" | "bytes" | undefined {
    return this.journal?.overflow ?? this.#outputOverflow;
  }
  snapshot(mode: boolean | "live" = false): RuntimeSnapshot {
    if (this.#trackTiming && !this.journal) {
      for (const node of this.#tasks.values()) {
        if (!isTerminalStatus(node.status)) this.#markChanged(node);
      }
    }
    const liveTasks =
      mode === "live" ? (this.#taskStructureChanged ? "full" : "changed") : undefined;
    const incremental = mode === true && this.#recordOutput;
    const snapshot: RuntimeSnapshot = {
      tasks: this.journal
        ? []
        : incremental
          ? this.#snapshotTasks([...this.#changedTaskIds]).map((task) => ({
              ...task,
              children: [],
            }))
          : this.#snapshotTasks(liveTasks === "changed" ? [...this.#changedTaskIds] : undefined),
      logs: this.#snapshotLogs(),
      summary: { ...this.#summaryCounts },
      createdAt: this.#wallNow(),
      ...(incremental ? { removedTaskIds: [...this.#removedTaskIds] } : {}),
      ...(liveTasks === undefined ? {} : { liveTasks }),
      ...(this.#recordOutput
        ? {
            outputRecords: this.#drainOutputRecords(),
            outputOverflowed: this.outputOverflowed,
          }
        : this.#recordLiveLogs
          ? { outputOverflowed: this.outputOverflowed }
          : {}),
    };
    if (this.#recordLiveLogs) this.#clearOutputRecords();
    this.#changedTaskIds.clear();
    this.#removedTaskIds.clear();
    // Pruning below affects the following frame, just like the full snapshot path.
    this.#taskStructureChanged = mode !== "live";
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
          if (childId !== undefined && !snapshots.has(childId)) {
            stack.push({ id: childId, depth: item.depth + 1, visited: false });
          }
        }
        continue;
      }

      const children: TaskSnapshot[] = [];
      for (const childId of node.children) children.push(requireSnapshot(snapshots, childId));
      const aggregateFromChildren = children.length > 0 || node.prunedChildren !== undefined;
      snapshots.set(node.id, {
        ...(node.workflowStep === undefined ? {} : { workflowStep: node.workflowStep }),
        ...(node.workflowStepMetrics === undefined
          ? {}
          : { workflowStepMetrics: node.workflowStepMetrics }),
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
        startedAt: node.startedAt,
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

  #updateNode(node: TaskNode, update: TaskNodeUpdate): void {
    const previousStatus = node.status;
    applyUpdate(node, update, this.#wallNow());
    node.timing?.update(node.progress, isTerminalStatus(node.status));
    this.#markChanged(node);
    this.#recordStatusTransition(node, previousStatus);
    this.#capture(node, update);
  }

  #recordStatusTransition(node: TaskNode, previousStatus: TaskStatus): void {
    const { id, status: nextStatus } = node;
    if (previousStatus === nextStatus) {
      return;
    }
    adjustSummaryStatus(this.#summaryCounts, previousStatus, -1);
    adjustSummaryStatus(this.#summaryCounts, nextStatus, 1);
    if (!isTerminalStatus(previousStatus) && isTerminalStatus(nextStatus)) {
      if (node.readStepMetrics !== undefined) {
        // Capture an in-flight attempt or retry delay at cancellation, before callback cleanup.
        node.workflowStepMetrics = node.readStepMetrics();
        delete node.readStepMetrics;
      }
      this.#retainedTerminalTasks += 1;
      this.#pendingTerminalSnapshots.push(id);
    }
    this.#recordTaskOutput(node);
  }

  #capture(node: TaskNode, update?: TaskNodeUpdate) {
    if (
      this.journal &&
      update?.progress &&
      Object.keys(update).length === 1 &&
      !this.journal.shouldRecord(node.id, node.progress)
    )
      return;
    if (this.journal && !this.journal.overflow)
      this.journal.task(
        this.#snapshotTasks([node.id])[0]!,
        this.#activeScopes.has(node.id),
        update,
      );
  }
  #recordTaskOutput(node: TaskNode): void {
    if (!this.#recordOutput || this.outputOverflowed) {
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
    if (this.outputOverflowed) {
      return;
    }
    const maxPendingRecords = 4_096;
    if (this.#outputRecords.length >= maxPendingRecords) this.#discardExpiredOutputLogs();
    if (this.#outputRecords.length >= maxPendingRecords) {
      this.#outputOverflow = "records";
      this.#clearOutputRecords();
      return;
    }
    const bytes = this.#outputBudget === undefined ? 0 : outputRecordBytes(record);
    if (this.#outputBudget !== undefined && !this.#outputBudget.replace(0, bytes)) {
      this.#discardExpiredOutputLogs();
      if (!this.#outputBudget.replace(0, bytes)) {
        this.#outputOverflow = "bytes";
        this.#clearOutputRecords();
        return;
      }
    }
    this.#outputRecordBytes += bytes;
    this.#outputRecords.push({ record, bytes });
  }

  #drainOutputRecords(): OutputRecord[] {
    const oldestRetainedLog = this.#logs[this.#logHead]?.sequence ?? Number.POSITIVE_INFINITY;
    const records: OutputRecord[] = [];
    for (const { record } of this.#outputRecords) {
      if (record.kind === "task" || record.log.sequence >= oldestRetainedLog) records.push(record);
    }
    this.#clearOutputRecords();
    return records;
  }

  #discardExpiredOutputLogs(): void {
    const oldestRetainedLog = this.#logs[this.#logHead]?.sequence ?? Number.POSITIVE_INFINITY;
    this.#outputRecords = this.#outputRecords.filter(({ record, bytes }) => {
      if (record.kind === "task" || record.log.sequence >= oldestRetainedLog) return true;
      this.#outputRecordBytes -= bytes;
      this.#outputBudget?.release(bytes);
      return false;
    });
  }

  #clearOutputRecords(): void {
    this.#outputBudget?.release(this.#outputRecordBytes);
    this.#outputRecordBytes = 0;
    this.#outputRecords.length = 0;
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
    this.#taskStructureChanged = true;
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
      parent.prunedChildren = recordPrunedProgress(parent.prunedChildren, aggregate, node.weight);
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

function outputRecordBytes(record: OutputRecord): number {
  if (record.kind === "log") return Buffer.byteLength(record.log.message);
  const task = record.task;
  return (
    Buffer.byteLength(task.title) +
    Buffer.byteLength(task.message ?? "") +
    Buffer.byteLength(task.detail ?? "") +
    Buffer.byteLength(task.unit ?? "") +
    Buffer.byteLength(task.location?.file ?? "") +
    Buffer.byteLength(task.workflowStep?.workflowKey ?? "") +
    Buffer.byteLength(task.workflowStep?.stepId ?? "")
  );
}

function adjustSummaryStatus(
  counts: Record<Exclude<TaskStatus, "pending">, number>,
  status: TaskStatus,
  delta: 1 | -1,
): void {
  if (status !== "pending") counts[status] += delta;
}

function validatedWeight(weight: number | undefined): number {
  if (weight === undefined) {
    return 1;
  }
  if (!Number.isFinite(weight) || weight < 0) {
    throw new TypeError("weight must be a finite non-negative number");
  }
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
