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
export async function criticalPaths(source: Source) {
  const state = new Verifier();
  const groups = new Map<number, Map<string, LaquWorkflowStepMetrics>>();
  for await (const { event: e } of readEventRecords(source, {}, state)) {
    if (e.type === "workflow.declared") groups.set(e.sequence, new Map());
    if (e.type === "task.finished" && e.task.workflowStep) {
      const { planSequence, stepId } = e.task.workflowStep;
      groups.get(planSequence!)!.set(stepId, e.task.workflowStepMetrics!);
    }
  }
  if (state.integrity !== "verified") throw new Error("complete verified recording required");
  return [...state.plans].map(([seq, plan]) => {
    const { workflowKey, workflowPath, invocationKey } = plan;
    return { workflowKey, workflowPath, invocationKey, ...longestPath(plan, groups.get(seq)!) };
  });
}
