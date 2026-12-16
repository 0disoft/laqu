import { environmentDifferences } from "./recording-environment.js";
import {
  unstableTiming,
  ruleForStep,
  executionIncrease,
  type CompiledPolicy,
} from "./recording-policy.js";
import {
  minTimingSamples,
  type TimingBaseline,
  type TimingBaselineEvaluation,
  type SampleQuality,
} from "./timing-baseline.js";
import { stepKey } from "./workflow-comparison.js";

export function compareRepeatedTiming(
  baseline: TimingBaselineEvaluation,
  candidate: TimingBaseline,
  policy: CompiledPolicy,
  quality: ReadonlyMap<string, SampleQuality>,
  native = false,
) {
  const differences = [
    ...new Set([
      ...environmentDifferences(baseline.environment, candidate.environment),
      ...(native ? environmentDifferences(candidate.environment, baseline.environment) : []),
    ]),
  ];
  const candidateSteps = new Map(candidate.steps.map((step) => [stepKey(step), step]));
  const keys = new Set([...baseline.byStep.keys(), ...quality.keys()]);
  const checks = [];
  const covered = new Set<number>();
  for (const key of [...keys].sort()) {
    const tuple = JSON.parse(key);
    const workflowKey: string = tuple[0],
      stepId: string = tuple.at(-1);
    const workflow = policy.workflows.get(workflowKey);
    const rule = ruleForStep(workflow, stepId);
    if (workflow?.defaultRule) covered.add(workflow.defaultRule.number);
    if (!rule?.executionTime) continue;
    covered.add(rule.number);
    const left = baseline.byStep.get(key),
      right = candidateSteps.get(key);
    const counts = quality.get(key);
    let reason: string | null = null;
    if (baseline.profile !== candidate.profile) reason = "timing-baseline-profile-mismatch";
    else if (differences.length) reason = "timing-baseline-environment-mismatch";
    else if (!left) reason = "missing-timing-baseline-step";
    else if (!counts || counts.accepted !== candidate.recordingCount)
      reason = "incomplete-candidate-samples";
    else if (!right || left.sampleCount < minTimingSamples || right.sampleCount < minTimingSamples)
      reason = "insufficient-timing-samples";
    else if (unstableTiming(left, rule.executionTime.maxRelativeMad)) reason = "unstable-baseline";
    else if (unstableTiming(right, rule.executionTime.maxRelativeMad))
      reason = "unstable-candidate";
    const { regression, increaseMs } = executionIncrease(
      left?.medianExecutionMs ?? null,
      right?.medianExecutionMs ?? null,
      rule.executionTime,
      left,
    );
    checks.push({
      workflowKey,
      stepId,
      ...(native && { workflowPath: tuple[1], invocationKey: tuple[2] }),
      rule: rule.number,
      baseline: left ?? null,
      candidate: right ?? null,
      quality: counts ?? null,
      missing: candidate.recordingCount - (counts?.observed ?? 0),
      increaseMs,
      limits: rule.executionTime,
      reason,
      status: reason ? "blocked" : regression ? "regression" : "pass",
    });
  }
  const missingRules = policy.rules
    .filter((rule) => rule.executionTime && !covered.has(rule.number))
    .map((rule) => rule.number);
  const status =
    !checks.length || missingRules.length || checks.some((c) => c.reason)
      ? "indeterminate"
      : checks.some((c) => c.status === "regression")
        ? "regression"
        : "pass";
  return {
    schema: "laqu.compare-timing",
    version: 1,
    status,
    profile: candidate.profile,
    baselineProfile: baseline.profile,
    environmentDifferences: differences,
    recordingCount: candidate.recordingCount,
    duplicatesIgnored: candidate.duplicatesIgnored,
    missingRules,
    checks,
  };
}
