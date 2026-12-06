import type { LaquTaskEvent, LaquWorkflowStepIdentity } from "./events.js";
import type { RecordingState } from "./recording-state.js";

type Status = LaquTaskEvent["task"]["status"];
type TerminalStatus = Exclude<Status, "pending" | "running">;

interface ObservedStep {
  readonly identity: LaquWorkflowStepIdentity;
  readonly status: Status;
  ambiguous: boolean;
}

export interface WorkflowSteps {
  readonly final: boolean;
  readonly truncated: boolean;
  readonly entries: ReadonlyMap<string, ObservedStep>;
}

type StepObservation =
  | { state: "known"; status: TerminalStatus }
  | { state: "missing" | "ambiguous" | "partial" | "truncated" | "non-terminal" };

export function collectWorkflowSteps(recording: RecordingState): WorkflowSteps {
  const entries = new Map<string, ObservedStep>();
  for (const { task } of recording.tasks()) {
    const identity = task.workflowStep;
    if (identity === undefined) continue;
    const key = JSON.stringify([identity.workflowKey, identity.stepId]);
    const previous = entries.get(key);
    if (previous === undefined)
      entries.set(key, { identity, status: task.status, ambiguous: false });
    else previous.ambiguous = true;
  }
  return {
    final: recording.hasFinalSummary,
    truncated: recording.workflowStepsTruncated,
    entries,
  };
}

export function compareWorkflowSteps(baseline: WorkflowSteps, candidate: WorkflowSteps) {
  const keys = new Set([...baseline.entries.keys(), ...candidate.entries.keys()]);
  const matched = [];
  const unresolved = [];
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

function observe(recording: WorkflowSteps, entry: ObservedStep | undefined): StepObservation {
  if (entry?.ambiguous === true) return { state: "ambiguous" };
  // An evicted keyed task could be another occurrence of any retained logical key.
  if (recording.truncated) return { state: "truncated" };
  if (!recording.final) return { state: "partial" };
  if (entry === undefined) return { state: "missing" };
  if (entry.status === "pending" || entry.status === "running") return { state: "non-terminal" };
  return { state: "known", status: entry.status };
}
