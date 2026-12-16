import { environmentDifferences } from "./recording-environment.js";
import type { LaquWorkflowStepIdentity } from "./events.js";
import type { RecordingComparisonReport } from "./recording-inspection.js";
import {
  compileTimingBaseline,
  timingProfile,
  minTimingSamples,
  type TimingBaselineEvaluation,
  type TimingStepStats,
} from "./timing-baseline.js";
import { stepKey, type RecordingStepComparison } from "./workflow-comparison.js";

export interface RecordingPolicyRule {
  readonly workflowKey: string;
  /** Omit to target all steps in this workflow. An exact step rule takes precedence. */
  readonly stepId?: string;
  readonly failOnNewFailure?: boolean;
  readonly maxAdditionalAttempts?: number;
  readonly maxQueueWaitIncreaseMs?: number;
  readonly maxRetryWaitIncreaseMs?: number;
  readonly executionTime?: {
    readonly maxIncreaseMs: number;
    readonly maxIncreasePercent: number;
    readonly madMultiplier?: number;
    readonly maxRelativeMad?: number;
  };
}

export interface RecordingComparisonPolicy {
  readonly version: 1;
  readonly rules: readonly RecordingPolicyRule[];
}

export type RecordingPolicyIssue =
  | { readonly reason: RecordingEvidenceIssue }
  | {
      readonly rule: number;
      readonly workflowKey: string;
      readonly stepId?: string;
      readonly reason: "missing-scope";
    }
  | (LaquWorkflowStepIdentity & {
      readonly rule: number;
      readonly reason:
        | "unresolved-step"
        | "missing-metrics"
        | "missing-timing-statistics"
        | "unstable-baseline";
    });

type MatchedStep = RecordingStepComparison["matched"][number];
type UnresolvedStep = RecordingStepComparison["unresolved"][number];
type RecordingEvidenceIssue =
  | "missing-final-summary"
  | "missing-step-comparison"
  | "truncated-steps";

export type RecordingPolicyViolation = LaquWorkflowStepIdentity & { readonly rule: number } & (
    | {
        readonly check: "new-failure";
        readonly baseline: MatchedStep["baselineStatus"];
        readonly candidate: "failed";
      }
    | {
        readonly check: "additional-attempts" | "execution-time" | "queue-wait" | "retry-wait";
        readonly baseline: number;
        readonly candidate: number;
      }
  );

export interface RecordingPolicyDecision {
  readonly schema: "laqu.compare-decision";
  readonly version: 1;
  readonly status: "pass" | "regression" | "indeterminate";
  readonly issues: readonly RecordingPolicyIssue[];
  readonly violations: readonly RecordingPolicyViolation[];
}

type RuleStep = LaquWorkflowStepIdentity & { readonly rule: number };

export type RecordingPolicyCheck = RuleStep &
  (
    | {
        readonly check: "new-failure";
        readonly status: "pass" | "regression";
        readonly baseline: MatchedStep["baselineStatus"];
        readonly candidate: MatchedStep["candidateStatus"];
      }
    | ({
        readonly status: "pass" | "regression" | "blocked";
        readonly baseline: number | null;
        readonly candidate: number | null;
      } & (
        | {
            readonly check: "additional-attempts";
            readonly increase: number | null;
            readonly maxAdditionalAttempts: number;
          }
        | {
            readonly check: "queue-wait" | "retry-wait";
            readonly increaseMs: number | null;
            readonly maxIncreaseMs: number;
          }
        | {
            readonly check: "execution-time";
            readonly increaseMs: number | null;
            readonly increasePercent: number | null;
            readonly maxIncreaseMs: number;
            readonly maxIncreasePercent: number;
            readonly madMultiplier?: number;
            readonly maxRelativeMad?: number;
          }
      ))
  );

