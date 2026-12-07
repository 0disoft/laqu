import type { EventRecord } from "./event-decoder.js";
import type { LaquEvent } from "./events.js";
import { RecordingState, type RecordedTask } from "./recording-state.js";
import type { OutputRecord, RuntimeSnapshot, TaskSnapshot } from "./task-store.js";

export class ViewState {
  readonly #recording: RecordingState;
  readonly #changedTasks: Map<string, RecordedTask> | undefined;
  #records: OutputRecord[] = [];
  #snapshotRevision: number | undefined;

  constructor({
    live = false,
    ...options
  }: { maxTasks?: number; maxBytes?: number; live?: boolean } = {}) {
    const changedTasks = live ? new Map<string, RecordedTask>() : undefined;
    this.#changedTasks = changedTasks;
    this.#recording = new RecordingState({
      ...options,
      onRecord: (change) => {
        if (changedTasks !== undefined) {
          if (change.kind === "task" && this.#snapshotRevision === this.#recording.taskTreeRevision)
            changedTasks.set(change.node.task.id, change.node);
          return;
        }
        this.#records.push(
          change.kind === "log"
            ? change
            : { kind: "task", task: taskSnapshot(change.node), createdAt: change.node.createdAt },
        );
      },
    });
  }

  get hasFinalSummary(): boolean {
    return this.#recording.hasFinalSummary;
  }

  applyRecord(record: EventRecord): void {
    this.#recording.applyRecord(record);
  }

  apply(event: LaquEvent, bytes?: number): void {
    this.#recording.apply(event, bytes);
  }

  takePlainRecords(): readonly OutputRecord[] | undefined {
    // A link or eviction can affect rows without emitting a record for those rows.
    if (this.#snapshotRevision !== this.#recording.taskTreeRevision) return undefined;
    return this.#drainRecords();
  }

  snapshot(mode?: "live"): RuntimeSnapshot {
    const revision = this.#recording.taskTreeRevision;
    const changedTasks = this.#changedTasks;
    const live = mode === "live" && changedTasks !== undefined;
    const delta = live && this.#snapshotRevision === revision;
    const tasks = delta ? Array.from(changedTasks.values(), taskSnapshot) : this.#taskTree();
    changedTasks?.clear();
    // Only a live snapshot initializes the renderer's incremental rows.
    this.#snapshotRevision = live || changedTasks === undefined ? revision : undefined;
    return {
      tasks,
      logs: this.#recording.logs(),
      summary: this.#recording.counts(),
      createdAt: this.#recording.createdAt,
      ...(live ? { liveTasks: delta ? "changed" : "full" } : {}),
      outputRecords: this.#drainRecords(),
    };
  }

  #taskTree(): TaskSnapshot[] {
    const nodes = new Map(
      Array.from(this.#recording.tasks(), (node) => [node.task.id, taskSnapshot(node)]),
    );
    const tasks: TaskSnapshot[] = [];
    for (const task of nodes.values()) {
      const parent = task.parentId === undefined ? undefined : nodes.get(task.parentId);
      if (parent === undefined) tasks.push(task);
      else {
        parent.children.push(task);
        parent.aggregateFromChildren = true;
      }
    }
    return tasks;
  }

  #drainRecords(): OutputRecord[] {
    const records = this.#records;
    this.#records = [];
    return records;
  }

  summaryText(snapshot: RuntimeSnapshot): string[] {
    const counts = snapshot.summary;
    const text = `${this.hasFinalSummary ? "Recorded summary" : "No final summary; retained task counts"}: ${counts.total} total · ${counts.running} running · ${counts.succeeded} succeeded · ${counts.failed} failed · ${counts.cancelled} cancelled · ${counts.skipped} skipped`;
    return [
      text,
      ...(this.#recording.tasksTruncated
        ? ["Older completed rows were omitted to stay within viewer retention limits."]
        : []),
    ];
  }
}

function taskSnapshot({ task, createdAt, hasChildren }: RecordedTask) {
  return {
    id: task.id,
    parentId: task.parentId,
    title: task.title,
    status: task.status,
    progress: task.ownProgress,
    aggregate: task.progress,
    aggregateFromChildren: hasChildren,
    message: task.message,
    detail: task.detail,
    weight: 1,
    depth: task.depth,
    children: [] as TaskSnapshot[],
    updatedAt: createdAt,
    ...(task.timing === undefined ? {} : { timing: task.timing }),
    ...(task.unit === undefined ? {} : { unit: task.unit }),
    ...(task.byteBase === undefined ? {} : { byteBase: task.byteBase }),
    ...(task.location === undefined ? {} : { location: task.location }),
  };
}
