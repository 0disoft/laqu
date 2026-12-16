import type { Verifier } from "./verify.js";
import type { ObservedStep } from "./workflow-comparison.js";
import { stepKey } from "./workflow-comparison.js";
export function coverage(state: Verifier, entries: Map<string, ObservedStep>, loss: boolean) {
  const trusted = state.integrity === "verified" && !loss;
  const steps = [...state.plans.values()].flatMap(
    ({ workflowKey, invocationKey, workflowPath, steps }) => {
      const id = (stepId: string) => ({ workflowKey, invocationKey, workflowPath, stepId });
      const get = (key: string) => entries.get(stepKey(id(key)));
      return steps.map((step) => {
        const entry = get(step.id);
        const blockedBy =
          entry?.identity.blockedBy ??
          (!entry && trusted
            ? step.dependsOn.find((k) => {
                const status = get(k)?.status;
                return status !== undefined && status !== "succeeded";
              })
            : undefined);
        const status =
          entry?.status === "succeeded"
            ? "completed"
            : blockedBy
              ? "blocked"
              : (entry?.status ?? (trusted ? "not-started" : "unknown"));
        return {
          ...id(step.id),
          status,
          blockedBy,
          measured: !!entry?.metrics?.attempts,
          waits: entry?.metrics?.queueWaitMs !== undefined,
        };
      });
    },
  );
  const grade = (complete: boolean, any: boolean) =>
    !steps.length
      ? "unavailable"
      : trusted && complete
        ? "complete"
        : any
          ? "partial"
          : "unavailable";
  return {
    steps,
    workflow: grade(
      steps.every(
        (s) => s.status !== "unknown" && s.status !== "not-started" && s.status !== "blocked",
      ),
      steps.some((s) => s.status !== "unknown"),
    ),
    timing: grade(
      steps.every((s) => s.measured),
      steps.some((s) => s.measured),
    ),
    criticalPath:
      trusted && steps.length && steps.every((s) => s.waits) ? "complete" : "unavailable",
  };
}
