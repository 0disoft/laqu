import { Verifier, readEventRecords, type Source } from "./verify.js";
import { RecordingState } from "./recording-state.js";
import { compareWorkflowSteps, collectWorkflowSteps } from "./workflow-comparison.js";
import {
  evaluateRecordingPolicy as decide,
  compileRecordingPolicy,
  type RecordingPolicyRule,
} from "./recording-policy.js";
import {
  evaluateRecordingComparison as evaluate,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
export type { RecordingInspectionOptions };
export type RecordingComparisonPolicy = { version: 2; rules: readonly RecordingPolicyRule[] };
export function policyV1(policy: RecordingComparisonPolicy) {
  if (policy.version !== 2) throw new Error("expected policy version 2");
  const result = { ...policy, version: 1 as const };
  compileRecordingPolicy(result);
  return result;
}
export async function analyze(source: Source, options: RecordingInspectionOptions) {
  const verifier = new Verifier();
  const { maxTasks = 1000, maxRetainedBytes = 16777216, signal } = options;
  for (const n of [maxTasks, maxRetainedBytes])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid retention limit");
  const state = new RecordingState({ maxTasks, maxBytes: maxRetainedBytes });
  for await (const { projection, line, bytes } of readEventRecords(source, options, verifier)) {
    signal?.throwIfAborted();
    if (projection) state.applyRecord({ event: projection, line, bytes });
  }
  if (!verifier.sequence) throw new Error("missing run.started");
  const report = {
    ...state.inspect(),
    version: 2 as const,
    runId: verifier.runId,
    producerId: verifier.producerId,
    integrity: verifier.integrity,
    digest: verifier.digest,
    sequence: verifier.sequence,
  };
  return { report, steps: collectWorkflowSteps(state) };
}
export async function inspectRecording(source: Source, options: RecordingInspectionOptions = {}) {
  return (await analyze(source, options)).report;
}
export type RecordingInspectionReport = Awaited<ReturnType<typeof inspectRecording>>;
export async function compareRecordings(
  left: Source,
  right: Source,
  options: RecordingInspectionOptions = {},
) {
  const a = await analyze(left, options),
    b = await analyze(right, options);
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
function evidence(r: RecordingComparisonReport) {
  const side = (s: RecordingInspectionReport) => ({
    ...s,
    version: 1 as const,
    hasFinalSummary: s.integrity === "verified",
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
export function evaluateRecordingPolicy(
  r: RecordingComparisonReport,
  policy: RecordingComparisonPolicy,
) {
  return {
    ...decide(evidence(r), policyV1(policy)),
    version: 2 as const,
    integrity: [r.baseline.integrity, r.candidate.integrity],
  };
}
