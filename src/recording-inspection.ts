import { defaultMaxEventLineBytes } from "./event-decoder.js";
import { scanEventRecords } from "./snapshot-reader.js";
import type { LaquEvent } from "./events.js";
import { isNewStepFailure, recordingComparisonEvidence } from "./recording-policy.js";
import {
  defaultMaxRecordingTasks,
  defaultMaxRetainedBytes,
  RecordingState,
  type RecordingInspectionReport,
} from "./recording-state.js";
import {
  collectWorkflowSteps,
  compareWorkflowSteps,
  defaultStepRetention,
  WorkflowStepEvidence,
  type RecordingStepComparison,
  type RecordingStepRetentionOptions,
  type WorkflowStepScope,
  type WorkflowSteps,
} from "./workflow-comparison.js";

export interface RecordingInspectionOptions {
  /** Maximum retained tasks. Defaults to 1,000. */
  readonly maxTasks?: number;
  /** UTF-8 input bytes per line. Defaults to 1 MiB. */
  readonly maxLineBytes?: number;
  /** UTF-8 bytes for retained task records. Defaults to 16 MiB. */
  readonly maxRetainedBytes?: number;
  /** Checked between records. A blocked source must also observe cancellation. */
  readonly signal?: AbortSignal;
}

export interface RecordingComparisonOptions extends RecordingInspectionOptions {
  /** Include comparisons by recorded workflow key and step ID. */
  readonly byStep?: boolean;
  /** Include recorded metrics for matched steps. Implies byStep. */
  readonly stepMetrics?: boolean;
  /** Keep bounded workflow evidence independently of task rows. Implies byStep. */
  readonly retainSteps?: boolean | RecordingStepRetentionOptions;
}

export interface RecordingComparisonReport {
  readonly schema: "laqu.compare";
  readonly version: 1;
  readonly baseline: RecordingInspectionReport;
  readonly candidate: RecordingInspectionReport;
  readonly delta: RecordingInspectionReport["tasks"] | null;
  readonly steps?: RecordingStepComparison;
}

export type RecordingComparisonDecision =
  | { readonly status: "pass" }
  | { readonly status: "regression" }
  | {
      readonly status: "indeterminate";
      readonly reason:
        | "missing-final-summary"
        | "missing-step-comparison"
        | "truncated-steps"
        | "unresolved-steps"
        | "no-step-matches";
    };

/** Evaluate newly failed workflow steps in a comparison report produced with step matching. */
export function evaluateRecordingComparison(
  report: RecordingComparisonReport,
): RecordingComparisonDecision {
  const evidence = recordingComparisonEvidence(report);
  if ("reason" in evidence) return { status: "indeterminate", reason: evidence.reason };
  const { steps } = evidence;
  if (steps.unresolved.length > 0) return { status: "indeterminate", reason: "unresolved-steps" };
  if (steps.matched.length === 0) return { status: "indeterminate", reason: "no-step-matches" };

  return {
    status: steps.matched.some(isNewStepFailure) ? "regression" : "pass",
  };
}

export async function inspectRecording(
  source: AsyncIterable<Uint8Array | string>,
  options: RecordingInspectionOptions = {},
): Promise<RecordingInspectionReport> {
  return (await analyzeRecording(source, options)).report;
}

export async function compareRecordings(
  baseline: AsyncIterable<Uint8Array | string>,
  candidate: AsyncIterable<Uint8Array | string>,
  options: RecordingComparisonOptions = {},
): Promise<RecordingComparisonReport> {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("recording comparison options must be an object");
  const { byStep = false, stepMetrics = false, retainSteps = false } = options;
  if (typeof byStep !== "boolean") throw new TypeError("byStep must be a boolean");
  if (typeof stepMetrics !== "boolean") throw new TypeError("stepMetrics must be a boolean");

  return compareRecordingInputs(
    async (side, compareSteps, stepRetention) => {
      try {
        return await analyzeRecording(side === "baseline" ? baseline : candidate, options, {
          byStep: compareSteps,
          stepRetention,
        });
      } catch (error) {
        options.signal?.throwIfAborted();
        const description = error instanceof Error ? error.message : "recording input failed";
        throw new Error(`${side}: ${description}`, { cause: error });
      }
    },
    { byStep, stepMetrics, retainSteps },
  );
}

export interface RecordingAnalysis {
  readonly report: RecordingInspectionReport;
  readonly steps: WorkflowSteps | undefined;
}

export interface RecordingAnalysisOptions {
  readonly byStep?: boolean;
  readonly stepRetention?: Required<RecordingStepRetentionOptions> | undefined;
  readonly stepScope?: WorkflowStepScope | undefined;
  readonly onEvent?: (event: LaquEvent) => void;
}

