import { createHash, randomUUID } from "node:crypto";
import { taskEvent, type LaquTaskEvent, type LaquSummaryEvent, type LaquEvent } from "./events.js";
import type { Frame } from "./renderer.js";
import type { TaskSnapshot, RuntimeSnapshot } from "./task-store.js";
import type { PendingOutputBudget } from "./output-budget.js";
import { isTerminalStatus } from "./task-status.js";
import type { RecordingEnvironment } from "./recording-environment.js";
export type TaskData = LaquTaskEvent["task"];
export type Counts = LaquSummaryEvent["tasks"];
export type Manifest = {
  runId: string;
  producerId: string;
  producers: readonly string[];
  causes?: readonly { producerId: string; sequence: number }[];
};
export type Plan = {
  workflowKey: string;
  workflowPath: readonly string[];
  invocationKey: string;
  steps: readonly { id: string; dependsOn: readonly string[] }[];
};
export type Envelope = {
  origin?: {
    producerId: string;
    sequence: number;
    elapsedMs: number;
    digest: string;
    causes?: Manifest["causes"];
  };
  schema: "laqu.event";
  version: 2;
  runId: string;
  producerId: string;
  sequence: number;
  createdAt: number;
  elapsedMs: number;
};
export type Payload =
  | {
      type: "run.started";
      producers: readonly string[];
      causes?: NonNullable<Manifest["causes"]>;
      environment?: RecordingEnvironment;
      legacy?: true;
      recording?: RecordingOptions;
    }
  | ({ type: "workflow.declared" } & Plan)
  | { type: "task.started"; task: TaskData; occurrenceId: number; planSequence?: number }
  | { type: "task.updated"; id: string; changes: Partial<TaskData>; removed: string[] }
  | { type: "task.finished"; task: TaskData; scopeDigest?: string }
  | { type: "attempt.started"; id: string; attempt: number }
  | {
      type: "attempt.finished";
      id: string;
      attempt: number;
      outcome: "succeeded" | "failed" | "cancelled";
    }
  | { type: "log.recorded"; message: string }
  | { type: "legacy.snapshot"; event: LaquEvent }
  | {
      type: "run.finished";
      tasks: Counts;
      outcome: ReturnType<typeof outcome>;
      eventCount: number;
      contentDigest: string;
    };
