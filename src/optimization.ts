import { analyze } from "./journal-report.js";
import { stepKey, type WorkflowSteps } from "./workflow-comparison.js";
import { prepareDependencies, WorkflowReadySteps } from "./workflow-dependencies.js";
import type { Source } from "./verify.js";
import {
  retryEvidence,
  validateRecordingTimingBaseline,
  type TimingBaseline,
} from "./timing-samples.js";
export function retrySummary(steps: WorkflowSteps) {
  const entries = retryEvidence(steps);
  const retries = entries.filter((s) => s.attempts > 1);
  const first = entries.filter((s) => s.attempts === 1 && s.succeeded).length;
  return {
    complete: steps.final && !steps.truncated,
    executed: entries.length,
    firstPassRate: entries.length ? first / entries.length : null,
    recoveryRate: retries.length
      ? retries.filter((s) => s.recovered).length / retries.length
      : null,
    failedAttemptTimeMs: entries.reduce((n, s) => n + s.failedAttemptTimeMs, 0),
    retryWaitMs: entries.reduce((n, s) => n + s.retryWaitMs, 0),
    retries,
  };
}
export async function retryCost(input: Source) {
  return retrySummary((await analyze(input, {})).steps);
}
export function baselineStability(input: TimingBaseline) {
  const b = validateRecordingTimingBaseline(input);
  const groups = new Map<
    string,
    {
      workflowKey: string;
      stepId: string;
      invocationKey?: string;
      workflowPath?: readonly string[];
      executions: number;
      retried: number;
      recovered: number;
      failed: number;
    }
  >();
  for (const sample of b.samples)
    for (const s of sample.retryEvidence ?? []) {
      const key = stepKey(s);
      const { workflowKey, stepId, workflowPath, invocationKey } = s;
      const row = groups.get(key) ?? {
        workflowKey,
        stepId,
        ...(workflowPath && { workflowPath }),
        ...(invocationKey && { invocationKey }),
        executions: 0,
        retried: 0,
        recovered: 0,
        failed: 0,
      };
      row.executions++;
      if (s.attempts > 1) row.retried++;
      if (s.recovered) row.recovered++;
      if (!s.succeeded) row.failed++;
      groups.set(key, row);
    }
  return {
    unknownSamples: b.samples.filter((s) => !s.retryEvidence).length,
    steps: [...groups.values()].map((s) => ({
      ...s,
      retryRate: s.retried / s.executions,
      repeatedRetries: s.retried > 1,
    })),
  };
}
export async function simulateConcurrency(input: Source, levels: readonly number[]) {
  const concurrencyLevels = [...new Set(levels)];
  if (!concurrencyLevels.length || concurrencyLevels.some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new Error("positive concurrency levels required");
  return simulateEvidence(await analyze(input, {}), concurrencyLevels);
}
export function simulateEvidence(
  { steps, plans }: Awaited<ReturnType<typeof analyze>>,
  concurrencyLevels: readonly number[],
) {
  if (!steps.final || steps.truncated) throw new Error("complete verified evidence required");
  return [...plans.values()].map((plan) => {
    const { workflowKey, workflowPath, invocationKey } = plan;
    const scope = { workflowKey, workflowPath, invocationKey };
    const durations: number[] = [];
    for (const step of plan.steps) {
      const e = steps.entries.get(stepKey({ ...scope, stepId: step.id }));
      if (!e?.metrics || e.status !== "succeeded") return { ...scope, available: false as const };
      durations.push(e.metrics.executionMs + e.metrics.retryWaitMs);
    }
    const graph = prepareDependencies(plan.steps) ?? {
      prerequisites: durations.map(() => []),
      dependents: durations.map(() => []),
    };
    const serial = durations.reduce((a, b) => a + b, 0);
    const estimates = concurrencyLevels.map((concurrency) => {
      const ready = new WorkflowReadySteps(graph);
      const running: { end: number; index: number }[] = [];
      let elapsedMs = 0,
        settled = 0;
      while (settled < durations.length) {
        while (running.length < concurrency) {
          const index = ready.take();
          if (index === undefined) break;
          const end = elapsedMs + durations[index]!;
          let lo = 0,
            hi = running.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (running[mid]!.end > end) lo = mid + 1;
            else hi = mid;
          }
          running.splice(lo, 0, { end, index });
        }
        elapsedMs = running.at(-1)!.end;
        while (running.at(-1)?.end === elapsedMs) {
          ready.release(running.pop()!.index);
          settled++;
        }
      }
      return {
        concurrency,
        elapsedMs,
        savingPercent: serial ? 100 * (1 - elapsedMs / serial) : null,
      };
    });
    return { ...scope, available: true as const, model: "fixed-duration-no-contention", estimates };
  });
}
