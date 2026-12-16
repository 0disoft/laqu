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
      const elapsedMs = schedule(graph, durations, concurrency);
      return {
        concurrency,
        elapsedMs,
        savingPercent: serial ? 100 * (1 - elapsedMs / serial) : null,
      };
    });
    return { ...scope, available: true as const, model: "fixed-duration-no-contention", estimates };
  });
}
import { type WorkflowDependencies } from "./workflow-dependencies.js";
import { longestPath } from "./critical-path.js";
import type { LaquWorkflowStepMetrics } from "./events.js";
function schedule(
  graph: WorkflowDependencies,
  durations: number[],
  concurrency: number,
  waits?: number[],
) {
  const eligible = waits ? new Array<number>() : undefined;
  const markReady = eligible
    ? (index: number) => {
        eligible[index] = elapsedMs;
      }
    : undefined;
  const ready = new WorkflowReadySteps(graph);
  const running: { end: number; index: number }[] = [];
  let elapsedMs = 0,
    settled = 0;
  while (settled < durations.length) {
    while (running.length < concurrency) {
      const index = ready.take();
      if (index === undefined) break;
      if (waits) waits[index] = elapsedMs - (eligible?.[index] ?? 0);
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
      ready.release(running.pop()!.index, markReady);
      settled++;
    }
  }
  return elapsedMs;
}
function percent(value: number) {
  if (!Number.isFinite(value) || value < 0 || value > 100)
    throw new Error("expected percent in [0,100]");
}
export function recommendations(results: ReturnType<typeof simulateEvidence>, threshold = 5) {
  percent(threshold);
  return results.map((row) => {
    if (!row.available) return row;
    const ordered = [...row.estimates].sort((a, b) => a.concurrency - b.concurrency);
    const fastest = ordered.reduce((best, e) => Math.min(best, e.elapsedMs), Infinity);
    const estimates = ordered.map((e, i) => {
      const prior = ordered[i - 1];
      const savedMs = prior ? prior.elapsedMs - e.elapsedMs : null;
      return {
        ...e,
        savedMs,
        incrementalPercent:
          prior?.elapsedMs && savedMs !== null ? (100 * savedMs) / prior.elapsedMs : null,
        savedMsPerSlot:
          prior && savedMs !== null ? savedMs / (e.concurrency - prior.concurrency) : null,
      };
    });
    const limit = fastest + (fastest * threshold) / 100;
    const recommended = ordered.find((e) => e.elapsedMs <= limit)!.concurrency;
    return { ...row, estimates, threshold, recommended };
  });
}
export async function recommendConcurrency(
  input: Source,
  levels: readonly number[],
  threshold = 5,
) {
  percent(threshold);
  return recommendations(await simulateConcurrency(input, levels), threshold);
}
export async function simulateStepReduction(
  input: Source,
  {
    stepId,
    reducePercent,
    concurrency,
  }: { stepId: string; reducePercent: number; concurrency: number },
) {
  if (!stepId.trim() || !Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error("expected step and positive concurrency");
  percent(reducePercent);
  const { steps, plans } = await analyze(input, {});
  if (!steps.final || steps.truncated) throw new Error("complete verified evidence required");
  const targets = [...plans.values()].filter((plan) => plan.steps.some((s) => s.id === stepId));
  if (!targets.length) throw new Error("unknown simulation step");
  return targets.map((plan) => {
    const { workflowKey, workflowPath, invocationKey } = plan;
    const scope = {
      workflowKey,
      workflowPath,
      invocationKey,
      stepId,
      concurrency,
      reducePercent,
      model: "fixed-duration-no-contention",
    };
    const metrics: LaquWorkflowStepMetrics[] = [];
    for (const step of plan.steps) {
      const entry = steps.entries.get(stepKey({ ...scope, stepId: step.id }));
      if (!entry?.metrics || entry.status !== "succeeded")
        return { ...scope, available: false as const };
      metrics.push(entry.metrics);
    }
    const graph = prepareDependencies(plan.steps) ?? {
      prerequisites: metrics.map(() => []),
      dependents: metrics.map(() => []),
    };
    function estimate(remainingPercent: number) {
      const waits: number[] = [];
      const execution = metrics.map((m, i) => {
        if (plan.steps[i]!.id !== stepId || remainingPercent === 100) return m.executionMs;
        // Keep exact integer finish ties together when schedule releases ready steps.
        const scaled = m.executionMs * remainingPercent;
        return Number.isFinite(scaled) ? scaled / 100 : m.executionMs * (remainingPercent / 100);
      });
      const elapsedMs = schedule(
        graph,
        metrics.map((m, i) => execution[i]! + m.retryWaitMs),
        concurrency,
        waits,
      );
      const path = longestPath(
        plan,
        new Map(
          metrics.map((m, i) => [
            plan.steps[i]!.id,
            { ...m, executionMs: execution[i]!, queueWaitMs: waits[i]! },
          ]),
        ),
      );
      return { elapsedMs, criticalPath: path.complete ? path.path.map((s) => s.id) : null };
    }
    const before = estimate(100),
      after = estimate(100 - reducePercent);
    return {
      ...scope,
      available: true as const,
      before,
      after,
      savedMs: before.elapsedMs - after.elapsedMs,
      pathChanged: JSON.stringify(before.criticalPath) !== JSON.stringify(after.criticalPath),
    };
  });
}