type InputEvidence = { readonly hasFinalSummary: boolean; readonly stepsTruncated: boolean | null };
type UnresolvedEvidence = RuleStep & {
  readonly baseline: Readonly<UnresolvedStep["baseline"]>;
  readonly candidate: Readonly<UnresolvedStep["candidate"]>;
};

export interface RecordingPolicyExplanation {
  readonly schema: "laqu.compare-explanation";
  readonly version: 1;
  readonly decision: RecordingPolicyDecision;
  readonly inputs: { readonly baseline: InputEvidence; readonly candidate: InputEvidence };
  readonly checks: readonly RecordingPolicyCheck[];
  readonly unresolvedSteps: readonly UnresolvedEvidence[];
}

type TimingIssue = RuleStep & {
  readonly reason:
    | "timing-baseline-environment-mismatch"
    | "timing-baseline-profile-mismatch"
    | "missing-timing-baseline-step"
    | "insufficient-timing-samples";
};

export type PolicyDecisionWithTiming = Omit<RecordingPolicyDecision, "issues"> & {
  readonly issues: readonly (RecordingPolicyIssue | TimingIssue)[];
};

type CheckWithTiming = RecordingPolicyCheck & { readonly timingBaseline?: TimingStepStats | null };

export type PolicyExplanationWithTiming = Omit<
  RecordingPolicyExplanation,
  "checks" | "decision"
> & {
  readonly decision: PolicyDecisionWithTiming;
  readonly checks: readonly CheckWithTiming[];
  readonly timingBaseline?: Omit<TimingBaselineEvaluation, "byStep"> & {
    environmentDifferences?: string[];
  };
};

export interface ExplanationDetails {
  readonly checks: CheckWithTiming[];
  readonly unresolvedSteps: UnresolvedEvidence[];
}

interface CompiledRule extends RecordingPolicyRule {
  workflowPath?: readonly string[];
  invocationKey?: string;
  readonly number: number;
}

interface WorkflowRules {
  defaultRule?: CompiledRule;
  readonly steps: Map<string, CompiledRule>;
}

export interface CompiledPolicy {
  selectors?: ReadonlyMap<string, CompiledRule>;
  readonly rules: readonly CompiledRule[];
  readonly workflows: ReadonlyMap<string, WorkflowRules>;
  readonly requiresMetrics: boolean;
}

export function ruleForStep(
  workflow: WorkflowRules | undefined,
  stepId: string,
): CompiledRule | undefined {
  return workflow?.steps.get(stepId) ?? workflow?.defaultRule;
}

export function policyIncludesStep(
  policy: CompiledPolicy,
  { workflowKey, stepId }: LaquWorkflowStepIdentity,
): boolean {
  return ruleForStep(policy.workflows.get(workflowKey), stepId) !== undefined;
}

export function policyTimesStep(
  policy: CompiledPolicy,
  { workflowKey, stepId }: LaquWorkflowStepIdentity,
): boolean {
  return ruleForStep(policy.workflows.get(workflowKey), stepId)?.executionTime !== undefined;
}

export interface RecordingTimingOptions {
  readonly timingBaseline: unknown;
  readonly profile: string;
}
/** Apply a policy to a comparison report without modifying it or reading recordings again. */
export function evaluateRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
): RecordingPolicyDecision;
export function evaluateRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options: RecordingTimingOptions,
): PolicyDecisionWithTiming;
export function evaluateRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options?: RecordingTimingOptions,
): PolicyDecisionWithTiming {
  const compiled = compileRecordingPolicy(policy);
  if (options && !compiled.rules.some((rule) => rule.executionTime))
    throw new Error("timing baseline requires at least one execution-time rule");
  return evaluateCompiledRecordingPolicy(
    report,
    compiled,
    options === undefined
      ? undefined
      : compileTimingBaseline(options.timingBaseline, timingProfile(options.profile)),
  );
}

