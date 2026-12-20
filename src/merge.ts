import { Verifier, readEventRecords, type Source } from "./verify.js";
import {
  canonical,
  causeFields,
  outcome,
  type JournalEvent,
  type Manifest,
  type TaskData,
} from "./journal.js";
import { prepareDependencies, WorkflowReadySteps } from "./workflow-dependencies.js";
interface Part {
  head: Extract<JournalEvent, { type: "run.started" }>;
  count: number;
  replay: () => Source;
  digest: string;
}
export async function mergeRecordings(inputs: Iterable<() => Source>) {
  const events: JournalEvent[] = [];
  for await (const event of merge(inputs, true)) events.push(event);
  return events;
}
export function mergeRecordingStreams(inputs: Iterable<() => Source>) {
  return merge(inputs, false);
}
async function* merge(
  inputs: Iterable<() => Source>,
  singleUse: boolean,
): AsyncGenerator<JournalEvent> {
  const parts = new Map<string, Part>();
  let head: Part["head"] | undefined;
  for (const input of inputs) {
    const state = new Verifier();
    let start: Part["head"] | undefined;
    const cache: string[] = [];
    for await (const { event } of readEventRecords(input(), {}, state, "native")) {
      if (event.type === "run.started") start = event;
      if (singleUse) cache.push(canonical(event));
    }
    if (start?.type !== "run.started" || state.integrity !== "verified")
      throw new Error("incomplete producer");
    head ??= start;
    if (
      start.runId !== head.runId ||
      canonical([...start.producers].sort()) !== canonical([...head.producers].sort()) ||
      canonical(start.recording) !== canonical(head.recording) ||
      canonical(start.environment) !== canonical(head.environment)
    )
      throw new Error("inconsistent producer manifest or environment");
    const old = parts.get(start.producerId);
    if (old && old.digest !== state.digest) throw new Error("conflicting producer sequence");
    parts.set(start.producerId, {
      head: start,
      count: state.sequence,
      replay: singleUse
        ? async function* () {
            yield* cache;
          }
        : input,
      digest: state.digest,
    });
  }
  if (!head || parts.size !== head.producers.length) throw new Error("missing producer");
  const ids = [...parts.keys()].sort();
  const graph = prepareDependencies(
    ids.map((id) => {
      const causes = parts.get(id)!.head.causes ?? [];
      for (const ref of causes)
        if (ref.sequence > parts.get(ref.producerId)!.count)
          throw new Error("missing causal event");
      return { id, dependsOn: [...new Set(causes.map((ref) => ref.producerId))] };
    }),
  );
  const ready = graph && new WorkflowReadySteps(graph);

  const check = new Verifier();
  let lastCreated = head.createdAt;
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
      sequence: check.sequence + 1,
      elapsedMs: offset + event.elapsedMs,
    };
    check.seal(record);
    check.apply(record);
    lastCreated = record.createdAt;
    // The verifier retains live tasks and plans, and producer events share their causes.
    return structuredClone(record);
  };
  for (let n = 0; n < ids.length; n++) {
    const index = ready ? ready.take()! : n;
    const part = parts.get(ids[index]!)!;
    const base = occurrence;
    function mapped(id: string) {
      const n = Number(id.slice(5));
      if (!Number.isSafeInteger(n) || id !== "task-" + n || n < 1 || n > occurrence - base)
        throw new Error("invalid producer task id");
      return "task-" + (base + n);
    }
    const plans = new Map<number, number>();
    const references = (t: Partial<TaskData>) => ({
      ...(t.id && { id: mapped(t.id) }),
      ...(t.parentId && { parentId: mapped(t.parentId) }),
      ...(t.workflowStep && {
        workflowStep: { ...t.workflowStep, planSequence: plans.get(t.workflowStep.planSequence!)! },
      }),
    });
    const causes = part.head.causes && causeFields(part.head.causes);
    const replay = new Verifier();
    for await (const { event: e } of readEventRecords(part.replay(), {}, replay, "native")) {
      const origin = {
        producerId: e.producerId,
        sequence: e.sequence,
        elapsedMs: e.elapsedMs,
        digest: part.digest,
        causes,
      };
      switch (e.type) {
        case "run.started":
          if (canonical(e) !== canonical(part.head))
            throw new Error("producer changed during merge");
          if (n === 0) {
            // Header-only runs have no inner event to mark their synthetic timeline.
            const onlyRunEvents = ids.every((id) => parts.get(id)?.count === 2);
            yield add(
              { ...part.head, elapsedMs: 0, producers: [producerId], causes: [] },
              onlyRunEvents ? origin : undefined,
            );
          }
          break;
        case "run.finished":
          for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += e.tasks[k];
          offset += e.elapsedMs;
          break;
        case "workflow.declared":
          plans.set(e.sequence, check.sequence + 1);
          yield add({ ...e, workflowPath: [e.producerId, ...e.workflowPath] }, origin);
          break;
        case "task.started":
          occurrence++;
          yield add(
            {
              ...e,
              task: { ...e.task, ...references(e.task) },
              occurrenceId: occurrence,
              ...(e.planSequence && { planSequence: plans.get(e.planSequence)! }),
            },
            origin,
          );
          break;
        case "task.finished":
          yield add({ ...e, task: { ...e.task, ...references(e.task) } }, origin);
          break;
        case "task.updated": {
          const changes = { ...e.changes };
          for (const field of e.removed) Reflect.deleteProperty(changes, field);
          yield add(
            { ...e, id: mapped(e.id), changes: { ...changes, ...references(changes) } },
            origin,
          );
          break;
        }
        case "attempt.started":
        case "attempt.finished":
          yield add({ ...e, id: mapped(e.id) }, origin);
          break;
        case "log.recorded":
          yield add(e, origin);
          break;
        case "legacy.snapshot":
          throw new Error("legacy input");
      }
    }
    if (replay.digest !== part.digest) throw new Error("producer changed during merge");
    ready?.release(index);
  }
  yield add({
    schema: "laqu.event",
    version: 2,
    type: "run.finished",
    sequence: 0,
    runId: head.runId,
    producerId,
    createdAt: lastCreated,
    elapsedMs: 0,
    tasks: totals,
    outcome: outcome(totals),
    eventCount: check.sequence + 1,
    contentDigest: check.digest,
  });
}
