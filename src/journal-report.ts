import { Verifier, readEventRecords, type Source } from "./verify.js";
import { RecordingState } from "./recording-state.js";
import {
  compareWorkflowSteps,
  defaultStepRetention,
  stepKey,
  type WorkflowSteps,
  type ObservedStep,
} from "./workflow-comparison.js";
import {
  evaluateCompiledRecordingPolicy as decide,
  compileRecordingPolicy,
  type RecordingPolicyRule,
} from "./recording-policy.js";
import {
  evaluateRecordingComparison as evaluate,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
export type { RecordingInspectionOptions };
export type RecordingComparisonPolicy = {
  version: 2;
  attemptPolicy?: { maxFailedAttemptTimeMs?: number; maxFirstAttemptIncreasePercent?: number };
  rules: readonly RecordingPolicyRule[];
};
export function policyV1(policy: RecordingComparisonPolicy) {
  if (policy.version !== 2) throw new Error("expected policy version 2");
  const { attemptPolicy, ...base } = policy;
  if (attemptPolicy !== undefined) {
    if (!attemptPolicy || typeof attemptPolicy !== "object" || !Object.keys(attemptPolicy).length)
      throw new Error("invalid attempt policy");
    for (const [name, n] of Object.entries(attemptPolicy))
      if (
        !["maxFailedAttemptTimeMs", "maxFirstAttemptIncreasePercent"].includes(name) ||
        !Number.isFinite(n) ||
        n < 0
      )
        throw new Error("invalid attempt threshold");
  }
  const result = { ...base, version: 1 as const };
  compileRecordingPolicy(result);
  return result;
}
export interface RecordingComparisonOptions extends RecordingInspectionOptions {
  maxStepTasks?: number;
  maxStepBytes?: number;
  includeStep?: (workflowKey: string, stepId: string) => boolean;
}
type Analysis = {
  report: Omit<ReturnType<RecordingState["inspect"]>, "version"> & {
    version: 2;
    runId: string;
    producerId: string;
    integrity: Verifier["integrity"];
    digest: string;
    sequence: number;
    evidence: WorkflowSteps["diagnostics"] & { peakActive: number };
  };
  steps: WorkflowSteps;
};
export async function analyze(
  source: Source,
  options: RecordingComparisonOptions,
  onStep?: (
    id: string,
    entry: ObservedStep,
    sealed: boolean,
    snapshot: () => Analysis,
  ) => Promise<void>,
) {
  const verifier = new Verifier();
  const {
    maxStepTasks = defaultStepRetention.maxTasks,
    maxStepBytes = defaultStepRetention.maxBytes,
  } = options;
  const attempts = new Map<
    string,
    { start: number; firstAttemptMs?: number; failedAttemptTimeMs: number; failedAttempts: number }
  >();
  const entries = new Map<string, ObservedStep>();
  let bytesUsed = 0,
    peakActive = 0;
  let reason: WorkflowSteps["diagnostics"]["reason"] = null;
  const { maxTasks = 1000, maxRetainedBytes = 16777216, signal } = options;
  for (const n of [maxTasks, maxRetainedBytes, maxStepTasks, maxStepBytes])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid retention limit");
  const state = new RecordingState({ maxTasks, maxBytes: maxRetainedBytes });
  for await (const { event, projection, line } of readEventRecords(source, options, verifier)) {
    signal?.throwIfAborted();
    if (projection)
      state.applyRecord({
        event: projection,
        line,
        bytes: Buffer.byteLength(JSON.stringify(projection)),
      });
    peakActive = Math.max(peakActive, verifier.activeTasks);
    if (event.type === "attempt.started") {
      const stats = attempts.get(event.id) ?? {
        start: 0,
        failedAttemptTimeMs: 0,
        failedAttempts: 0,
      };
      stats.start = event.elapsedMs;
      attempts.set(event.id, stats);
    }
    if (event.type === "attempt.finished") {
      const stats = attempts.get(event.id)!;
      const elapsed = event.elapsedMs - stats.start;
      if (event.attempt === 1) stats.firstAttemptMs = elapsed;
      if (event.outcome === "failed") {
        stats.failedAttemptTimeMs += elapsed;
        stats.failedAttempts++;
      }
    }
    if (event.type === "task.finished" && event.task.workflowStep) {
      const stats = attempts.get(event.task.id);
      attempts.delete(event.task.id);
      if (reason) continue;
      const { workflowKey, stepId } = event.task.workflowStep;
      if (options.includeStep && !options.includeStep(workflowKey, stepId)) continue;
      const { workflowPath, invocationKey } = verifier.plans.get(
        event.task.workflowStep.planSequence!,
      )!;
      const identity = { workflowKey, stepId, workflowPath, invocationKey };
      const id = JSON.stringify([workflowKey, workflowPath, invocationKey, stepId]);
      const previous = entries.get(id);
      if (previous) {
        previous.ambiguous = true;
        continue;
      }
      const size = Buffer.byteLength(id);
      if (entries.size >= maxStepTasks) reason = "step-task-limit";
      else if (bytesUsed + size > maxStepBytes) reason = "step-byte-limit";
      else {
        entries.set(id, {
          identity,
          status: event.task.status,
          metrics: {
            ...event.task.workflowStepMetrics!,
            failedAttempts: stats?.failedAttempts ?? 0,
            failedAttemptTimeMs: stats?.failedAttemptTimeMs ?? 0,
            ...(stats?.firstAttemptMs !== undefined && { firstAttemptMs: stats.firstAttemptMs }),
          },
          ambiguous: false,
        });
        bytesUsed += size;
        if (onStep) await onStep(id, entries.get(id)!, event.scopeDigest !== undefined, snapshot);
      }
    }
  }
  return snapshot();
  function snapshot(): Analysis {
    if (!verifier.sequence) throw new Error("missing run.started");
    const report: Omit<Analysis["report"], "evidence"> = {
      ...state.inspect(),
      version: 2 as const,
      runId: verifier.runId,
      producerId: verifier.producerId,
      integrity: verifier.integrity,
      digest: verifier.digest,
      sequence: verifier.sequence,
    };
    const diagnostics = {
      reason,
      option:
        reason === "step-task-limit" ? "--max-step-tasks" : reason ? "--max-step-bytes" : null,
      tasks: entries.size,
      bytes: bytesUsed,
      maxTasks: maxStepTasks,
      maxBytes: maxStepBytes,
      peakActive,
    };
    const steps: WorkflowSteps = {
      final: verifier.integrity === "verified",
      truncated: !!reason,
      diagnostics,
      entries,
    };
    return { report: { ...report, evidence: diagnostics }, steps };
  }
}
export async function inspectRecording(source: Source, options: RecordingInspectionOptions = {}) {
  return (await analyze(source, options)).report;
}
export type RecordingInspectionReport = Awaited<ReturnType<typeof inspectRecording>>;
export async function compareRecordings(
  left: Source,
  right: Source,
  options: RecordingComparisonOptions = {},
) {
  const a = await analyze(left, options),
    b = await analyze(right, options);
  return comparison(a, b);
}
function comparison(a: Analysis, b: Analysis) {
  const baseline = a.report,
    candidate = b.report;
  const verified = baseline.integrity === "verified" && candidate.integrity === "verified";
  const delta = verified
    ? Object.fromEntries(
        Object.entries(candidate.tasks).map(([k, v]) => [k, v - Reflect.get(baseline.tasks, k)]),
      )
    : null;
  return {
    schema: "laqu.compare" as const,
    version: 2 as const,
    baseline,
    candidate,
    delta,
    steps: compareWorkflowSteps(a.steps, b.steps, true),
  };
}
export type RecordingComparisonReport = Awaited<ReturnType<typeof compareRecordings>>;
function evidence(r: RecordingComparisonReport, closedScope = false) {
  const side = (s: RecordingInspectionReport) => ({
    ...s,
    version: 1 as const,
    hasFinalSummary: closedScope || s.integrity === "verified",
  });
  return {
    ...r,
    version: 1 as const,
    baseline: side(r.baseline),
    candidate: side(r.candidate),
    delta: null,
  };
}
export function evaluateRecordingComparison(r: RecordingComparisonReport) {
  return evaluate(evidence(r));
}
import { validateRecordingTimingBaseline, type TimingBaseline } from "./samples.js";
export function evaluateRecordingPolicy(
  r: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options?: { timingBaseline: TimingBaseline; profile: string },
) {
  return decidePolicy(r, policy, options, false);
}
function decidePolicy(
  r: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options: { timingBaseline: TimingBaseline; profile: string } | undefined,
  closedScope: boolean,
) {
  const baseline = options && validateRecordingTimingBaseline(options.timingBaseline);
  const env = baseline?.samples[0]?.environment;
  if (options && !policy.rules.some((rule) => rule.executionTime))
    throw new Error("timing rule required");
  const decision = decide(
    evidence(r, closedScope),
    compileRecordingPolicy(policyV1(policy)),
    baseline && options
      ? {
          profile: baseline.profile,
          candidateProfile: options.profile,
          recordingCount: baseline.recordingCount,
          ...(env && { environment: env }),
          byStep: new Map(baseline.steps.map((step) => [stepKey(step), step])),
        }
      : undefined,
  );
  const attemptChecks = [];
  if (policy.attemptPolicy && decision.status !== "indeterminate") {
    const { maxFailedAttemptTimeMs: budget, maxFirstAttemptIncreasePercent: pct } =
      policy.attemptPolicy;
    for (const { workflowKey, workflowPath, invocationKey, stepId, metrics } of r.steps.matched) {
      if (
        !policy.rules.some(
          (rule) =>
            rule.workflowKey === workflowKey &&
            (rule.stepId === undefined || rule.stepId === stepId),
        )
      )
        continue;
      const a = metrics?.baseline?.firstAttemptMs,
        b = metrics?.candidate?.firstAttemptMs,
        failed = metrics?.candidate?.failedAttemptTimeMs;
      const scope = { workflowKey, workflowPath, invocationKey, stepId };
      if (budget !== undefined)
        attemptChecks.push({
          ...scope,
          check: "failed-attempt-time",
          value: failed,
          limit: budget,
          status: failed === undefined ? "indeterminate" : failed > budget ? "regression" : "pass",
        });
      if (pct !== undefined) {
        const limit = a === undefined ? undefined : a * (1 + pct / 100);
        attemptChecks.push({
          ...scope,
          check: "first-attempt",
          value: b,
          limit,
          status:
            limit === undefined || b === undefined
              ? "indeterminate"
              : b > limit
                ? "regression"
                : "pass",
        });
      }
    }
  }
  const status = attemptChecks.some((x) => x.status === "indeterminate")
    ? "indeterminate"
    : attemptChecks.some((x) => x.status === "regression")
      ? "regression"
      : decision.status;
  return {
    ...decision,
    status,
    attemptChecks,
    version: 2 as const,
    integrity: [r.baseline.integrity, r.candidate.integrity],
  };
}

export async function incrementalDecisions(
  left: Source,
  right: Source,
  policy: RecordingComparisonPolicy,
  emit: (record: object) => Promise<void>,
  options: RecordingComparisonOptions = {},
  timing?: { timingBaseline: TimingBaseline; profile: string },
) {
  policyV1(policy);
  const a = await analyze(left, options);
  if (a.report.integrity !== "verified") throw new Error("verified baseline required");
  const b = await analyze(right, options, async (id, entry, sealed, snapshot) => {
    const { workflowKey, stepId } = entry.identity;
    const rule =
      policy.rules.find((r) => r.workflowKey === workflowKey && r.stepId === stepId) ??
      policy.rules.find((r) => r.workflowKey === workflowKey && r.stepId === undefined);
    if (!rule) return;
    const current = snapshot();
    const single = (steps: WorkflowSteps): WorkflowSteps => {
      const match = steps.entries.get(id);
      return { ...steps, final: true, entries: new Map(match ? [[id, match]] : []) };
    };
    const report = comparison(
      { ...a, steps: single(a.steps) },
      { ...current, steps: single(current.steps) },
    );
    const scopeDecision = decidePolicy(
      report,
      { ...policy, rules: [rule] },
      rule.executionTime ? timing : undefined,
      true,
    );
    await emit({
      schema: "laqu.scope-decision",
      version: 2,
      sequence: current.report.sequence,
      scope: entry.identity,
      phase: sealed ? "final" : "provisional",
      status: scopeDecision.status,
      issues: scopeDecision.issues,
      violations: scopeDecision.violations,
      attemptChecks: scopeDecision.attemptChecks,
    });
  });
  const decision = evaluateRecordingPolicy(comparison(a, b), policy, timing);
  await emit({ ...decision, phase: "final" });
  return decision;
}
