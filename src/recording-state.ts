import type { EventRecord } from "./event-decoder.js";
import type { LaquEvent, LaquSummaryEvent, LaquTaskEvent } from "./events.js";
import { isTerminalStatus } from "./task-status.js";
import type { LogRecord, TaskSummaryCounts } from "./task-store.js";

export const defaultMaxRecordingTasks = 1000;
export const defaultMaxRetainedBytes = 16_777_216;

export type RecordingFailedTask = Pick<
  LaquTaskEvent["task"],
  "id" | "title" | "parentId" | "message" | "detail" | "location"
>;

export interface RecordingInspectionReport {
  readonly recordingEnvironment?: LaquSummaryEvent["recordingEnvironment"];
  readonly schema: "laqu.inspect";
  readonly version: 1;
  readonly hasFinalSummary: boolean;
  readonly countsSource: "final-summary" | "retained-tasks";
  readonly tasks: LaquSummaryEvent["tasks"];
  readonly retainedTaskCount: number;
  readonly retainedTasksTruncated: boolean;
  readonly failedTasksTruncated: boolean;
  readonly failedTasks: readonly RecordingFailedTask[];
}

export interface RecordedTask {
  task: LaquTaskEvent["task"];
  createdAt: number;
  hasChildren: boolean;
}

interface RetainedTask extends RecordedTask {
  bytes: number;
  readonly order: number;
  indexed: boolean;
}

type RecordedChange = { kind: "task"; node: RecordedTask } | { kind: "log"; log: LogRecord };

interface RecordingOptions {
  maxTasks?: number;
  maxBytes?: number;
  onRecord?: (change: RecordedChange) => void;
  onTaskStructure?: (kind: "add" | "remove", node: RecordedTask) => void;
}

export class RecordingRetentionError extends Error {
  constructor(readonly byteLimit: number | undefined) {
    super("active task retention limit exceeded");
  }
}