/** Explain policy checks and input evidence using the same verdict as evaluateRecordingPolicy. */
export function explainRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
): RecordingPolicyExplanation;
export function explainRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options: RecordingTimingOptions,
): PolicyExplanationWithTiming;
export function explainRecordingPolicy(
  report: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
  options?: RecordingTimingOptions,
): PolicyExplanationWithTiming {
  const compiled = compileRecordingPolicy(policy);
  if (options && !compiled.rules.some((rule) => rule.executionTime))
    throw new Error("timing baseline requires at least one execution-time rule");
  return explainCompiledRecordingPolicy(
    report,
    compiled,
    options === undefined
      ? undefined
      : compileTimingBaseline(options.timingBaseline, timingProfile(options.profile)),
  );
}

export function explainCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
): RecordingPolicyExplanation;
export function explainCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
  timing: TimingBaselineEvaluation | undefined,
): PolicyExplanationWithTiming;
export function explainCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
  timing?: TimingBaselineEvaluation,
): PolicyExplanationWithTiming {
  const details: ExplanationDetails = { checks: [], unresolvedSteps: [] };
  const decision = evaluateCompiledRecordingPolicy(report, policy, timing, details);
  return {
    schema: "laqu.compare-explanation",
    version: 1,
    decision,
    inputs: {
      baseline: {
        hasFinalSummary: report.baseline.hasFinalSummary,
        stepsTruncated: report.steps?.baselineTruncated ?? null,
      },
      candidate: {
        hasFinalSummary: report.candidate.hasFinalSummary,
        stepsTruncated: report.steps?.candidateTruncated ?? null,
      },
    },
    ...(timing === undefined
      ? {}
      : {
          timingBaseline: {
            profile: timing.profile,
            candidateProfile: timing.candidateProfile,
            recordingCount: timing.recordingCount,
            ...(timing.environment
              ? {
                  environment: timing.environment,
                  environmentDifferences: environmentDifferences(
                    timing.environment,
                    report.candidate.recordingEnvironment,
                  ),
                }
              : {}),
          },
        }),
    ...details,
  };
}

export function recordingComparisonEvidence({
  baseline,
  candidate,
  steps,
}: RecordingComparisonReport):
  | { steps: RecordingStepComparison }
  | { reason: RecordingEvidenceIssue } {
  if (!baseline.hasFinalSummary || !candidate.hasFinalSummary)
    return { reason: "missing-final-summary" };
  if (steps === undefined) return { reason: "missing-step-comparison" };
  if (steps.baselineTruncated || steps.candidateTruncated) return { reason: "truncated-steps" };
  return { steps };
}

export function isNewStepFailure(step: MatchedStep): boolean {
  return step.baselineStatus !== "failed" && step.candidateStatus === "failed";
}