export type JournalEvent = Envelope & Payload;
export function outcome(c: Counts) {
  return c.running ? "incomplete" : c.failed ? "failed" : c.cancelled ? "cancelled" : "succeeded";
}
export function key(v: unknown): asserts v is string {
  if (typeof v !== "string" || !v.trim()) throw new Error("expected nonblank recording key");
}
export function causeFields(causes: NonNullable<Manifest["causes"]>) {
  return causes.map(({ producerId, sequence }) => ({ producerId, sequence }));
}
export function manifest(m: Manifest) {
  key(m.runId);
  key(m.producerId);
  if (
    !Array.isArray(m.producers) ||
    !m.producers.includes(m.producerId) ||
    new Set(m.producers).size !== m.producers.length
  )
    throw new Error("invalid producer manifest");
  for (const producer of m.producers) key(producer);
  if (m.causes !== undefined) {
    if (!Array.isArray(m.causes)) throw new Error("invalid causes");
    for (const ref of m.causes)
      if (
        !m.producers.includes(ref.producerId) ||
        ref.producerId === m.producerId ||
        !Number.isSafeInteger(ref.sequence) ||
        ref.sequence < 1
      )
        throw new Error("invalid causal reference");
  }
  return m;
}
function ordered(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(ordered);
  const object: Record<string, unknown> = Object.create(null);
  for (const k of Object.keys(value).sort()) object[k] = ordered(Reflect.get(value, k));
  return object;
}
export function canonical(value: unknown): string {
  return JSON.stringify(ordered(value)) + "\n";
}
export type RecordingOptions = {
  readonly detail: "full" | "balanced" | "lifecycle";
  readonly minIntervalMs?: number;
  readonly minRatioChange?: number;
};
export function recordingOptions(options: RecordingOptions) {
  const { detail, minIntervalMs = 100, minRatioChange = 0.01 } = options;
  if (
    !["full", "balanced", "lifecycle"].includes(detail) ||
    !Number.isFinite(minIntervalMs) ||
    minIntervalMs < 0 ||
    !Number.isFinite(minRatioChange) ||
    minRatioChange < 0 ||
    minRatioChange > 1
  )
    throw new Error("invalid recording options");
  return { detail, minIntervalMs, minRatioChange };
}
function meetsRatioChange(a: number, b: number, minimum: number) {
  const delta = Math.abs(a - b);
  if (minimum === 0) return true;
  if (delta === 0) return false;
  if (Math.abs(delta - minimum) > Number.EPSILON * Math.max(a, b, minimum)) return delta > minimum;

  // At a rounding boundary compare the decimal values written to the journal.
  // For example, 0.03 - 0.02 is slightly below 0.01 in binary.
  function decimal(value: number) {
    const [mantissa = "", exponent = "0"] = value.toString().split("e");
    const [whole = "", fraction = ""] = mantissa.split(".");
    return { digits: BigInt(whole + fraction), power: Number(exponent) - fraction.length };
  }
  const high = decimal(Math.max(a, b)),
    low = decimal(Math.min(a, b)),
    limit = decimal(minimum);
  const base = Math.min(high.power, low.power, limit.power);
  const scaled = (part: ReturnType<typeof decimal>) =>
    part.digits * 10n ** BigInt(part.power - base);
  return scaled(high) - scaled(low) >= scaled(limit);
}
export class Journal {
  private readonly policy: ReturnType<typeof recordingOptions>;
  private readonly last = new Map<string, number>();
  shouldRecord(id: string, p: TaskData["ownProgress"]) {
    const record = this.keepProgress(id, p);
    if (this.stats) {
      this.stats.progressUpdates++;
      if (!record) this.stats.skippedProgress++;
    }
    return record;
  }
  private keepProgress(id: string, p: TaskData["ownProgress"]) {
    if (this.policy.detail === "full") return true;
    if (this.policy.detail === "lifecycle") return false;
    const old = this.active.get(id)?.ownProgress;
    return (
      !old ||
      old.kind !== p.kind ||
      this.now() - (this.last.get(id) ?? this.start) >= this.policy.minIntervalMs ||
      ("ratio" in old &&
        "ratio" in p &&
        meetsRatioChange(old.ratio, p.ratio, this.policy.minRatioChange))
    );
  }
  private hash = createHash("sha256");
  private readonly logIdentity: string;
  private encoded: string[] = [];
  private hashed = 0;
  private commitHash(chunk?: string) {
    if (this.hashed < this.encoded.length)
      this.hash.update(
        !this.hashed && chunk !== undefined ? chunk : this.encoded.slice(this.hashed).join(""),
      );
    this.hashed = this.encoded.length;
  }
  private seq = 0;
  private bytes = 0;
  private start: number;
  private active = new Map<string, TaskData>();
  private plans = new Set<string>();
  private readonly ids: Manifest;
  overflow: "bytes" | "records" | undefined;
  get drain() {
    return this.encoded.length >= 1024 || (!!this.budget && this.bytes >= this.budget.limit / 2);
  }
  constructor(
    private now: () => number,
    private wall: () => number,
    private budget?: PendingOutputBudget,
    env?: RecordingEnvironment,
    ids?: Manifest,
    legacy = false,
    options: RecordingOptions = { detail: "full" },
    private stats?: import("./output-stats.js").OutputStats,
  ) {
    this.policy = recordingOptions(options);
    this.start = now();
    this.ids = manifest(
      structuredClone(ids ?? { runId: randomUUID(), producerId: "main", producers: ["main"] }),
    );
    this.logIdentity =
      ',"producerId":' +
      JSON.stringify(this.ids.producerId) +
      ',"runId":' +
      JSON.stringify(this.ids.runId) +
      ',"schema":"laqu.event","sequence":';
    this.emit({
      type: "run.started",
      producers: this.ids.producers,
      ...(this.policy.detail !== "full" && { recording: this.policy }),
      ...(this.ids.causes && { causes: causeFields(this.ids.causes) }),
      ...(env && { environment: env }),
      ...(legacy && { legacy: true }),
    });
  }
  emit(payload: Payload) {
    if (this.overflow) return;
    const { runId, producerId } = this.ids;
    if (payload.type === "log.recorded") {
      this.enqueue(
        payload.type,
        '{"createdAt":' +
          this.wall() +
          ',"elapsedMs":' +
          (this.now() - this.start) +
          ',"message":' +
          JSON.stringify(payload.message) +
          this.logIdentity +
          ++this.seq +
          ',"type":"log.recorded","version":2}\n',
      );
      return;
    }
    const event: JournalEvent = {
      schema: "laqu.event",
      version: 2,
      runId,
      producerId,
      sequence: ++this.seq,
      createdAt: this.wall(),
      elapsedMs: this.now() - this.start,
      ...payload,
    };
    if (event.type === "task.finished" && event.task.workflowStep) this.commitHash();
    sealScope(this.hash, event);
    if (event.type === "task.updated") {
      const { changes, createdAt, elapsedMs, id, removed, schema, sequence, type, version } = event;
      this.enqueue(
        payload.type,
        JSON.stringify({
          changes: ordered(changes),
          createdAt,
          elapsedMs,
          id,
          producerId,
          removed,
          runId,
          schema,
          sequence,
          type,
          version,
        }) + "\n",
      );
    } else this.enqueue(event.type, canonical(event));
  }
  private enqueue(type: Payload["type"], line: string) {
    const size = this.budget || this.stats ? Buffer.byteLength(line) : 0;
    if (this.encoded.length >= 4096) this.overflow = "records";
    else if (this.budget && !this.budget.replace(0, size)) this.overflow = "bytes";
    else {
      this.bytes += size;
      this.encoded.push(line);
      if (this.stats) {
        this.stats.recordedEvents++;
        this.stats.eventBytes[type] = (this.stats.eventBytes[type] ?? 0) + size;
        this.stats.peakPendingRecords = Math.max(
          this.stats.peakPendingRecords,
          this.encoded.length,
        );
      }
    }
  }
  declare(plan: Plan) {
    key(plan.workflowKey);
    key(plan.invocationKey);
    if (!Array.isArray(plan.workflowPath)) throw new Error("invalid workflow path");
    for (const segment of plan.workflowPath) key(segment);
    plan.steps.forEach((s) => key(s.id));
    const id = JSON.stringify([plan.workflowKey, plan.workflowPath, plan.invocationKey]);
    if (this.plans.has(id)) throw new Error("repeated workflow needs a distinct invocationKey");
    this.plans.add(id);
    this.emit({ type: "workflow.declared", ...structuredClone(plan) });
    return this.seq;
  }
  task(snapshot: TaskSnapshot, scoped: boolean, update?: object) {
    const task = taskEvent(snapshot).task;
    const { id } = task;
    const old = this.active.get(id);
    if (!old) {
      const planSequence = task.workflowStep?.planSequence;
      this.emit({
        type: "task.started",
        task,
        occurrenceId: Number(id.slice(5)),
        ...(planSequence !== undefined && { planSequence }),
      });
    } else if (isTerminalStatus(task.status)) {
      if (scoped) return;
      this.active.delete(id);
      this.last.delete(id);
      this.emit({ type: "task.finished", task });
      return;
    } else {
      const changes: Record<string, unknown> = {};
      const removed: string[] = [];
      for (const k of [
        "progress",
        "ownProgress",
        "timing",
        "message",
        "detail",
        "title",
      ] as const) {
        if (
          update &&
          k !== "progress" &&
          k !== "ownProgress" &&
          k !== "timing" &&
          !Object.hasOwn(update, k)
        )
          continue;
        const before = old[k],
          after = task[k];
        if (before === after) continue;
        if (after === undefined) removed.push(k);
        else if (
          typeof after !== "object" ||
          !before ||
          Object.keys(before).length !== Object.keys(after).length ||
          Object.entries(after).some(
            ([field, value]) => Reflect.get(Object(before), field) !== value,
          )
        )
          changes[k] = after;
      }
      if (!removed.length && !Object.keys(changes).length) return;
      this.emit({ type: "task.updated", id, changes, removed });
    }
    this.active.set(id, task);
    if (this.policy.detail === "balanced") this.last.set(id, this.now());
  }
  render(): Frame {
    this.budget?.release(this.bytes);
    this.bytes = 0;
    const ndjson = this.encoded.join("");
    this.commitHash(ndjson);
    const encoded = this.encoded;
    this.hashed = 0;
    this.encoded = [];
    return encoded.length ? { kind: "json", events: [], encoded, ndjson } : { kind: "none" };
  }
  finalize(snapshot: RuntimeSnapshot): Frame {
    this.commitHash();
    const tasks = snapshot.summary;
    this.emit({
      type: "run.finished",
      tasks,
      outcome: outcome(tasks),
      eventCount: this.seq + 1,
      contentDigest: this.hash.copy().digest("hex"),
    });
    if (this.overflow) throw new Error("recording output overflow");
    return this.render();
  }
}

export function sealScope(hash: import("node:crypto").Hash, event: JournalEvent) {
  if (event.type === "task.finished" && event.task.workflowStep) {
    delete event.scopeDigest;
    event.scopeDigest = hash.copy().update(canonical(event)).digest("hex");
  }
}