export class RecordingState {
  readonly #tasks = new Map<string, RetainedTask>();
  readonly #children = new Map<string, Set<string>>();
  readonly #logs: { log: LogRecord; bytes: number }[] = [];
  readonly #terminal = new TerminalTasks();
  readonly #retainedCounts = {
    total: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  } satisfies TaskSummaryCounts;
  #summary: TaskSummaryCounts | undefined;
  #environment: LaquSummaryEvent["recordingEnvironment"];
  #bytes = 0;
  #sequence = 0;
  #insertionOrder = 0;
  #taskTreeRevision = 0;
  #createdAt = 0;
  #pruned = false;
  #prunedFailure = false;
  #prunedWorkflowStep = false;
  readonly #maxTasks: number;
  readonly #maxBytes: number;
  readonly #onRecord: RecordingOptions["onRecord"];
  readonly #onTaskStructure: RecordingOptions["onTaskStructure"];

  constructor({
    maxTasks = defaultMaxRecordingTasks,
    maxBytes = defaultMaxRetainedBytes,
    onRecord,
    onTaskStructure,
  }: RecordingOptions = {}) {
    this.#maxTasks = maxTasks;
    this.#maxBytes = maxBytes;
    this.#onRecord = onRecord;
    this.#onTaskStructure = onTaskStructure;
  }

  get hasFinalSummary(): boolean {
    return this.#summary !== undefined;
  }

  get retention() {
    return {
      tasks: this.#tasks.size,
      bytes: this.#bytes,
      maxTasks: this.#maxTasks,
      maxBytes: this.#maxBytes,
    };
  }
  get tasksTruncated(): boolean {
    return this.#pruned;
  }

  get workflowStepsTruncated(): boolean {
    return this.#prunedWorkflowStep;
  }

  get createdAt(): number {
    return this.#createdAt;
  }

  get taskTreeRevision(): number {
    return this.#taskTreeRevision;
  }

  tasks(): IterableIterator<RecordedTask> {
    return this.#tasks.values();
  }

  hasTask(id: string): boolean {
    return this.#tasks.has(id);
  }

  logs(): LogRecord[] {
    return this.#logs.map(({ log }) => log);
  }

  counts(): TaskSummaryCounts {
    return this.#summary ?? { ...this.#retainedCounts };
  }

  applyRecord(record: EventRecord): void {
    try {
      this.apply(record.event, record.bytes);
    } catch (error) {
      throw new Error(
        `line ${record.line}: ${error instanceof Error ? error.message : "invalid event state"}`,
        { cause: error },
      );
    }
  }

  apply(event: LaquEvent, bytes = Buffer.byteLength(JSON.stringify(event))): void {
    if (this.#summary !== undefined)
      throw new Error("events after the final summary are not supported; use one run per input");
    this.#createdAt = event.createdAt;
    if (event.type === "summary") {
      this.#environment = event.recordingEnvironment;
      this.#summary = { ...event.tasks };
      return;
    }
    if (event.type === "log") {
      if (this.#onRecord === undefined) return;
      const log = {
        message: event.message,
        createdAt: event.createdAt,
        sequence: ++this.#sequence,
      };
      this.#logs.push({ log, bytes });
      this.#bytes += bytes;
      this.#onRecord({ kind: "log", log });
      while (this.#logs.length > 200) this.#removeLog();
    } else {
      const node = this.#recordTask(event, bytes);
      this.#onRecord?.({ kind: "task", node });
    }

    while (this.#bytes > this.#maxBytes && this.#logs.length > 0) this.#removeLog();
    while (this.#tasks.size > this.#maxTasks || this.#bytes > this.#maxBytes) {
      const candidate = this.#terminal.take();
      if (candidate === undefined)
        throw new RecordingRetentionError(
          this.#bytes > this.#maxBytes ? this.#maxBytes : undefined,
        );
      const { id, parentId, status, workflowStep } = candidate.task;
      this.#tasks.delete(id);
      this.#retainedCounts.total--;
      if (isTerminalStatus(status)) this.#retainedCounts[status]--;
      this.#taskTreeRevision++;
      if (parentId !== undefined) {
        const children = this.#children.get(parentId);
        children?.delete(id);
        if (children?.size === 0) this.#children.delete(parentId);
      }
      this.#bytes -= candidate.bytes;
      this.#pruned = true;
      if (status === "failed") this.#prunedFailure = true;
      if (workflowStep !== undefined) this.#prunedWorkflowStep = true;
      this.#onTaskStructure?.("remove", candidate);
    }
  }

  inspect(): RecordingInspectionReport {
    const failedTasks: RecordingFailedTask[] = [];
    for (const { task } of this.#tasks.values()) {
      if (task.status !== "failed") continue;
      const { id, title, parentId, message, detail, location } = task;
      failedTasks.push({
        id,
        title,
        ...(parentId === undefined ? {} : { parentId }),
        ...(message === undefined ? {} : { message }),
        ...(detail === undefined ? {} : { detail }),
        ...(location === undefined ? {} : { location }),
      });
    }
    return {
      schema: "laqu.inspect",
      ...(this.#environment ? { recordingEnvironment: this.#environment } : {}),
      version: 1,
      hasFinalSummary: this.hasFinalSummary,
      countsSource: this.hasFinalSummary ? "final-summary" : "retained-tasks",
      tasks: this.counts(),
      retainedTaskCount: this.#tasks.size,
      retainedTasksTruncated: this.#pruned,
      failedTasksTruncated:
        this.#summary === undefined
          ? this.#prunedFailure
          : this.#summary.failed > failedTasks.length,
      failedTasks,
    };
  }

  #recordTask(event: LaquTaskEvent, bytes: number): RetainedTask {
    const source = event.task;
    const previous = this.#tasks.get(source.id);
    if (previous !== undefined && previous.task.parentId !== source.parentId)
      throw new Error("task parent changed within one run");
    if (previous !== undefined && previous.task.depth !== source.depth)
      throw new Error("task depth changed within one run");
    if (
      previous !== undefined &&
      (previous.task.workflowStep?.workflowKey !== source.workflowStep?.workflowKey ||
        previous.task.workflowStep?.stepId !== source.workflowStep?.stepId)
    )
      throw new Error("workflow step identity changed within one run");
    let hasChildren = previous?.hasChildren ?? false;
    // Updates keep the validated links. New and reinserted tasks can connect retained nodes.
    if (previous === undefined) {
      let parentId = source.parentId;
      if (parentId !== undefined) {
        const visited = new Set([source.id]);
        while (parentId !== undefined) {
          if (visited.has(parentId)) throw new Error("cyclic task hierarchy");
          visited.add(parentId);
          parentId = this.#tasks.get(parentId)?.task.parentId;
        }
      }
      const parent = source.parentId === undefined ? undefined : this.#tasks.get(source.parentId);
      if (parent !== undefined && source.depth !== parent.task.depth + 1)
        throw new Error("task depth does not match parent");
      for (const childId of this.#children.get(source.id) ?? []) {
        const node = this.#tasks.get(childId);
        if (node !== undefined) {
          if (node.task.depth !== source.depth + 1)
            throw new Error("task depth does not match children");
          hasChildren = true;
        }
      }
      if (parent !== undefined) parent.hasChildren = true;
    }

    this.#bytes += bytes - (previous?.bytes ?? 0);
    const previousStatus = previous?.task.status;
    if (previousStatus !== source.status) {
      if (previousStatus === undefined) this.#retainedCounts.total++;
      else if (previousStatus !== "pending") this.#retainedCounts[previousStatus]--;
      if (source.status !== "pending") this.#retainedCounts[source.status]++;
    }
    const node = previous ?? {
      task: source,
      bytes,
      createdAt: event.createdAt,
      hasChildren,
      indexed: false,
      order: this.#insertionOrder++,
    };
    node.task = source;
    node.bytes = bytes;
    node.createdAt = event.createdAt;
    node.hasChildren = hasChildren;
    if (previous === undefined) {
      this.#tasks.set(source.id, node);
      this.#taskTreeRevision++;
      if (source.parentId !== undefined) {
        let children = this.#children.get(source.parentId);
        if (children === undefined) {
          children = new Set();
          this.#children.set(source.parentId, children);
        }
        children.add(source.id);
      }
      this.#onTaskStructure?.("add", node);
    }
    this.#terminal.add(node);
    return node;
  }

  #removeLog(): void {
    const log = this.#logs.shift();
    if (log !== undefined) this.#bytes -= log.bytes;
  }
}

class TerminalTasks {
  // Order by insertion into the retained map, regardless of terminal transition order.
  readonly #heap: RetainedTask[] = [];

  add(node: RetainedTask): void {
    if (node.indexed || !isTerminalStatus(node.task.status)) return;
    node.indexed = true;
    let index = this.#heap.length;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (this.#heap[parent]!.order <= node.order) break;
      this.#heap[index] = this.#heap[parent]!;
      index = parent;
    }
    this.#heap[index] = node;
  }

  take(): RetainedTask | undefined {
    // A task can become active again. There is at most one slot per retained task.
    while (this.#heap.length > 0) {
      const first = this.#heap[0]!;
      const last = this.#heap.pop()!;
      first.indexed = false;
      if (this.#heap.length > 0) {
        let index = 0;
        for (let child = 1; child < this.#heap.length; child = index * 2 + 1) {
          const right = child + 1;
          if (right < this.#heap.length && this.#heap[right]!.order < this.#heap[child]!.order)
            child = right;
          if (last.order <= this.#heap[child]!.order) break;
          this.#heap[index] = this.#heap[child]!;
          index = child;
        }
        this.#heap[index] = last;
      }
      if (isTerminalStatus(first.task.status)) return first;
    }
    return undefined;
  }
}
