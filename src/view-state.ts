import type { LaquEvent } from "./events.js";
import type {
  LogRecord,
  OutputRecord,
  RuntimeSnapshot,
  TaskSnapshot,
  TaskSummaryCounts,
} from "./task-store.js";

export class ViewState {
  readonly #tasks = new Map<string, { task: TaskSnapshot; bytes: number }>();
  readonly #children = new Map<string, Set<string>>();
  readonly #logs: { log: LogRecord; bytes: number }[] = [];
  #records: OutputRecord[] = [];
  #summary: TaskSummaryCounts | undefined;
  #bytes = 0;
  #sequence = 0;
  #createdAt = 0;
  #pruned = false;

  constructor(
    private readonly maxTasks = 1000,
    private readonly maxBytes = 16_777_216,
  ) {}

  apply(event: LaquEvent, bytes = Buffer.byteLength(JSON.stringify(event))): void {
    if (this.#summary !== undefined)
      throw new Error("events after the final summary are not supported; use one run per input");
    this.#createdAt = event.createdAt;
    if (event.type === "summary") {
      this.#summary = { ...event.tasks };
      return;
    }
    if (event.type === "log") {
      const log = {
        message: event.message,
        createdAt: event.createdAt,
        sequence: ++this.#sequence,
      };
      this.#logs.push({ log, bytes });
      this.#bytes += bytes;
      this.#records.push({ kind: "log", log });
      while (this.#logs.length > 200) this.#removeLog();
    } else {
      const source = event.task;
      const previous = this.#tasks.get(source.id);
      if (previous !== undefined && previous.task.parentId !== source.parentId)
        throw new Error("task parent changed within one run");
      if (previous !== undefined && previous.task.depth !== source.depth)
        throw new Error("task depth changed within one run");
      const visited = new Set([source.id]);
      let parentId = source.parentId;
      while (parentId !== undefined) {
        if (visited.has(parentId)) throw new Error("cyclic task hierarchy");
        visited.add(parentId);
        parentId = this.#tasks.get(parentId)?.task.parentId;
      }
      const parent = source.parentId === undefined ? undefined : this.#tasks.get(source.parentId);
      if (parent !== undefined && source.depth !== parent.task.depth + 1)
        throw new Error("task depth does not match parent");
      let hasChildren = previous?.task.aggregateFromChildren ?? false;
      for (const childId of this.#children.get(source.id) ?? []) {
        const node = this.#tasks.get(childId);
        if (node !== undefined) {
          if (node.task.depth !== source.depth + 1)
            throw new Error("task depth does not match children");
          hasChildren = true;
        }
      }
      const task: TaskSnapshot = {
        id: source.id,
        parentId: source.parentId,
        title: source.title,
        status: source.status,
        progress: source.ownProgress,
        aggregate: source.progress,
        aggregateFromChildren: hasChildren,
        message: source.message,
        detail: source.detail,
        weight: 1,
        depth: source.depth,
        children: [],
        updatedAt: event.createdAt,
        ...(source.timing === undefined ? {} : { timing: source.timing }),
        ...(source.unit === undefined ? {} : { unit: source.unit }),
        ...(source.byteBase === undefined ? {} : { byteBase: source.byteBase }),
        ...(source.location === undefined ? {} : { location: source.location }),
      };
      this.#tasks.set(source.id, { task, bytes });
      if (source.parentId !== undefined) {
        let children = this.#children.get(source.parentId);
        if (children === undefined) {
          children = new Set();
          this.#children.set(source.parentId, children);
        }
        children.add(source.id);
      }
      this.#bytes += bytes - (previous?.bytes ?? 0);
      if (parent !== undefined) parent.task = { ...parent.task, aggregateFromChildren: true };
      this.#records.push({ kind: "task", task, createdAt: event.createdAt });
    }
    while (this.#bytes > this.maxBytes && this.#logs.length > 0) this.#removeLog();
    while (this.#tasks.size > this.maxTasks || this.#bytes > this.maxBytes) {
      const candidate = [...this.#tasks].find(
        ([, node]) => node.task.status !== "running" && node.task.status !== "pending",
      );
      if (candidate === undefined)
        throw new Error(
          "active task retention limit exceeded; increase --max-tasks or reduce input payload size",
        );
      this.#tasks.delete(candidate[0]);
      const parentId = candidate[1].task.parentId;
      if (parentId !== undefined) {
        const children = this.#children.get(parentId);
        children?.delete(candidate[0]);
        if (children?.size === 0) this.#children.delete(parentId);
      }
      this.#bytes -= candidate[1].bytes;
      this.#pruned = true;
    }
  }

  snapshot(): RuntimeSnapshot {
    const nodes = new Map(
      [...this.#tasks].map(([id, node]) => [id, { ...node.task, children: [] as TaskSnapshot[] }]),
    );
    const tasks: TaskSnapshot[] = [];
    const counts = {
      total: nodes.size,
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    };
    for (const task of nodes.values()) {
      if (task.status !== "pending") counts[task.status === "running" ? "running" : task.status]++;
      const parent = task.parentId === undefined ? undefined : nodes.get(task.parentId);
      if (parent === undefined) tasks.push(task);
      else {
        parent.children.push(task);
        parent.aggregateFromChildren = true;
      }
    }
    const snapshot = {
      tasks,
      logs: this.#logs.map(({ log }) => log),
      summary: this.#summary ?? counts,
      createdAt: this.#createdAt,
      outputRecords: this.#records,
    };
    this.#records = [];
    return snapshot;
  }

  summaryText(snapshot: RuntimeSnapshot): string[] {
    const counts = snapshot.summary;
    const text = `${this.#summary === undefined ? "No final summary; retained task counts" : "Recorded summary"}: ${counts.total} total · ${counts.running} running · ${counts.succeeded} succeeded · ${counts.failed} failed · ${counts.cancelled} cancelled · ${counts.skipped} skipped`;
    return [
      text,
      ...(this.#pruned
        ? ["Older completed rows were omitted to stay within viewer retention limits."]
        : []),
    ];
  }

  #removeLog(): void {
    const log = this.#logs.shift();
    if (log !== undefined) this.#bytes -= log.bytes;
  }
}