export function evaluateCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
): RecordingPolicyDecision;
export function evaluateCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
  timing: TimingBaselineEvaluation | undefined,
  details?: ExplanationDetails,
): PolicyDecisionWithTiming;
export function evaluateCompiledRecordingPolicy(
  report: RecordingComparisonReport,
  policy: CompiledPolicy,
  timing?: TimingBaselineEvaluation,
  details?: ExplanationDetails,
): PolicyDecisionWithTiming {
  return decideEvidence(
    recordingComparisonEvidence(report),
    report.candidate.recordingEnvironment,
    policy,
    timing,
    details,
  );
}
export function decideEvidence(
  evidence: ReturnType<typeof recordingComparisonEvidence>,
  env: RecordingComparisonReport["candidate"]["recordingEnvironment"],
  policy: CompiledPolicy,
  timing?: TimingBaselineEvaluation,
  details?: ExplanationDetails,
  only?: CompiledRule,
): PolicyDecisionWithTiming {
  const issues: (RecordingPolicyIssue | TimingIssue)[] = [];
  const violations: RecordingPolicyViolation[] = [];
  if ("reason" in evidence) issues.push(evidence);
  else {
    const seenRules = new Set<number>();
    const { matched, unresolved } = evidence.steps;
    function ruleFor(step: LaquWorkflowStepIdentity) {
      return selectRule(policy, step, seenRules);
    }
    const environmentMismatch =
      timing?.environment !== undefined &&
      environmentDifferences(timing.environment, env).length > 0;
    for (const step of matched) {
      const rule = ruleFor(step);
      if (rule !== undefined)
        checkMatchedStep(
          step,
          rule,
          issues,
          violations,
          timing,
          environmentMismatch,
          details?.checks,
        );
    }
    for (const step of unresolved) {
      const rule = ruleFor(step);
      if (rule === undefined) continue;
      const scope = {
        rule: rule.number,
        workflowKey: step.workflowKey,
        stepId: step.stepId,
        ...(step.invocationKey !== undefined && {
          invocationKey: step.invocationKey,
          workflowPath: step.workflowPath ?? [],
        }),
      };
      issues.push({ ...scope, reason: "unresolved-step" });
      details?.unresolvedSteps.push({
        ...scope,
        baseline: { ...step.baseline },
        candidate: { ...step.candidate },
      });
    }
    for (const { number, workflowKey, stepId } of only ? [only] : policy.rules) {
      if (!seenRules.has(number))
        issues.push({
          rule: number,
          workflowKey,
          ...(stepId === undefined ? {} : { stepId }),
          reason: "missing-scope",
        });
    }
  }

  return {
    schema: "laqu.compare-decision",
    version: 1,
    status: issues.length > 0 ? "indeterminate" : violations.length > 0 ? "regression" : "pass",
    issues,
    violations,
  };
}

function checkMatchedStep(
  step: MatchedStep,
  rule: CompiledRule,
  issues: (RecordingPolicyIssue | TimingIssue)[],
  violations: RecordingPolicyViolation[],
  timing: TimingBaselineEvaluation | undefined,
  environmentMismatch: boolean,
  checks?: CheckWithTiming[],
): void {
  const scope = {
    rule: rule.number,
    workflowKey: step.workflowKey,
    stepId: step.stepId,
    ...(step.invocationKey !== undefined && {
      invocationKey: step.invocationKey,
      workflowPath: step.workflowPath ?? [],
    }),
  };
  if (rule.failOnNewFailure) {
    const regression = isNewStepFailure(step);
    if (regression)
      violations.push({
        ...scope,
        check: "new-failure",
        baseline: step.baselineStatus,
        candidate: "failed",
      });
    checks?.push({
      ...scope,
      check: "new-failure",
      status: regression ? "regression" : "pass",
      baseline: step.baselineStatus,
      candidate: step.candidateStatus,
    });
  }

  const { maxAdditionalAttempts, executionTime } = rule;
  const waitRules = [
    ["queue-wait", "queueWaitMs", rule.maxQueueWaitIncreaseMs],
    ["retry-wait", "retryWaitMs", rule.maxRetryWaitIncreaseMs],
  ] as const;
  const baseline = step.metrics?.baseline ?? null;
  const candidate = step.metrics?.candidate ?? null;
  const measured = baseline !== null && candidate !== null;
  let missing =
    (maxAdditionalAttempts !== undefined && !measured) ||
    (executionTime !== undefined && (candidate === null || (!timing && baseline === null)));
  for (const [check, field, limit] of waitRules) {
    if (limit === undefined) continue;
    const left = baseline?.[field] ?? null,
      right = candidate?.[field] ?? null;
    const increaseMs = left === null || right === null ? null : right - left;
    missing ||= increaseMs === null;
    const regression = increaseMs !== null && increaseMs > limit;
    if (regression && left !== null && right !== null)
      violations.push({ ...scope, check, baseline: left, candidate: right });
    checks?.push({
      ...scope,
      check,
      status: increaseMs === null ? "blocked" : regression ? "regression" : "pass",
      baseline: left,
      candidate: right,
      increaseMs,
      maxIncreaseMs: limit,
    });
  }
  if (missing) issues.push({ ...scope, reason: "missing-metrics" });

  if (maxAdditionalAttempts !== undefined) {
    const increase = measured ? candidate.attempts - baseline.attempts : null;
    const regression = increase !== null && increase > maxAdditionalAttempts;
    if (measured && regression)
      violations.push({
        ...scope,
        check: "additional-attempts",
        baseline: baseline.attempts,
        candidate: candidate.attempts,
      });
    checks?.push({
      ...scope,
      check: "additional-attempts",
      status: regression ? "regression" : measured ? "pass" : "blocked",
      baseline: baseline?.attempts ?? null,
      candidate: candidate?.attempts ?? null,
      increase,
      maxAdditionalAttempts,
    });
  }
  if (executionTime !== undefined) {
    const stats = timing?.byStep.get(stepKey(step));
    const reason =
      timing && timing.profile !== timing.candidateProfile
        ? "timing-baseline-profile-mismatch"
        : environmentMismatch
          ? "timing-baseline-environment-mismatch"
          : timingEvidenceIssue(executionTime, timing !== undefined, stats);
    if (reason) issues.push({ ...scope, reason });
    const referenceMs = reason ? null : (stats?.medianExecutionMs ?? baseline?.executionMs ?? null);
    const candidateMs = candidate?.executionMs ?? null;
    const { increaseMs, percent, regression } = executionIncrease(
      referenceMs,
      candidateMs,
      executionTime,
      stats,
    );
    if (referenceMs !== null && candidateMs !== null && regression)
      violations.push({
        ...scope,
        check: "execution-time",
        baseline: referenceMs,
        candidate: candidateMs,
      });
    if (checks !== undefined) {
      checks.push({
        ...scope,
        check: "execution-time",
        status: regression ? "regression" : increaseMs !== null ? "pass" : "blocked",
        baseline: referenceMs,
        candidate: candidateMs,
        increaseMs,
        increasePercent: percent !== null && Number.isFinite(percent) ? percent : null,
        ...executionTime,
        ...(timing === undefined ? {} : { timingBaseline: stats ?? null }),
      });
    }
  }
}

