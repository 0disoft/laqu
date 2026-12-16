import { stepKey } from "./workflow-comparison.js";
import { environmentDifferences } from "./recording-environment.js";
import type { RecordingComparisonReport, explainRecordingPolicy } from "./journal-report.js";
import type { compareProfiles } from "./critical-path.js";
import type { TimingBaseline } from "./samples.js";

export function diagnoseChanges(
  report: RecordingComparisonReport,
  paths: ReturnType<typeof compareProfiles> | null,
  explanation: ReturnType<typeof explainRecordingPolicy> | undefined,
  baseline: TimingBaseline | undefined,
  top: number,
) {
  const statistics = new Map(baseline?.steps.map((step) => [stepKey(step), step]));
  const critical = new Map<string, { before: Set<string>; after: Set<string> }>();
  const group = (s: {
    workflowKey: string;
    workflowPath?: readonly string[];
    invocationKey?: string;
  }) => JSON.stringify([s.workflowKey, s.workflowPath, s.invocationKey]);
  for (const path of paths?.workflows ?? [])
    if (path.complete)
      critical.set(group(path), { before: new Set(path.baseline), after: new Set(path.candidate) });
  const checks = new Map<string, Array<{ check: string; status: string; rule?: number }>>();
  for (const check of [
    ...(explanation?.checks ?? []),
    ...(explanation?.decision.attemptChecks ?? []),
  ]) {
    const id = stepKey({
      workflowKey: check.workflowKey,
      stepId: check.stepId,
      ...(check.invocationKey && { invocationKey: check.invocationKey }),
      ...(check.workflowPath && { workflowPath: check.workflowPath }),
    });
    const list = checks.get(id) ?? [];
    list.push(check);
    checks.set(id, list);
  }
  const rows = report.steps.matched.flatMap((step) => {
    const id = stepKey(step),
      stats = statistics.get(id),
      policy = checks.get(id) ?? [],
      path = critical.get(group(step));
    const delta = step.metrics?.delta;
    const failedBefore = step.metrics?.baseline?.failedAttemptTimeMs,
      failedAfter = step.metrics?.candidate?.failedAttemptTimeMs;
    const increaseMs =
      delta && delta.queueWaitMs !== undefined
        ? delta.executionMs + delta.queueWaitMs + delta.retryWaitMs
        : null;
    const violation = policy.some((c) => c.status === "regression");
    if (
      !violation &&
      step.baselineStatus === step.candidateStatus &&
      (increaseMs ?? delta?.executionMs ?? 0) <= 0
    )
      return [];
    return [
      {
        workflowKey: step.workflowKey,
        workflowPath: step.workflowPath ?? [],
        invocationKey: step.invocationKey ?? "default",
        stepId: step.stepId,
        baselineStatus: step.baselineStatus,
        candidateStatus: step.candidateStatus,
        violation,
        checks: policy,
        increaseMs,
        executionMs: delta?.executionMs ?? null,
        queueWaitMs: delta?.queueWaitMs ?? null,
        retryWaitMs: delta?.retryWaitMs ?? null,
        failedAttemptTimeMs:
          failedBefore === undefined || failedAfter === undefined
            ? null
            : failedAfter - failedBefore,
        critical: path?.after.has(step.stepId) ?? null,
        wasCritical: path?.before.has(step.stepId) ?? null,
        statistics: stats ?? null,
      },
    ];
  });
  rows.sort(
    (a, b) =>
      Number(b.violation) - Number(a.violation) ||
      Number(b.critical) - Number(a.critical) ||
      (b.increaseMs ?? 0) - (a.increaseMs ?? 0),
  );
  const left = report.baseline.recordingEnvironment,
    right = report.candidate.recordingEnvironment;
  return {
    top,
    total: rows.length,
    changes: rows.slice(0, top),
    unresolvedSteps: report.steps.unresolved.length,
    environmentDifferences: [
      ...new Set([...environmentDifferences(left, right), ...environmentDifferences(right, left)]),
    ],
    baselineEnvironmentDifferences: environmentDifferences(
      baseline?.samples[0]?.environment,
      right,
    ),
    pathChanges:
      paths?.workflows.filter(
        (w) => w.complete && JSON.stringify(w.baseline) !== JSON.stringify(w.candidate),
      ) ?? null,
    evidenceComplete:
      report.baseline.integrity === "verified" &&
      report.candidate.integrity === "verified" &&
      !report.steps.baselineTruncated &&
      !report.steps.candidateTruncated &&
      report.steps.unresolved.length === 0 &&
      (explanation?.decision.summary.unresolved ?? 0) === 0 &&
      report.baseline.analysis?.workflow === "complete" &&
      report.candidate.analysis?.workflow === "complete" &&
      !!paths?.workflows.every((w) => w.complete),
  };
}
