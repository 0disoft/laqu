import { createHash } from "node:crypto";
import {
  canonical,
  recordingOptions,
  sealScope,
  key,
  manifest,
  outcome,
  type TaskData,
  type JournalEvent,
  type Plan,
} from "./journal.js";
import {
  decodeEvent,
  decodeTask,
  string as textField,
  scanLines,
  defaultMaxEventLineBytes,
  type EventFieldLimits,
  type EventReaderOptions,
} from "./event-decoder.js";
import type { LaquEvent } from "./events.js";
import { environment, type RecordingEnvironment } from "./recording-environment.js";
import { prepareDependencies } from "./workflow-dependencies.js";
import { isTerminalStatus } from "./task-status.js";
function check(value: unknown, reason = "invalid event lifecycle"): asserts value {
  if (!value) throw new Error(reason);
}
export class Verifier {
  private hash = createHash("sha256");
  private counts = { total: 0, running: 0, failed: 0, succeeded: 0, skipped: 0, cancelled: 0 };
  private active = new Map<
    string,
    {
      task: TaskData;
      attempt: number;
      phase:
        | "idle"
        | "blocked"
        | "running"
        | Extract<JournalEvent, { type: "attempt.finished" }>["outcome"];
    }
  >();
  readonly plans = new Map<number, Plan>();
  private declarations = new Set<string>();
  // Pending steps retain prerequisites, running steps hold null, finished steps are removed.
  private progress = new Map<
    number,
    {
      remaining: Map<string, readonly string[] | null>;
      unsuccessful: Set<string>;
    }
  >();
  seal(record: JournalEvent) {
    sealScope(this.hash, record);
  }
  checkpoint() {
    return [...this.active.values()].map((s) => s.task);
  }
  get activeTasks() {
    return this.active.size;
  }
  runId = "";
  producerId = "";
  sequence = 0;
  elapsedMs = 0;
  startedAt = 0;
  legacy = false;
  closed = false;
  env?: RecordingEnvironment;
  recording?: ReturnType<typeof recordingOptions>;
  get integrity() {
    return this.legacy ? "legacy" : this.closed && !this.counts.running ? "verified" : "partial";
  }
  get digest() {
    return this.hash.copy().digest("hex");
  }
  apply(
    e: JournalEvent,
    limits: EventFieldLimits = {},
    mode: "all" | "analysis" | "native" = "all",
  ): LaquEvent | undefined {
    check(
      e?.schema === "laqu.event" && e.version === 2 && !this.closed,
      "invalid envelope or closed run",
    );
    check(e.sequence === this.sequence + 1, "expected sequence " + (this.sequence + 1));
    check(
      Number.isFinite(e.createdAt) &&
        e.createdAt >= 0 &&
        Number.isFinite(e.elapsedMs) &&
        e.elapsedMs >= this.elapsedMs,
      "invalid event clock",
    );
    check(
      !this.sequence
        ? e.type === "run.started"
        : e.runId === this.runId && e.producerId === this.producerId && e.type !== "run.started",
      "invalid run identity",
    );
    if (e.origin !== undefined) {
      const origin = e.origin;
      check(origin && typeof origin === "object", "invalid producer origin");
      key(origin.producerId);
      check(
        Number.isSafeInteger(origin.sequence) &&
          origin.sequence > 0 &&
          Number.isFinite(origin.elapsedMs) &&
          origin.elapsedMs >= 0 &&
          typeof origin.digest === "string" &&
          /^[a-f0-9]{64}$/u.test(origin.digest),
        "invalid producer origin",
      );
      if (origin.causes !== undefined) {
        check(Array.isArray(origin.causes), "invalid origin causes");
        for (const ref of origin.causes) {
          check(
            ref && Number.isSafeInteger(ref.sequence) && ref.sequence > 0,
            "invalid origin cause",
          );
          key(ref.producerId);
        }
      }
    }
    const base = { schema: e.schema, version: 1, createdAt: e.createdAt };
    const decode = (data: object) => decodeEvent({ ...base, ...data }, limits);
    let projected: LaquEvent | undefined;
    if (e.type === "run.started") {
      manifest({ ...e });
      const recording = e.recording === undefined ? undefined : recordingOptions(e.recording);
      const env = e.environment === undefined ? undefined : environment(e.environment);
      if (e.legacy !== undefined) check(e.legacy === true);
      if (recording !== undefined) this.recording = recording;
      this.startedAt = e.createdAt;
      this.runId = e.runId;
      this.producerId = e.producerId;
      if (env !== undefined) this.env = env;
      this.legacy = e.legacy === true;
    } else if (this.legacy) {
      check(e.type === "legacy.snapshot");
      projected = decodeEvent(e.event, limits);
    } else
      switch (e.type) {
        case "workflow.declared": {
          key(e.workflowKey);
          key(e.invocationKey);
          check(Array.isArray(e.workflowPath) && Array.isArray(e.steps));
          for (const segment of e.workflowPath) key(segment);
          const remaining = new Map<string, readonly string[] | null>();
          const plan = structuredClone(e);
          for (const s of plan.steps) {
            key(s.id);
            check(Array.isArray(s.dependsOn));
            remaining.set(s.id, s.dependsOn);
          }
          prepareDependencies(e.steps);
          const id = JSON.stringify([e.workflowKey, e.workflowPath, e.invocationKey]);
          check(!this.declarations.has(id), "duplicate invocation");
          this.declarations.add(id);
          this.plans.set(e.sequence, plan);
          if (remaining.size) this.progress.set(e.sequence, { remaining, unsuccessful: new Set() });
          break;
        }
        case "task.started": {
          if (mode === "native") decodeTask(e.task, limits, false);
          else projected = decode({ type: "task", task: e.task });
          check(
            e.occurrenceId === this.counts.total + 1 &&
              e.task.id === "task-" + e.occurrenceId &&
              e.task.status === "running",
            "invalid task creation",
          );
          const { parentId, depth } = e.task;
          if (parentId === undefined) check(depth === 0, "invalid root task depth");
          else {
            const parent = this.active.get(parentId);
            check(parent, "inactive task parent");
            check(depth === parent.task.depth + 1, "invalid child task depth");
          }
          const step = e.task.workflowStep;
          let blocked = false;
          if (step || e.planSequence !== undefined) {
            check(step && e.planSequence !== undefined && step.planSequence === e.planSequence);
            const plan = this.plans.get(e.planSequence);
            const progress = this.progress.get(e.planSequence);
            const remaining = progress?.remaining;
            const dependencies = remaining?.get(step.stepId);
            check(
              plan &&
                plan.workflowKey === step.workflowKey &&
                progress &&
                remaining &&
                dependencies &&
                (step.blockedBy === undefined || dependencies.includes(step.blockedBy)),
              "undeclared or repeated step",
            );
            check(!dependencies.some((id) => remaining.has(id)), "unfinished step dependency");
            const blocker = dependencies.find((id) => progress.unsuccessful.has(id));
            check(
              step.blockedBy === undefined || step.blockedBy === blocker,
              "incorrect blocking dependency",
            );
            blocked = blocker !== undefined;
            remaining.set(step.stepId, null);
          }
          this.active.set(e.task.id, {
            task: structuredClone(e.task),
            attempt: 0,
            phase: blocked ? "blocked" : "idle",
          });
          this.counts.total++;
          this.counts.running++;
          break;
        }
        case "task.updated":
        case "task.finished": {
          const id = e.type === "task.updated" ? e.id : e.task.id;
          const state = this.active.get(id);
          check(state, "inactive task");
          const task =
            e.type === "task.finished" ? e.task : { ...state.task, ...structuredClone(e.changes) };
          if (e.type === "task.updated") {
            check(Array.isArray(e.removed) && e.changes && typeof e.changes === "object");
            for (const k of e.removed) {
              check(typeof k === "string");
              Reflect.deleteProperty(task, k);
            }
            check(task.status === "running");
          } else {
            check(state.phase !== "running" && isTerminalStatus(task.status));
            if (e.scopeDigest !== undefined) {
              const copy = { ...e };
              delete copy.scopeDigest;
              sealScope(this.hash, copy);
              check(copy.scopeDigest === e.scopeDigest, "scope digest mismatch");
            }
            if (task.workflowStep) {
              const metrics = task.workflowStepMetrics;
              check(metrics?.attempts === state.attempt, "attempt count mismatch");
              if (state.attempt === 0)
                check(
                  metrics.executionMs === 0 && metrics.retryWaitMs === 0,
                  "execution or retry time without an attempt",
                );
              if (state.attempt === 1 && state.phase !== "failed")
                check(metrics.retryWaitMs === 0, "retry wait without a failed attempt");
              if (task.status === "skipped")
                check(state.attempt === 0, "skipped step cannot have attempts");
              if (task.status === "succeeded")
                check(
                  state.phase === "succeeded",
                  "successful step requires a successful final attempt",
                );
            }
          }
          for (const k of ["id", "parentId", "depth", "title", "workflowStep"] as const)
            check(
              state.task[k] === task[k] || canonical(state.task[k]) === canonical(task[k]),
              "changed task identity",
            );
          if (mode === "native") decodeTask(task, limits, false);
          else projected = decode({ type: "task", task });
          if (e.type === "task.finished") {
            const step = state.task.workflowStep;
            if (step?.planSequence !== undefined) {
              const progress = this.progress.get(step.planSequence);
              progress?.remaining.delete(step.stepId);
              if (progress?.remaining.size === 0) this.progress.delete(step.planSequence);
              else if (task.status !== "succeeded") progress?.unsuccessful.add(step.stepId);
            }
            this.active.delete(id);
            this.counts.running--;
            this.counts[task.status]++;
          } else state.task = task;
          break;
        }
        case "attempt.started":
        case "attempt.finished": {
          const state = this.active.get(e.id);
          check(state?.task.workflowStep && Number.isSafeInteger(e.attempt));
          if (e.type === "attempt.started") {
            check(state.phase !== "blocked", "blocked step cannot start an attempt");
            check(
              (state.phase === "idle" || state.phase === "failed") &&
                e.attempt === state.attempt + 1,
            );
            state.attempt++;
            state.phase = "running";
          } else {
            check(
              state.phase === "running" &&
                e.attempt === state.attempt &&
                ["succeeded", "failed", "cancelled"].includes(e.outcome),
            );
            state.phase = e.outcome;
          }
          break;
        }
        case "log.recorded":
          if (mode === "all") projected = decode({ type: "log", message: e.message });
          else textField(e.message, "message", limits.log ?? limits.text ?? Infinity);
          break;
        case "run.finished":
          check(
            e.eventCount === e.sequence &&
              e.outcome === outcome(this.counts) &&
              canonical(e.tasks) === canonical(this.counts),
            "summary mismatch",
          );
          check(e.contentDigest === this.digest, "digest mismatch");
          projected = decode({ type: "summary", tasks: e.tasks, recordingEnvironment: this.env });
          this.closed = true;
          break;
        default:
          throw new Error("unknown journal event");
      }
    if (e.type === "log.recorded" && Object.keys(e).length === 9) {
      this.hash.update(
        JSON.stringify({
          createdAt: e.createdAt,
          elapsedMs: e.elapsedMs,
          message: e.message,
          producerId: e.producerId,
          runId: e.runId,
          schema: e.schema,
          sequence: e.sequence,
          type: e.type,
          version: e.version,
        }) + "\n",
      );
    } else this.hash.update(canonical(e));
    this.sequence = e.sequence;
    this.elapsedMs = e.elapsedMs;
    return mode === "native" ? undefined : projected;
  }
}
export type Source = AsyncIterable<string | Uint8Array>;
export async function* readEventRecords(
  source: Source,
  options: EventReaderOptions = {},
  state = new Verifier(),
  mode: "all" | "analysis" | "native" = "all",
) {
  const { maxLineBytes = defaultMaxEventLineBytes, maxFieldChars, maxTaskDepth } = options;
  for (const n of [maxLineBytes - 1, maxFieldChars, maxTaskDepth])
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0))
      throw new Error("invalid record limit");
  for await (const { line, bytes, text } of scanLines(source, maxLineBytes)) {
    try {
      const event: JournalEvent = JSON.parse(text);
      const projection = state.apply(event, { text: maxFieldChars, depth: maxTaskDepth }, mode);
      yield { event, line, bytes, projection };
    } catch (error) {
      throw new Error(
        "line " +
          line +
          ": " +
          (error instanceof SyntaxError
            ? "invalid JSON"
            : error instanceof Error
              ? error.message
              : "invalid event"),
      );
    }
  }
}

export async function inspectIntegrity(
  source: Source,
  accept?: (event: JournalEvent) => Promise<void>,
) {
  const state = new Verifier();
  let sequence = 0;
  let failure: string | undefined;
  let gap: { from: number; to: number } | undefined;
  for await (const record of scanLines(source, defaultMaxEventLineBytes)) {
    let event: JournalEvent;
    try {
      event = JSON.parse(record.text);
      if (Number.isSafeInteger(event?.sequence) && event.sequence > sequence + 1)
        gap = { from: sequence + 1, to: event.sequence - 1 };
      state.apply(event);
    } catch (error) {
      failure =
        "line " +
        record.line +
        ": " +
        (error instanceof Error && !(error instanceof SyntaxError)
          ? error.message
          : "invalid event");
      break;
    }
    sequence = event.sequence;
    await accept?.(event);
  }
  return {
    integrity: gap ? "gap" : failure || !sequence ? "inconsistent" : state.integrity,
    sequence,
    gap,
    failure,
  };
}
