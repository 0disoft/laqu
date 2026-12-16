import {
  environment,
  environmentDifferences,
  type RecordingEnvironment,
} from "./recording-environment.js";
import type { LaquWorkflowStepIdentity } from "./events.js";
import {
  stepIdentityFromKey,
  stepKey,
  defaultStepRetention,
  type WorkflowSteps,
} from "./workflow-comparison.js";

export const maxTimingRecordings = 100;
export const minTimingSamples = 5;
export const maxTimingArtifactBytes = 16_777_216;
const maxTimingKeyBytes = 1_048_576;

export interface TimingStepStats {
  readonly sampleCount: number;
  readonly medianExecutionMs: number;
  readonly madExecutionMs: number;
}

type TimingStep = LaquWorkflowStepIdentity & TimingStepStats;

export interface TimingBaseline {
  readonly schema: "laqu.timing-baseline";
  readonly version: 1;
  readonly profile: string;
  readonly environment?: RecordingEnvironment;
  readonly recordingCount: number;
  readonly duplicatesIgnored: number;
  readonly steps: readonly TimingStep[];
}

export interface TimingBaselineEvaluation {
  readonly profile: string;
  readonly environment?: RecordingEnvironment;
  readonly candidateProfile: string;
  readonly recordingCount: number;
  readonly byStep: ReadonlyMap<string, TimingStepStats>;
}

export function timingProfile(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || Buffer.byteLength(value) > 256)
    throw new Error("timing profile must be a non-empty string of at most 256 UTF-8 bytes");
  return value;
}

export interface SampleQuality extends LaquWorkflowStepIdentity {
  observed: number;
  accepted: number;
  failed: number;
  ambiguous: number;
  missingMetrics: number;
  notExecuted: number;
}
export async function createTimingBaseline(
  profile: string,
  recordings: AsyncIterable<{
    digest: string;
    steps: WorkflowSteps;
    environment?: RecordingEnvironment | undefined;
  }>,
  quality?: Map<string, SampleQuality>,
): Promise<TimingBaseline> {
  const seen = new Set<string>();
  const samples = new Map<string, { identity: LaquWorkflowStepIdentity; values: number[] }>();
  let duplicatesIgnored = 0;
  let qualityBytes = 0;
  let keyBytes = 0;
  let conditions: RecordingEnvironment | undefined;
  for await (const { digest, steps, environment: current } of recordings) {
    if (!seen.size) conditions = current;
    else if (
      environmentDifferences(conditions, current).length ||
      environmentDifferences(current, conditions).length
    )
      throw new Error("inconsistent recording environments");
    if (seen.has(digest)) {
      duplicatesIgnored++;
      continue;
    }
    seen.add(digest);
    for (const [key, { identity, status, ambiguous, metrics }] of steps.entries) {
      if (quality) {
        let counts = quality.get(key);
        if (!counts) {
          qualityBytes += Buffer.byteLength(key);
          if (qualityBytes > maxTimingKeyBytes || quality.size >= defaultStepRetention.maxTasks)
            throw new Error("timing diagnostic limit exceeded");
          counts = {
            ...identity,
            observed: 0,
            accepted: 0,
            failed: 0,
            ambiguous: 0,
            missingMetrics: 0,
            notExecuted: 0,
          };
          quality.set(key, counts);
        }
        counts.observed++;
        if (ambiguous) counts.ambiguous++;
        else if (status === "failed") counts.failed++;
        else if (status !== "succeeded" || metrics?.attempts === 0) counts.notExecuted++;
        else if (!metrics) counts.missingMetrics++;
        else counts.accepted++;
      }
      if (status !== "succeeded" || ambiguous || metrics === undefined || metrics.attempts === 0)
        continue;
      let sample = samples.get(key);
      if (sample === undefined) {
        keyBytes += Buffer.byteLength(key);
        if (samples.size >= defaultStepRetention.maxTasks || keyBytes > maxTimingKeyBytes)
          throw new Error("timing baseline step limit exceeded; select timing steps with --policy");
        sample = { identity, values: [] };
        samples.set(key, sample);
      }
      sample.values.push(metrics.executionMs);
    }
  }
  return {
    schema: "laqu.timing-baseline",
    version: 1,
    profile,
    recordingCount: seen.size,
    ...(conditions ? { environment: conditions } : {}),
    duplicatesIgnored,
    steps: [...samples.keys()].sort().map((key) => {
      const { identity, values } = samples.get(key)!;
      const medianExecutionMs = median(values);
      return {
        ...identity,
        sampleCount: values.length,
        medianExecutionMs,
        madExecutionMs: median(values.map((value) => Math.abs(value - medianExecutionMs))),
      };
    }),
  };
}

