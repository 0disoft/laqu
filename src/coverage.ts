import type { Verifier } from "./verify.js";
import type { ObservedStep } from "./workflow-comparison.js";
import { stepKey } from "./workflow-comparison.js";
export function workflowEvidence(
  state: Verifier,
  entries: Map<string, ObservedStep>,
  loss: boolean,
) {
  const trusted = state.integrity === "verified" && !loss;
  const steps = [...state.plans.values()].flatMap(
    ({ workflowKey, invocationKey, workflowPath, steps }) => {
      const id = (stepId: string) => ({ workflowKey, invocationKey, workflowPath, stepId });
      const get = (key: string) => entries.get(stepKey(id(key)));
      const downstream = new Map<string, string[]>();
      const previous = new Map<string, string>();
      const roots = new Map<string, string>();
      const queue: string[] = [];
      if (trusted) {
        for (const step of steps) {
          if (get(step.id)?.status === "failed") queue.push(step.id);
          for (const dep of step.dependsOn) {
            const list = downstream.get(dep) ?? [];
            list.push(step.id);
            downstream.set(dep, list);
          }
        }
        for (let i = 0; i < queue.length; i++) {
          const parent = queue[i]!;
          for (const child of downstream.get(parent) ?? []) {
            const entry = get(child);
            if (previous.has(child) || (entry && entry.identity.blockedBy !== parent)) continue;
            previous.set(child, parent);
            roots.set(child, roots.get(parent) ?? parent);
            queue.push(child);
          }
        }
      }
      return steps.map((step) => {
        const chain = [step.id];
        while (chain.length < 128 && previous.has(chain.at(-1)!))
          chain.push(previous.get(chain.at(-1)!)!);
        chain.reverse();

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
          observed: !!entry,
          ...(chain.length > 1 && {
            dependencyChain: chain,
            rootFailure: roots.get(step.id),
            ...(previous.has(chain[0]!) && { chainTruncated: true }),
            inferred: !entry,
          }),
          ...(blockedBy !== undefined && { blockedBy }),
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
    declared: steps.length,
    observed: steps.filter((s) => s.observed).length,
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
