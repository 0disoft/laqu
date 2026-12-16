import { Verifier, readEventRecords, type Source } from "./verify.js";
import {
  RecordingState,
  defaultMaxRecordingTasks,
  defaultMaxRetainedBytes,
} from "./recording-state.js";
import {
  compareWorkflowSteps,
  defaultStepRetention,
  stepKey,
  type WorkflowSteps,
  type ObservedStep,
} from "./workflow-comparison.js";
import {
  decideEvidence,
  selectRule,
  timingEvidenceIssue,
  type ExplanationDetails,
  recordingComparisonEvidence,
  compileRecordingPolicy,
  type RecordingPolicyRule,
} from "./recording-policy.js";
import {
  evaluateRecordingComparison as evaluate,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
import { workflowEvidence as coverage } from "./coverage.js";
export type { RecordingInspectionOptions };
export type RecordingComparisonPolicy = {
  version: 2;
  attemptPolicy?: { maxFailedAttemptTimeMs?: number; maxFirstAttemptIncreasePercent?: number };
  rules: readonly (RecordingPolicyRule & {
    workflowPath?: readonly string[];
    invocationKey?: string;
  })[];
};
export function policyV1(policy: RecordingComparisonPolicy, validate = true) {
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
  if (validate) compileRecordingPolicy(result, true);
  return result;
}
export interface RecordingComparisonOptions extends RecordingInspectionOptions {
  coverage?: boolean;
  maxStepTasks?: number;
  maxStepBytes?: number;
  includeStep?: (workflowKey: string, stepId: string) => boolean;
}
type Analysis = {
  startedAt: number;
  plans: Verifier["plans"];
  report: Omit<ReturnType<RecordingState["inspect"]>, "version"> & {
    version: 2;
    runId: string;
    producerId: string;
    integrity: Verifier["integrity"];
    recording?: Verifier["recording"];
    analysis?: ReturnType<typeof coverage>;
    digest: string;
    sequence: number;
    evidence: WorkflowSteps["diagnostics"] & { peakActive: number };
  };
  steps: WorkflowSteps;
};
export async function analyze(
  source: Source,
  options: RecordingComparisonOptions,
  onStep?: (id: string, entry: ObservedStep, sealed: boolean, state: Verifier) => Promise<void>,
  observe?: (event: import("./journal.js").JournalEvent) => void,
) {
  const verifier = new Verifier();
  const {
    maxStepTasks = defaultStepRetention.maxTasks,
    maxStepBytes = defaultStepRetention.maxBytes,
  } = options;
  const attempts = new Map<
    string,
    {
      start: number;
      firstAttemptMs?: number;
      firstCancelled?: boolean;
      failedAttemptTimeMs: number;
      failedAttempts: number;
    }
  >();
  const entries = new Map<string, ObservedStep>();
  let bytesUsed = 0,
    peakActive = 0;
  let reason: WorkflowSteps["diagnostics"]["reason"] = null;
  const {
    maxTasks = defaultMaxRecordingTasks,
    maxRetainedBytes = defaultMaxRetainedBytes,
    signal,
  } = options;
  for (const n of [maxTasks, maxRetainedBytes, maxStepTasks, maxStepBytes])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid retention limit");
  const state = new RecordingState({ maxTasks, maxBytes: maxRetainedBytes });
  for await (const { event, projection, line } of readEventRecords(
    source,
    options,
    verifier,
    "analysis",
  )) {
    signal?.throwIfAborted();
    observe?.(event);
    if (projection)
      state.applyRecord({
        event: projection,
        line,
        bytes: projection.type === "task" ? Buffer.byteLength(JSON.stringify(projection)) : 0,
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
      if (event.attempt === 1) {
        stats.firstAttemptMs = elapsed;
        stats.firstCancelled = event.outcome === "cancelled";
      }
      if (event.outcome === "failed") {
        stats.failedAttemptTimeMs += elapsed;
        stats.failedAttempts++;
      }
    }
    if (event.type === "task.finished" && event.task.workflowStep) {
      if (projection?.type !== "task" || !projection.task.workflowStepMetrics)
        throw new Error("missing workflow step metrics");
      const metrics = projection.task.workflowStepMetrics;
      const stats = attempts.get(event.task.id);
      // Older journals closed a cancelled attempt after callback cleanup.
      if (stats?.firstCancelled && metrics.attempts === 1)
        stats.firstAttemptMs = metrics.executionMs;
      attempts.delete(event.task.id);
      if (reason) continue;
      const { workflowKey, stepId } = event.task.workflowStep;
      if (options.includeStep && !options.includeStep(workflowKey, stepId)) continue;
      const { workflowPath, invocationKey } = verifier.plans.get(
        event.task.workflowStep.planSequence!,
      )!;
      const identity = {
        workflowKey,
        stepId,
        workflowPath,
        invocationKey,
        ...(event.task.workflowStep.blockedBy && { blockedBy: event.task.workflowStep.blockedBy }),
      };
      const id = stepKey(identity);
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
            ...metrics,
            failedAttempts: stats?.failedAttempts ?? 0,
            failedAttemptTimeMs: stats?.failedAttemptTimeMs ?? 0,
            ...(stats?.firstAttemptMs !== undefined && { firstAttemptMs: stats.firstAttemptMs }),
          },
          ambiguous: false,
        });
        bytesUsed += size;
        if (onStep) await onStep(id, entries.get(id)!, event.scopeDigest !== undefined, verifier);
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
      ...(verifier.recording && { recording: verifier.recording }),
      digest: verifier.digest,
      sequence: verifier.sequence,
      ...(options.coverage && {
        analysis: coverage(verifier, entries, !!reason || !!options.includeStep),
      }),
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
    return {
      report: { ...report, evidence: diagnostics },
      steps,
      plans: verifier.plans,
      startedAt: verifier.startedAt,
    };
  }
}
export async function inspectRecording(source: Source, options: RecordingComparisonOptions = {}) {
  return (await analyze(source, options)).report;
}
export type RecordingInspectionReport = Awaited<ReturnType<typeof inspectRecording>>;
export function comparisonSettings(
  options: RecordingComparisonOptions & import("./event-decoder.js").EventReaderOptions,
) {
  const {
    maxTasks,
    maxLineBytes,
    maxRetainedBytes,
    maxFieldChars,
    maxTaskDepth,
    signal,
    coverage,
    maxStepTasks,
    maxStepBytes,
    includeStep,
  } = options;
  return {
    ...(maxTasks !== undefined && { maxTasks }),
    ...(maxLineBytes !== undefined && { maxLineBytes }),
    ...(maxRetainedBytes !== undefined && { maxRetainedBytes }),
    ...(maxFieldChars !== undefined && { maxFieldChars }),
    ...(maxTaskDepth !== undefined && { maxTaskDepth }),
    ...(signal !== undefined && { signal }),
    ...(coverage !== undefined && { coverage }),
    ...(maxStepTasks !== undefined && { maxStepTasks }),
    ...(maxStepBytes !== undefined && { maxStepBytes }),
    ...(includeStep && { includeStep: includeStep.bind(options) }),
  };
}

