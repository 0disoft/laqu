import { recordedMetrics } from "./event-decoder.js";
import { Verifier, readEventRecords, type Source } from "./verify.js";
import { prepareDependencies, WorkflowReadySteps } from "./workflow-dependencies.js";
import type { LaquWorkflowStepMetrics } from "./events.js";
import type { Plan } from "./journal.js";
export function longestPath({ steps }: Plan, metrics: Map<string, LaquWorkflowStepMetrics>) {
  const graph = prepareDependencies(steps);
  const ready = graph && new WorkflowReadySteps(graph);
  const totals: number[] = [];
  const previous = new Map<number, number>();
  let last: number | undefined;
  for (let n = 0; n < steps.length; n++) {
    const i = ready ? ready.take()! : n;
    const step = steps[i]!;
    const m = metrics.get(step.id);
    if (!m || m.queueWaitMs === undefined) return { complete: false as const };
    let before = 0;
    for (const j of graph?.prerequisites[i] ?? []) {
      if (!previous.has(i) || totals[j]! > before) {
        previous.set(i, j);
        before = totals[j]!;
      }
    }
    totals[i] = before + m.executionMs + m.retryWaitMs + m.queueWaitMs;
    if (last === undefined || totals[i]! > totals[last]!) last = i;
    ready?.release(i);
  }
  const durationMs = last === undefined ? 0 : totals[last]!;
  const path = [];
  while (last !== undefined) {
    const id = steps[last]!.id;
    path.push({ id, ...metrics.get(id)! });
    last = previous.get(last);
  }
  return { complete: true as const, durationMs, path: path.reverse() };
}
interface Group {
  metrics: Map<string, LaquWorkflowStepMetrics>;
  active: number;
  peak: number;
  start: number | undefined;
  last: number;
  area: number;
  queue: number;
  retry: number;
}
export function profileCollector() {
  const groups = new Map<number, Group>();
  function observe(e: import("./journal.js").JournalEvent) {
    if (e.type === "workflow.declared")
      groups.set(e.sequence, {
        metrics: new Map(),
        active: 0,
        peak: 0,
        start: undefined,
        last: 0,
        area: 0,
        queue: 0,
        retry: 0,
      });
    if ((e.type === "task.started" || e.type === "task.finished") && e.task.workflowStep) {
      const { planSequence, stepId } = e.task.workflowStep;
      const g = groups.get(planSequence!)!;
      g.start ??= e.elapsedMs;
      g.area += g.active * (e.elapsedMs - g.last);
      g.last = e.elapsedMs;
      if (e.type === "task.started") g.peak = Math.max(g.peak, ++g.active);
      else {
        g.active--;
        const m = recordedMetrics(e.task);
        g.metrics.set(stepId, m);
        g.queue += m.queueWaitMs ?? 0;
        g.retry += m.retryWaitMs;
      }
    }
  }
  function finish(plans: Verifier["plans"]) {
    return [...plans].map(([seq, plan]) => {
      const { workflowKey, workflowPath, invocationKey } = plan;
      const g = groups.get(seq)!;
      const elapsedMs = g.last - (g.start ?? g.last);
      const path = longestPath(plan, g.metrics);
      return {
        workflowKey,
        workflowPath,
        invocationKey,
        ...path,
        parallelism: {
          elapsedMs,
          peak: g.peak,
          mean: elapsedMs ? g.area / elapsedMs : null,
          queueRatio: path.complete && g.area + g.queue ? g.queue / (g.area + g.queue) : null,
          retryWaitMs: g.retry,
        },
        steps: [...g.metrics].map(([id, m]) => ({ id, ...m })),
      };
    });
  }
  return { observe, finish };
}
export async function workflowProfiles(source: Source) {
  const state = new Verifier(),
    collector = profileCollector();
  for await (const { event } of readEventRecords(source, {}, state, "native"))
    collector.observe(event);
  if (state.integrity !== "verified") throw new Error("complete verified recording required");
  return collector.finish(state.plans);
}
type Profile = Awaited<ReturnType<typeof workflowProfiles>>[number];
export async function criticalPaths(source: Source) {
  return (await workflowProfiles(source)).map(
    ({ parallelism: _parallelism, steps: _steps, ...path }) => path,
  );
}
function totals(profile: Profile) {
  if (!profile.complete) return;
  let executionMs = 0,
    queueWaitMs = 0,
    retryWaitMs = 0;
  for (const m of profile.path) {
    executionMs += m.executionMs;
    queueWaitMs += m.queueWaitMs!;
    retryWaitMs += m.retryWaitMs;
  }
  return { executionMs, queueWaitMs, retryWaitMs };
}
export async function compareCriticalPaths(before: Source, after: Source, limit = 5) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("expected positive ranking limit");
  return compareProfiles(await workflowProfiles(before), await workflowProfiles(after), limit);
}
export function compareProfiles(before: Profile[], after: Profile[], limit = 5) {
  const index = (profiles: Profile[]) =>
    new Map(
      profiles.map((p) => [JSON.stringify([p.workflowKey, p.workflowPath, p.invocationKey]), p]),
    );
  const a = index(before),
    b = index(after);
  const regressions = [];
  const workflows = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(key),
      right = b.get(key);
    const { workflowKey, workflowPath, invocationKey } = (left ?? right)!;
    const scope = { workflowKey, workflowPath, invocationKey };
    if (!left?.complete || !right?.complete) {
      workflows.push({
        ...scope,
        complete: false as const,
        reason: !left || !right ? "missing-invocation" : "incomplete-path",
      });
      continue;
    }
    const x = totals(left)!,
      y = totals(right)!;
    const baseline = left.path.map((s) => s.id),
      candidate = right.path.map((s) => s.id);
    workflows.push({
      ...scope,
      complete: true as const,
      baseline,
      candidate,
      durationMs: right.durationMs - left.durationMs,
      executionMs: y.executionMs - x.executionMs,
      queueWaitMs: y.queueWaitMs - x.queueWaitMs,
      retryWaitMs: y.retryWaitMs - x.retryWaitMs,
    });
    const previous = new Map(left.steps.map((m) => [m.id, m]));
    const critical = new Set(candidate);
    for (const m of right.steps) {
      const l = previous.get(m.id);
      if (!l) continue;
      const executionMs = m.executionMs - l.executionMs,
        queueWaitMs = m.queueWaitMs! - l.queueWaitMs!,
        retryWaitMs = m.retryWaitMs - l.retryWaitMs;
      const increaseMs = executionMs + queueWaitMs + retryWaitMs;
      if (increaseMs > 0)
        regressions.push({
          ...scope,
          stepId: m.id,
          critical: critical.has(m.id),
          increaseMs,
          executionMs,
          queueWaitMs,
          retryWaitMs,
        });
    }
  }
  regressions.sort(
    (a, b) => Number(b.critical) - Number(a.critical) || b.increaseMs - a.increaseMs,
  );
  return { workflows, regressions: regressions.slice(0, limit) };
}
