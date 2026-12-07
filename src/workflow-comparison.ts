import type { LaquTaskEvent, LaquWorkflowStepIdentity, LaquWorkflowStepMetrics } from "./events.js";
import type { RecordingState } from "./recording-state.js";
import { isTerminalStatus, type TerminalTaskStatus } from "./task-status.js";

type Status = LaquTaskEvent["task"]["status"];

interface ObservedStep {
  readonly identity: LaquWorkflowStepIdentity;
  readonly status: Status;
  readonly metrics: LaquWorkflowStepMetrics | undefined;
  ambiguous: boolean;
}

export interface WorkflowSteps {
  readonly final: boolean;
  readonly truncated: boolean;
  readonly entries: ReadonlyMap<string, ObservedStep>;
}

type StepObservation =
  | { state: "known"; status: TerminalTaskStatus }
  | { state: "missing" | "ambiguous" | "partial" | "truncated" | "non-terminal" };

interface StepMetricsComparison {
  baseline: LaquWorkflowStepMetrics | null;
  candidate: LaquWorkflowStepMetrics | null;
  delta: { attempts: number; executionMs: number; retryWaitMs: number } | null;
}

export interface RecordingStepComparison {
  baselineTruncated: boolean;
  candidateTruncated: boolean;
  matched: {
    workflowKey: string;
    stepId: string;
    baselineStatus: TerminalTaskStatus;
    candidateStatus: TerminalTaskStatus;
    metrics?: StepMetricsComparison;
  }[];
  unresolved: {
    workflowKey: string;
    stepId: string;
    baseline: StepObservation;
    candidate: StepObservation;
  }[];
}

export function collectWorkflowSteps(recording: RecordingState): WorkflowSteps {
  const entries = new Map<string, ObservedStep>();
  for (const { task } of recording.tasks()) {
    const identity = task.workflowStep;
    if (identity === undefined) continue;
    const key = JSON.stringify([identity.workflowKey, identity.stepId]);
    const previous = entries.get(key);
    if (previous === undefined)
      entries.set(key, {
        identity,
        status: task.status,
        metrics: task.workflowStepMetrics,
        ambiguous: false,
      });
    else previous.ambiguous = true;
  }
  return {
    final: recording.hasFinalSummary,
    truncated: recording.workflowStepsTruncated,
    entries,
  };
}

export function compareWorkflowSteps(
  baseline: WorkflowSteps,
  candidate: WorkflowSteps,
  stepMetrics: boolean,
): RecordingStepComparison {
  const keys = new Set([...baseline.entries.keys(), ...candidate.entries.keys()]);
  const matched: RecordingStepComparison["matched"] = [];
  const unresolved: RecordingStepComparison["unresolved"] = [];
  for (const key of [...keys].sort()) {
    const left = baseline.entries.get(key);
    const right = candidate.entries.get(key);
    const identity = (left ?? right)!.identity;
    const previous = observe(baseline, left);
    const current = observe(candidate, right);
    if (previous.state === "known" && current.state === "known") {
      matched.push({
        ...identity,
        baselineStatus: previous.status,
        candidateStatus: current.status,
        ...(stepMetrics ? { metrics: compareStepMetrics(left?.metrics, right?.metrics) } : {}),
      });
    } else {
      unresolved.push({ ...identity, baseline: previous, candidate: current });
    }
  }
  return {
    baselineTruncated: baseline.truncated,
    candidateTruncated: candidate.truncated,
    matched,
    unresolved,
  };
}

function compareStepMetrics(
  baseline: LaquWorkflowStepMetrics | undefined,
  candidate: LaquWorkflowStepMetrics | undefined,
): StepMetricsComparison {
  return {
    baseline: baseline ?? null,
    candidate: candidate ?? null,
    delta:
      baseline === undefined || candidate === undefined
        ? null
        : {
            attempts: candidate.attempts - baseline.attempts,
            executionMs: candidate.executionMs - baseline.executionMs,
            retryWaitMs: candidate.retryWaitMs - baseline.retryWaitMs,
          },
  };
}

function observe(recording: WorkflowSteps, entry: ObservedStep | undefined): StepObservation {
  if (entry?.ambiguous === true) return { state: "ambiguous" };
  // An evicted keyed task could be another occurrence of any retained logical key.
  if (recording.truncated) return { state: "truncated" };
  if (!recording.final) return { state: "partial" };
  if (entry === undefined) return { state: "missing" };
  if (!isTerminalStatus(entry.status)) return { state: "non-terminal" };
  return { state: "known", status: entry.status };
}