export function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  const upper = values[middle]!;
  if (values.length % 2 !== 0) return upper;
  const lower = values[middle - 1]!;
  return lower + (upper - lower) / 2;
}

export function compileTimingBaseline(
  value: unknown,
  candidateProfile?: string,
): TimingBaselineEvaluation {
  const input = object(value, "timing baseline");
  if (input["schema"] !== "laqu.timing-baseline" || input["version"] !== 1)
    throw new Error("timing baseline must have schema laqu.timing-baseline version 1");
  const profile = timingProfile(input["profile"]);
  const recordingCount = count(input["recordingCount"], "recordingCount", 1, maxTimingRecordings);
  count(input["duplicatesIgnored"], "duplicatesIgnored", 0, maxTimingRecordings - recordingCount);
  const entries = input["steps"];
  if (!Array.isArray(entries) || entries.length > defaultStepRetention.maxTasks)
    throw new Error(
      `timing baseline steps must be an array of at most ${defaultStepRetention.maxTasks} entries`,
    );
  const byStep = new Map<string, TimingStepStats>();
  let keyBytes = 0;
  for (const [index, entry] of entries.entries()) {
    const field = `timing baseline steps[${index}]`;
    const step = object(entry, field);
    const workflowKey = step["workflowKey"];
    const stepId = step["stepId"];
    if (
      typeof workflowKey !== "string" ||
      workflowKey.trim() === "" ||
      typeof stepId !== "string" ||
      stepId.trim() === ""
    )
      throw new Error(`${field} must have a non-empty workflow key and step ID`);
    const key = stepKey({ workflowKey, stepId });
    keyBytes += Buffer.byteLength(key);
    if (keyBytes > maxTimingKeyBytes) throw new Error("timing baseline step key limit exceeded");
    if (byStep.has(key)) throw new Error(`${field} duplicates a timing baseline step`);
    byStep.set(key, {
      sampleCount: count(step["sampleCount"], `steps[${index}].sampleCount`, 1, recordingCount),
      medianExecutionMs: duration(step["medianExecutionMs"], `${field}.medianExecutionMs`),
      madExecutionMs: duration(step["madExecutionMs"], `${field}.madExecutionMs`),
    });
  }
  return {
    ...(input["environment"] === undefined
      ? {}
      : { environment: environment(input["environment"]) }),
    profile,
    candidateProfile: candidateProfile ?? profile,
    recordingCount,
    byStep,
  };
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function count(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`timing baseline ${field} must be an integer between ${min} and ${max}`);
  return value;
}

function duration(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error(`${field} must be a non-negative finite number`);
  return value;
}

export function baselineReadiness(
  timing: TimingBaselineEvaluation,
  expected?: RecordingEnvironment,
  required: readonly { workflowKey: string; stepId?: string }[] = [],
) {
  const insufficientSteps = [];
  for (const [key, stats] of timing.byStep) {
    if (stats.sampleCount >= minTimingSamples) continue;
    const { workflowKey, stepId } = stepIdentityFromKey(key);
    insufficientSteps.push({ workflowKey, stepId, sampleCount: stats.sampleCount });
  }
  const differences = environmentDifferences(expected, timing.environment);
  const workflows = new Set<string>();
  for (const key of timing.byStep.keys()) workflows.add(stepIdentityFromKey(key).workflowKey);
  const missingSteps = required
    .filter(({ workflowKey, stepId }) =>
      stepId === undefined
        ? !workflows.has(workflowKey)
        : !timing.byStep.has(stepKey({ workflowKey, stepId })),
    )
    .map(({ workflowKey, stepId }) => ({ workflowKey, stepId }));
  const profileMatches = timing.profile === timing.candidateProfile;
  return {
    schema: "laqu.baseline-validation",
    version: 1,
    profile: timing.profile,
    profileMatches,
    recordingCount: timing.recordingCount,
    stepCount: timing.byStep.size,
    minSamples: minTimingSamples,
    insufficientSteps,
    environment: timing.environment,
    environmentDifferences: differences,
    missingSteps,
    ready:
      !differences.length &&
      !missingSteps.length &&
      profileMatches &&
      timing.byStep.size > 0 &&
      !insufficientSteps.length,
  };
}
