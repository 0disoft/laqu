import { createHash } from "node:crypto";
import {
  analyzeRecording,
  type RecordingAnalysis,
  type RecordingAnalysisOptions,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
import {
  compileRecordingPolicy,
  policyTimesStep,
  type CompiledPolicy,
  type RecordingComparisonPolicy,
} from "./recording-policy.js";
import { defaultStepIdentityLimits, defaultStepRetention } from "./workflow-comparison.js";
import {
  baselineReadiness,
  compileTimingBaseline,
  createTimingBaseline,
  maxTimingRecordings,
  timingProfile,
} from "./timing-baseline.js";

export interface RecordingBaselineOptions extends RecordingInspectionOptions {
  readonly profile: string;
  readonly policy?: RecordingComparisonPolicy;
}
export async function timingSample(
  label: string,
  policy: CompiledPolicy | undefined,
  read: (analysis: RecordingAnalysisOptions) => Promise<RecordingAnalysis>,
) {
  const hash = createHash("sha256");
  const { steps, report } = await read({
    stepRetention: defaultStepRetention,
    stepScope:
      policy === undefined
        ? undefined
        : { ...defaultStepIdentityLimits, includes: (step) => policyTimesStep(policy, step) },
    onEvent: (event) => {
      hash.update(JSON.stringify(event)).update("\n");
    },
  });
  if (!steps?.final) throw new Error(label + ": missing final summary");
  if (steps.truncated) throw new Error(label + ": truncated step evidence");
  return { digest: hash.digest("hex"), steps, environment: report.recordingEnvironment };
}
type RecordingSource = AsyncIterable<Uint8Array | string>;
export async function createRecordingTimingBaseline(
  recordings: Iterable<RecordingSource> | AsyncIterable<RecordingSource>,
  options: RecordingBaselineOptions,
) {
  const profile = timingProfile(options.profile);
  const policy = options.policy === undefined ? undefined : compileRecordingPolicy(options.policy);
  if (policy && !policy.rules.some((rule) => rule.executionTime))
    throw new Error("baseline requires at least one execution-time rule");
  options.signal?.throwIfAborted();
  async function* samples() {
    let count = 0;
    for await (const source of recordings) {
      options.signal?.throwIfAborted();
      if (++count > maxTimingRecordings) throw new Error("too many recordings");
      yield await timingSample("recording " + count, policy, (analysis) =>
        analyzeRecording(source, options, analysis),
      );
    }
    if (!count) throw new Error("at least one recording is required");
  }
  return createTimingBaseline(profile, samples());
}
export function validateRecordingTimingBaseline(
  value: unknown,
  options: { profile?: string } = {},
) {
  return baselineReadiness(
    compileTimingBaseline(
      value,
      options.profile === undefined ? undefined : timingProfile(options.profile),
    ),
  );
}
