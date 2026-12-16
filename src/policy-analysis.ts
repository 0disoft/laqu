import {
  policyV1,
  preflightRecordingPolicy,
  explainRecordingPolicy,
  type RecordingComparisonPolicy,
  type RecordingComparisonReport,
} from "./journal-report.js";
import { compileRecordingPolicy, selectRule } from "./recording-policy.js";
import type { TimingBaseline } from "./samples.js";
import type { Source } from "./verify.js";
import { stepKey } from "./workflow-comparison.js";
import type { LaquWorkflowStepIdentity } from "./events.js";

function selector(policy: RecordingComparisonPolicy) {
  const compiled = compileRecordingPolicy(policyV1(policy, false), true);
  return (step: LaquWorkflowStepIdentity) => {
    const seen = new Set<number>();
    const rule = selectRule(compiled, step, seen);
    return { rule: rule?.number ?? null, shadowed: [...seen].filter((n) => n !== rule?.number) };
  };
}
export async function recordingPolicyCoverage(input: Source, policy: RecordingComparisonPolicy) {
  const select = selector(policy);
  const result = await preflightRecordingPolicy(input, policy, {
    requireCompleteCoverage: "selected",
  });
  return {
    schema: "laqu.policy-coverage" as const,
    version: 1 as const,
    ready: result.ready,
    issues: result.issues,
    missingAttempts: result.missingAttempts,
    steps: result.analysis.steps.map((step) => ({ ...step, ...select(step) })),
  };
}
export function diffRecordingPolicies(
  report: RecordingComparisonReport,
  before: RecordingComparisonPolicy,
  after: RecordingComparisonPolicy,
  timing?: { timingBaseline: TimingBaseline; profile: string },
) {
  function evaluate(policy: RecordingComparisonPolicy) {
    const select = selector(policy);
    const explanation = explainRecordingPolicy(
      report,
      policy,
      policy.rules.some((r) => r.executionTime) ? timing : undefined,
    );
    const { decision } = explanation;
    const skippedAttempts =
      policy.attemptPolicy !== undefined && decision.attemptChecks.length === 0;
    const checks = new Map<string, Array<{ check: string; status: string }>>();
    for (const check of [...explanation.checks, ...decision.attemptChecks]) {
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
    const unresolved = new Set(explanation.unresolvedSteps.map(stepKey));
    return {
      decision,
      step(identity: LaquWorkflowStepIdentity) {
        const { rule } = select(identity);
        const id = stepKey(identity),
          outcomes = checks.get(id) ?? [];
        const status =
          rule === null
            ? "unselected"
            : unresolved.has(id) ||
                !outcomes.length ||
                outcomes.some((c) => c.status === "blocked" || c.status === "indeterminate")
              ? "indeterminate"
              : outcomes.some((c) => c.status === "regression")
                ? "regression"
                : skippedAttempts
                  ? "indeterminate"
                  : "pass";
        return { rule, status, checks: outcomes };
      },
    };
  }
  const a = evaluate(before),
    b = evaluate(after);
  return {
    schema: "laqu.policy-diff" as const,
    version: 1 as const,
    before: a.decision,
    after: b.decision,
    steps: [...report.steps.matched, ...report.steps.unresolved].map(
      ({ workflowKey, workflowPath, invocationKey, stepId }) => {
        const identity = {
          workflowKey,
          stepId,
          ...(workflowPath && { workflowPath }),
          ...(invocationKey && { invocationKey }),
        };
        const left = a.step(identity),
          right = b.step(identity);
        return { ...identity, before: left, after: right, changed: left.status !== right.status };
      },
    ),
  };
}