export function compileRecordingPolicy(value: unknown, native = false): CompiledPolicy {
  const input = policyObject(value, "policy", ["version", "rules"]);
  if (input["version"] !== 1) throw new Error("policy.version must be 1");
  const source = input["rules"];
  if (!Array.isArray(source) || source.length === 0)
    throw new Error("policy.rules must be a non-empty array");
  const workflows = new Map<string, WorkflowRules>();
  const rules: CompiledRule[] = [];
  const selectors = new Map<string, CompiledRule>();
  const intersections = new Set<string>();
  let requiresMetrics = false;
  for (const [index, value] of source.entries()) {
    const path = `policy.rules[${index}]`;
    const item = policyObject(value, path, [
      ...(native ? ["workflowPath", "invocationKey"] : []),
      "workflowKey",
      "stepId",
      "failOnNewFailure",
      "maxAdditionalAttempts",
      "maxQueueWaitIncreaseMs",
      "maxRetryWaitIncreaseMs",
      "executionTime",
    ]);
    const workflowKey = policyIdentity(item["workflowKey"], `${path}.workflowKey`);
    const stepId =
      item["stepId"] === undefined ? undefined : policyIdentity(item["stepId"], `${path}.stepId`);
    const failOnNewFailure = item["failOnNewFailure"];
    if (failOnNewFailure !== undefined && typeof failOnNewFailure !== "boolean")
      throw new Error(`${path}.failOnNewFailure must be a boolean`);
    const attempts = item["maxAdditionalAttempts"];
    const maxAdditionalAttempts =
      attempts === undefined
        ? undefined
        : policyThreshold(attempts, `${path}.maxAdditionalAttempts`, true);
    const waits: { maxQueueWaitIncreaseMs?: number; maxRetryWaitIncreaseMs?: number } = {};
    for (const name of ["maxQueueWaitIncreaseMs", "maxRetryWaitIncreaseMs"] as const)
      if (item[name] !== undefined) waits[name] = policyThreshold(item[name], path + "." + name);
    const hasWait = Object.keys(waits).length > 0;
    let executionTime: RecordingPolicyRule["executionTime"];
    if (item["executionTime"] !== undefined) {
      const timePath = `${path}.executionTime`;
      const time = policyObject(item["executionTime"], timePath, [
        "maxIncreaseMs",
        "maxIncreasePercent",
        "madMultiplier",
        "maxRelativeMad",
      ]);
      executionTime = {
        ...(time["madMultiplier"] === undefined
          ? {}
          : { madMultiplier: policyThreshold(time["madMultiplier"], timePath + ".madMultiplier") }),
        ...(time["maxRelativeMad"] === undefined
          ? {}
          : {
              maxRelativeMad: policyThreshold(time["maxRelativeMad"], timePath + ".maxRelativeMad"),
            }),
        maxIncreaseMs: policyThreshold(time["maxIncreaseMs"], `${timePath}.maxIncreaseMs`),
        maxIncreasePercent: policyThreshold(
          time["maxIncreasePercent"],
          `${timePath}.maxIncreasePercent`,
        ),
      };
    }
    if (
      !hasWait &&
      failOnNewFailure !== true &&
      maxAdditionalAttempts === undefined &&
      executionTime === undefined
    )
      throw new Error(`${path} must enable at least one check`);

    const rule: CompiledRule = {
      number: index + 1,
      ...waits,
      workflowKey,
      ...(stepId === undefined ? {} : { stepId }),
      ...(failOnNewFailure === undefined ? {} : { failOnNewFailure }),
      ...(maxAdditionalAttempts === undefined ? {} : { maxAdditionalAttempts }),
      ...(executionTime === undefined ? {} : { executionTime }),
    };
    if (native) {
      if (item["workflowPath"] !== undefined) {
        const parts = item["workflowPath"];
        if (!Array.isArray(parts)) throw new Error("invalid workflow path");
        rule.workflowPath = Array.from(parts, (v) => policyIdentity(v, path + ".workflowPath"));
      }
      if (item["invocationKey"] !== undefined)
        rule.invocationKey = policyIdentity(item["invocationKey"], path + ".invocationKey");
      // For each equally specific shape, only shared fields can distinguish the two rules.
      const values = [stepId, rule.invocationKey, rule.workflowPath];
      const mask = values.reduce<number>((m, v, i) => (v === undefined ? m : m | (1 << i)), 0);
      const peers = [[0], [1, 2, 4], [3, 5, 6], [7]].find((group) => group.includes(mask))!;
      for (const peer of peers) {
        const shared = values.filter((_, i) => ((1 << i) & peer & mask) !== 0);
        if (intersections.has(JSON.stringify([workflowKey, peer, mask, shared])))
          throw new Error("overlapping policy selectors at equal specificity");
        intersections.add(JSON.stringify([workflowKey, mask, peer, shared]));
      }
      selectors.set(
        JSON.stringify([workflowKey, rule.workflowPath, rule.invocationKey, stepId]),
        rule,
      );
      rules.push(rule);
      requiresMetrics ||=
        hasWait || maxAdditionalAttempts !== undefined || executionTime !== undefined;
      continue;
    }
    let workflow = workflows.get(workflowKey);
    if (workflow === undefined) {
      workflow = { steps: new Map() };
      workflows.set(workflowKey, workflow);
    }
    if (stepId === undefined) {
      if (workflow.defaultRule !== undefined) throw new Error(`${path} duplicates a workflow rule`);
      workflow.defaultRule = rule;
    } else {
      if (workflow.steps.has(stepId)) throw new Error(`${path} duplicates a step rule`);
      workflow.steps.set(stepId, rule);
    }
    rules.push(rule);
    requiresMetrics ||=
      hasWait || maxAdditionalAttempts !== undefined || executionTime !== undefined;
  }
  return { rules, workflows, requiresMetrics, ...(native && { selectors }) };
}

