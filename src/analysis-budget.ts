import { canonical, type JournalEvent } from "./journal.js";
export const budgetKeys = [
  "maxPlans",
  "maxDeclaredSteps",
  "maxDependencyEdges",
  "maxAnalysisBytes",
  "maxProfileSteps",
] as const;
export type AnalysisLimits = Partial<Record<(typeof budgetKeys)[number], number>>;
export function budgetLimits(options: AnalysisLimits) {
  const result: AnalysisLimits = {};
  for (const key of budgetKeys) {
    const value = options[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("invalid " + key);
    result[key] = value;
  }
  return result;
}
export function budget(limits: AnalysisLimits) {
  const usage = { plans: 0, declaredSteps: 0, dependencyEdges: 0, analysisBytes: 0 };
  const check = (key: keyof AnalysisLimits, value: number) => {
    if (value > (limits[key] ?? Infinity)) throw new Error("analysis exceeded " + key);
  };
  return {
    usage,
    observe(event: JournalEvent) {
      if (event.type === "workflow.declared") {
        check("maxPlans", ++usage.plans);
        usage.declaredSteps += event.steps.length;
        check("maxDeclaredSteps", usage.declaredSteps);
        for (const step of event.steps) usage.dependencyEdges += step.dependsOn.length;
        check("maxDependencyEdges", usage.dependencyEdges);
      } else if (event.type !== "task.finished" || !event.task.workflowStep) return;
      usage.analysisBytes += Buffer.byteLength(canonical(event));
      check("maxAnalysisBytes", usage.analysisBytes);
    },
  };
}
