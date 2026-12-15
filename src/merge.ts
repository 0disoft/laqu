import { createHash } from "node:crypto";
import { Verifier, readEventRecords, type Source } from "./verify.js";
import {
  sealScope,
  canonical,
  outcome,
  type JournalEvent,
  type Manifest,
  type TaskData,
} from "./journal.js";
import { prepareDependencies, WorkflowReadySteps } from "./workflow-dependencies.js";
interface Part {
  head: Extract<JournalEvent, { type: "run.started" }>;
  events: JournalEvent[];
  digest: string;
}
export async function mergeRecordings(inputs: Iterable<() => Source>) {
  const parts = new Map<string, Part>();
  let head: Part["head"] | undefined;
  for (const input of inputs) {
    const state = new Verifier();
    const events: JournalEvent[] = [];
    for await (const { event } of readEventRecords(input(), {}, state)) events.push(event);
    const start = events[0];
    if (start?.type !== "run.started" || state.integrity !== "verified")
      throw new Error("incomplete producer");
    head ??= start;
    if (
      start.runId !== head.runId ||
      canonical([...start.producers].sort()) !== canonical([...head.producers].sort()) ||
      canonical(start.environment) !== canonical(head.environment)
    )
      throw new Error("inconsistent producer manifest or environment");
    const old = parts.get(start.producerId);
    if (old && old.digest !== state.digest) throw new Error("conflicting producer sequence");
    parts.set(start.producerId, { head: start, events, digest: state.digest });
  }
  if (!head || parts.size !== head.producers.length) throw new Error("missing producer");
  const ids = [...parts.keys()].sort();
  const graph = prepareDependencies(
    ids.map((id) => {
      const causes = parts.get(id)!.head.causes ?? [];
      for (const ref of causes)
        if (ref.sequence > parts.get(ref.producerId)!.events.length)
          throw new Error("missing causal event");
      return { id, dependsOn: [...new Set(causes.map((ref) => ref.producerId))] };
    }),
  );
  const ready = graph && new WorkflowReadySteps(graph);
  const hash = createHash("sha256");
  const output: JournalEvent[] = [];
  const producerId = JSON.stringify(ids);
  let offset = 0;
  let occurrence = 0;
  const totals = { total: 0, running: 0, failed: 0, succeeded: 0, cancelled: 0, skipped: 0 };
  const add = (
    event: JournalEvent,
    origin?: {
      producerId: string;
      sequence: number;
      elapsedMs: number;
      digest: string;
      causes?: Manifest["causes"];
    },
  ) => {
    const record = {
      ...event,
      ...(origin && { origin }),
      producerId,
      sequence: output.length + 1,
      elapsedMs: offset + event.elapsedMs,
    };
    sealScope(hash, record);
    output.push(record);
    hash.update(canonical(record));
  };
  add({ ...head, elapsedMs: 0, producers: [producerId], causes: [] });
  for (let n = 0; n < ids.length; n++) {
    const index = ready ? ready.take()! : n;
    const part = parts.get(ids[index]!)!;
    const names = new Map<string, string>();
    const plans = new Map<number, number>();
    const task = (t: TaskData): TaskData => ({
      ...t,
      id: names.get(t.id)!,
      ...(t.parentId && { parentId: names.get(t.parentId)! }),
      ...(t.workflowStep && {
        workflowStep: { ...t.workflowStep, planSequence: plans.get(t.workflowStep.planSequence!)! },
      }),
    });
    for (const e of part.events) {
      const origin = {
        producerId: e.producerId,
        sequence: e.sequence,
        elapsedMs: e.elapsedMs,
        digest: part.digest,
        causes: part.head.causes,
      };
      switch (e.type) {
        case "run.started":
          break;
        case "run.finished":
          for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += e.tasks[k];
          offset += e.elapsedMs;
          break;
        case "workflow.declared":
          plans.set(e.sequence, output.length + 1);
          add({ ...e, workflowPath: [e.producerId, ...e.workflowPath] }, origin);
          break;
        case "task.started":
          names.set(e.task.id, "task-" + ++occurrence);
          add(
            {
              ...e,
              task: task(e.task),
              occurrenceId: occurrence,
              ...(e.planSequence && { planSequence: plans.get(e.planSequence)! }),
            },
            origin,
          );
          break;
        case "task.finished":
          add({ ...e, task: task(e.task) }, origin);
          break;
        case "task.updated":
        case "attempt.started":
        case "attempt.finished":
          add({ ...e, id: names.get(e.id)! }, origin);
          break;
        case "log.recorded":
          add(e, origin);
          break;
        case "legacy.snapshot":
          throw new Error("legacy input");
      }
    }
    ready?.release(index);
  }
  add({
    schema: "laqu.event",
    version: 2,
    type: "run.finished",
    sequence: 0,
    runId: head.runId,
    producerId,
    createdAt: output.at(-1)!.createdAt,
    elapsedMs: 0,
    tasks: totals,
    outcome: outcome(totals),
    eventCount: output.length + 1,
    contentDigest: hash.copy().digest("hex"),
  });
  const check = new Verifier();
  for (const event of output) check.apply(event);
  return output;
}