export async function analyzeRecording(
  source: AsyncIterable<Uint8Array | string>,
  options: RecordingInspectionOptions = {},
  { byStep = false, stepRetention, stepScope, onEvent }: RecordingAnalysisOptions = {},
): Promise<RecordingAnalysis> {
  const evidence =
    stepRetention === undefined ? undefined : new WorkflowStepEvidence(stepRetention, stepScope);
  const state = await readRecordingState(source, options, evidence, onEvent);
  const steps = evidence?.result(state.hasFinalSummary);
  return {
    report: state.inspect(),
    steps: steps ?? (byStep ? collectWorkflowSteps(state) : undefined),
  };
}

export async function compareRecordingInputs(
  read: (
    side: "baseline" | "candidate",
    compareSteps: boolean,
    stepRetention: Required<RecordingStepRetentionOptions> | undefined,
  ) => Promise<RecordingAnalysis>,
  {
    byStep = false,
    stepMetrics = false,
    retainSteps = false,
  }: Pick<RecordingComparisonOptions, "byStep" | "stepMetrics" | "retainSteps">,
): Promise<RecordingComparisonReport> {
  const stepRetention = normalizeStepRetention(retainSteps);
  const compareSteps = byStep || stepMetrics || stepRetention !== undefined;
  const baseline = await read("baseline", compareSteps, stepRetention);
  const candidate = await read("candidate", compareSteps, stepRetention);
  return compareRecordingAnalyses(baseline, candidate, stepMetrics);
}

function normalizeStepRetention(
  value: boolean | RecordingStepRetentionOptions,
): Required<RecordingStepRetentionOptions> | undefined {
  if (value === false) return undefined;
  if (value !== true && (value === null || typeof value !== "object" || Array.isArray(value)))
    throw new TypeError("retainSteps must be a boolean or an object");
  const { maxTasks = defaultStepRetention.maxTasks, maxBytes = defaultStepRetention.maxBytes } =
    value === true ? {} : value;
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1)
    throw new RangeError("retainSteps.maxTasks must be a positive safe integer");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new RangeError("retainSteps.maxBytes must be a positive safe integer");
  return { maxTasks, maxBytes };
}

function compareRecordingAnalyses(
  { report: baseline, steps: baselineSteps }: RecordingAnalysis,
  { report: candidate, steps: candidateSteps }: RecordingAnalysis,
  stepMetrics: boolean,
): RecordingComparisonReport {
  return {
    schema: "laqu.compare",
    version: 1,
    baseline,
    candidate,
    delta:
      baseline.hasFinalSummary && candidate.hasFinalSummary
        ? compareCounts(baseline.tasks, candidate.tasks)
        : null,
    ...(baselineSteps === undefined || candidateSteps === undefined
      ? {}
      : { steps: compareWorkflowSteps(baselineSteps, candidateSteps, stepMetrics) }),
  };
}

function compareCounts(
  baseline: RecordingInspectionReport["tasks"],
  candidate: RecordingInspectionReport["tasks"],
): RecordingInspectionReport["tasks"] {
  return {
    total: candidate.total - baseline.total,
    running: candidate.running - baseline.running,
    succeeded: candidate.succeeded - baseline.succeeded,
    failed: candidate.failed - baseline.failed,
    cancelled: candidate.cancelled - baseline.cancelled,
    skipped: candidate.skipped - baseline.skipped,
  };
}

async function readRecordingState(
  source: AsyncIterable<Uint8Array | string>,
  options: RecordingInspectionOptions,
  evidence?: WorkflowStepEvidence,
  onEvent?: (event: LaquEvent) => void,
): Promise<RecordingState> {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("recording inspection options must be an object");
  const {
    maxTasks = defaultMaxRecordingTasks,
    maxRetainedBytes = defaultMaxRetainedBytes,
    maxLineBytes = defaultMaxEventLineBytes,
    signal,
  } = options;
  if (!Number.isSafeInteger(maxTasks) || maxTasks < 1)
    throw new RangeError("maxTasks must be a positive safe integer");
  if (!Number.isSafeInteger(maxRetainedBytes) || maxRetainedBytes < 1)
    throw new RangeError("maxRetainedBytes must be a positive safe integer");

  const state = new RecordingState({ maxTasks, maxBytes: maxRetainedBytes });
  signal?.throwIfAborted();
  try {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1)
      throw new RangeError("maxLineBytes must be a positive safe integer");
    const reader = scanEventRecords(source, maxLineBytes, {}, "retained");
    for await (const record of reader) {
      signal?.throwIfAborted();
      const task =
        evidence !== undefined && record.event.type === "task" ? record.event.task : undefined;
      const wasRetained = task !== undefined && state.hasTask(task.id);
      state.applyRecord(record);
      if (task !== undefined) evidence?.observe(task, wasRetained);
      onEvent?.(record.event);
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
  signal?.throwIfAborted();
  return state;
}