function policyObject(
  value: unknown,
  field: string,
  keys: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${field} must be an object`);
  for (const key of Object.keys(value))
    if (!keys.includes(key)) throw new Error(`${field} has an unknown property`);
  return value as Record<string, unknown>;
}

function policyIdentity(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(`${field} must be a non-empty string`);
  return value;
}

function policyThreshold(value: unknown, field: string, integer = false): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    (integer && !Number.isSafeInteger(value))
  )
    throw new Error(
      `${field} must be a non-negative ${integer ? "safe integer" : "finite number"}`,
    );
  return value;
}

export function executionIncrease(
  referenceMs: number | null,
  candidateMs: number | null,
  executionTime: NonNullable<RecordingPolicyRule["executionTime"]>,
  stats?: TimingStepStats,
) {
  const increaseMs =
    referenceMs !== null && candidateMs !== null ? candidateMs - referenceMs : null;
  let percent = null;
  if (increaseMs !== null && referenceMs !== null && referenceMs !== 0) {
    // Compare in policy units so an exact limit like 7 ms per 1000 ms stays at 0.7%.
    const scaled = increaseMs * 100;
    percent = Number.isFinite(scaled) ? scaled / referenceMs : (increaseMs / referenceMs) * 100;
  }
  const regression =
    increaseMs !== null &&
    increaseMs > executionTime.maxIncreaseMs &&
    (executionTime.madMultiplier === undefined ||
      (stats !== undefined &&
        (stats.madExecutionMs === 0 ||
          executionTime.madMultiplier === 0 ||
          increaseMs / stats.madExecutionMs > executionTime.madMultiplier))) &&
    (percent === null || percent > executionTime.maxIncreasePercent);
  return { increaseMs, percent, regression };
}

export function timingEvidenceIssue(
  rule: NonNullable<RecordingPolicyRule["executionTime"]>,
  hasBaseline: boolean,
  stats: TimingStepStats | undefined,
) {
  if (!hasBaseline) {
    if (rule.madMultiplier !== undefined || rule.maxRelativeMad !== undefined)
      return "missing-timing-statistics";
    return;
  }
  if (!stats) return "missing-timing-baseline-step";
  if (stats.sampleCount < minTimingSamples) return "insufficient-timing-samples";
  if (unstableTiming(stats, rule.maxRelativeMad)) return "unstable-baseline";
  return undefined;
}

export function unstableTiming(stats: TimingStepStats, maxRelativeMad: number | undefined) {
  if (maxRelativeMad === undefined) return false;
  return stats.medianExecutionMs === 0
    ? stats.madExecutionMs > 0
    : stats.madExecutionMs / stats.medianExecutionMs > maxRelativeMad;
}

export function selectRule(
  policy: CompiledPolicy,
  step: {
    workflowKey: string;
    stepId: string;
    workflowPath?: readonly string[] | undefined;
    invocationKey?: string | undefined;
  },
  seen?: Set<number>,
) {
  if (!policy.selectors) {
    const w = policy.workflows.get(step.workflowKey);
    if (w?.defaultRule) seen?.add(w.defaultRule.number);
    const r = ruleForStep(w, step.stepId);
    if (r) seen?.add(r.number);
    return r;
  }
  let best: CompiledRule | undefined;
  for (const mask of [7, 6, 5, 3, 4, 2, 1, 0]) {
    const r = policy.selectors.get(
      JSON.stringify([
        step.workflowKey,
        mask & 4 ? step.workflowPath : null,
        mask & 2 ? step.invocationKey : null,
        mask & 1 ? step.stepId : null,
      ]),
    );
    if (r) {
      best ??= r;
      seen?.add(r.number);
      if (!seen) return r;
    }
  }
  return best;
}