export async function compareRecordings(
  left: Source,
  right: Source,
  options: RecordingComparisonOptions = {},
) {
  const settings = comparisonSettings(options);
  const a = await analyze(left, settings),
    b = await analyze(right, settings);
  return comparison(a, b);
}
export function comparison(a: Analysis, b: Analysis) {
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
import { validateRecordingTimingBaseline, type TimingBaseline } from "./timing-samples.js";
export function evaluateRecordingPolicy(
  r: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options?: { timingBaseline: TimingBaseline; profile: string },
) {
  return preparePolicy(policy, options).evaluate(r);
}
function preparePolicy(
  policy: RecordingComparisonPolicy,
  options?: { timingBaseline: TimingBaseline; profile: string },
) {
  const compiled = compileRecordingPolicy(policyV1(policy, false), true);
  const attemptPolicy = policy.attemptPolicy && { ...policy.attemptPolicy };
  const baseline = options && validateRecordingTimingBaseline(options.timingBaseline);
  const env = baseline?.samples[0]?.environment;
  if (options && !policy.rules.some((rule) => rule.executionTime))
    throw new Error("timing rule required");
  const stats =
    baseline && options
      ? {
          profile: baseline.profile,
          candidateProfile: options.profile,
          recordingCount: baseline.recordingCount,
          ...(env && { environment: env }),
          byStep: new Map(baseline.steps.map((step) => [stepKey(step), step])),
        }
      : undefined;
  function evaluate(r: RecordingComparisonReport, details?: ExplanationDetails) {
    return apply(
      recordingComparisonEvidence(evidence(r)),
      r.candidate.recordingEnvironment,
      [r.baseline.integrity, r.candidate.integrity],
      undefined,
      details,
    );
  }
  function apply(
    input: ReturnType<typeof recordingComparisonEvidence>,
    environment: Verifier["env"],
    integrity: string[],
    only?: (typeof compiled.rules)[number],
    details?: ExplanationDetails,
  ) {
    const decision = decideEvidence(input, environment, compiled, stats, details, only);
    const attemptChecks = [];
    if (attemptPolicy && decision.status !== "indeterminate") {
      const { maxFailedAttemptTimeMs: budget, maxFirstAttemptIncreasePercent: pct } = attemptPolicy;
      for (const { workflowKey, workflowPath, invocationKey, stepId, metrics } of "steps" in input
        ? input.steps.matched
        : []) {
        if (!selectRule(compiled, { workflowKey, workflowPath, invocationKey, stepId })) continue;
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
            status:
              failed === undefined ? "indeterminate" : failed > budget ? "regression" : "pass",
          });
        if (pct !== undefined) {
          const limit = a === undefined ? undefined : a + (a * pct) / 100;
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
      summary: {
        confirmedViolations:
          decision.violations.length +
          attemptChecks.filter((c) => c.status === "regression").length,
        unresolved:
          decision.issues.length + attemptChecks.filter((c) => c.status === "indeterminate").length,
      },
      version: 2 as const,
      integrity,
    };
  }
  return { compiled, evaluate, apply };
}

export async function incrementalDecisions(
  left: Source,
  right: Source,
  policy: RecordingComparisonPolicy,
  emit: (record: object) => Promise<void>,
  options: RecordingComparisonOptions = {},
  timing?: { timingBaseline: TimingBaseline; profile: string },
) {
  const settings = comparisonSettings(options);
  const session = preparePolicy(policy, timing);
  const a = await analyze(left, settings);
  if (a.report.integrity !== "verified") throw new Error("verified baseline required");
  const b = await analyze(right, settings, async (id, entry, sealed, state) => {
    const rule = selectRule(session.compiled, entry.identity);
    if (!rule) return;
    const match = a.steps.entries.get(id);
    const left = { ...a.steps, entries: new Map(match ? [[id, match]] : []) };
    const right = { ...a.steps, truncated: false, entries: new Map([[id, entry]]) };
    const steps = compareWorkflowSteps(left, right, true);
    const scopeDecision = session.apply(
      left.truncated ? { reason: "truncated-steps" } : { steps },
      state.env,
      [],
      rule,
    );
    await emit(
      structuredClone({
        schema: "laqu.scope-decision",
        version: 2,
        sequence: state.sequence,
        scope: entry.identity,
        phase: sealed ? "final" : "provisional",
        status: scopeDecision.status,
        issues: scopeDecision.issues,
        violations: scopeDecision.violations,
        attemptChecks: scopeDecision.attemptChecks,
      }),
    );
  });
  const decision = session.evaluate(comparison(a, b));
  await emit(structuredClone({ ...decision, phase: "final" }));
  return decision;
}

export function explainRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options?: { timingBaseline: TimingBaseline; profile: string },
) {
  const details: ExplanationDetails = { checks: [], unresolvedSteps: [] };
  const decision = preparePolicy(policy, options).evaluate(report, details);
  const input = (r: RecordingInspectionReport) => ({
    runId: r.runId,
    producerId: r.producerId,
    digest: r.digest,
    integrity: r.integrity,
    analysis: r.analysis,
  });
  return {
    schema: "laqu.compare-explanation" as const,
    version: 2 as const,
    inputs: { baseline: input(report.baseline), candidate: input(report.candidate) },
    decision,
    ...details,
    ...(options && { profile: options.profile, baselineProfile: options.timingBaseline.profile }),
  };
}
import { environmentDifferences } from "./recording-environment.js";
export async function preflightRecordingPolicy(
  input: Source,
  policy: RecordingComparisonPolicy,
  options: {
    timingBaseline?: TimingBaseline;
    profile?: string;
    requireCompleteCoverage?: boolean | "selected";
  } = {},
) {
  const compiled = compileRecordingPolicy(policyV1(policy, false), true);
  const requireFirstAttempt = policy.attemptPolicy?.maxFirstAttemptIncreasePercent !== undefined;
  const data = await analyze(input, { coverage: true });
  const analysis = data.report.analysis!;
  const seen = new Set<number>();
  const issues: { reason: string; rule?: number; stepId?: string }[] = [];
  const missingAttempts = [];
  const b = options.timingBaseline && validateRecordingTimingBaseline(options.timingBaseline);
  const stats = new Map(b?.steps.map((s) => [stepKey(s), s]));
  if (data.report.integrity !== "verified" || data.steps.truncated)
    issues.push({ reason: "incomplete-evidence" });
  if (b && !compiled.rules.some((r) => r.executionTime)) throw new Error("timing rule required");
  if (b && options.profile && b.profile !== options.profile)
    issues.push({ reason: "timing-baseline-profile-mismatch" });
  if (environmentDifferences(b?.samples[0]?.environment, data.report.recordingEnvironment).length)
    issues.push({ reason: "timing-baseline-environment-mismatch" });
  if (options.requireCompleteCoverage === true && analysis.workflow !== "complete")
    issues.push({ reason: "incomplete-workflow" });
  for (const step of analysis.steps) {
    const rule = selectRule(compiled, step, step.observed ? seen : undefined);
    if (!rule) continue;
    const scope = { rule: rule.number, stepId: step.stepId };
    if (!step.observed || step.status === "blocked") {
      if (options.requireCompleteCoverage) issues.push({ ...scope, reason: "incomplete-scope" });
      if (!step.observed) continue;
    }
    const m = data.steps.entries.get(stepKey(step))?.metrics;
    if (
      (rule.maxQueueWaitIncreaseMs !== undefined && m?.queueWaitMs === undefined) ||
      (!m &&
        (rule.executionTime ||
          rule.maxAdditionalAttempts !== undefined ||
          rule.maxRetryWaitIncreaseMs !== undefined))
    )
      issues.push({ ...scope, reason: "missing-metrics" });
    if (requireFirstAttempt && m?.firstAttemptMs === undefined) missingAttempts.push(step);
    if (rule.executionTime) {
      const reason = timingEvidenceIssue(
        rule.executionTime,
        b !== undefined,
        stats.get(stepKey(step)),
      );
      if (reason) issues.push({ ...scope, reason });
    }
  }
  for (const rule of compiled.rules)
    if (!seen.has(rule.number)) issues.push({ reason: "missing-scope", rule: rule.number });
  return { ready: !issues.length && !missingAttempts.length, issues, missingAttempts, analysis };
}
