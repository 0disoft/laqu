import type { LaquTaskEvent, LaquWorkflowStepIdentity, LaquWorkflowStepMetrics } from "./events.js";
import type { RecordingState } from "./recording-state.js";
import { isTerminalStatus, type TerminalTaskStatus } from "./task-status.js";

type Status = LaquTaskEvent["task"]["status"];

export interface ObservedStep {
  readonly identity: LaquWorkflowStepIdentity;
  status: Status;
  metrics: LaquWorkflowStepMetrics | undefined;
  ambiguous: boolean;
}

const remedies = {
  "step-task-limit": "--max-step-tasks",
  "step-byte-limit": "--max-step-bytes",
  "identity-count-limit": "--max-step-identities",
  "identity-byte-limit": "--max-step-identity-bytes",
  "identity-reused": null,
  "keyed-task-evicted": "--retain-steps",
};
type Loss = keyof typeof remedies;
export interface WorkflowSteps {
  readonly diagnostics: {
    reason: Loss | null;
    option: string | null;
    tasks: number;
    bytes: number;
    maxTasks: number;
    maxBytes: number;
    identities?: number;
    identityBytes?: number;
    maxIdentities?: number;
    maxIdentityBytes?: number;
  };
  readonly final: boolean;
  readonly truncated: boolean;
  readonly entries: ReadonlyMap<string, ObservedStep>;
}

type StepObservation =
  | { state: "known"; status: TerminalTaskStatus }
  | { state: "missing" | "ambiguous" | "partial" | "truncated" | "non-terminal" };

export interface StepMetricsComparison {
  baseline: LaquWorkflowStepMetrics | null;
  candidate: LaquWorkflowStepMetrics | null;
  delta: LaquWorkflowStepMetrics | null;
}

export interface RecordingStepComparison {
  baselineTruncated: boolean;
  candidateTruncated: boolean;
  matched: {
    workflowKey: string;
    stepId: string;
    invocationKey?: string;
    workflowPath?: readonly string[];
    baselineStatus: TerminalTaskStatus;
    candidateStatus: TerminalTaskStatus;
    metrics?: StepMetricsComparison;
  }[];
  unresolved: {
    workflowKey: string;
    stepId: string;
    invocationKey?: string;
    workflowPath?: readonly string[];
    baseline: StepObservation;
    candidate: StepObservation;
  }[];
}

/** Independent observation budget for each input to a recording comparison. */
export interface RecordingStepRetentionOptions {
  /** Maximum observed task IDs, including unkeyed tasks. Defaults to 10,000. */
  readonly maxTasks?: number;
  /** Maximum UTF-8 bytes for task IDs and workflow step keys. Defaults to 4 MiB. */
  readonly maxBytes?: number;
}

export interface WorkflowStepScope {
  readonly includes: (identity: LaquWorkflowStepIdentity) => boolean;
  readonly maxIdentities: number;
  readonly maxIdentityBytes: number;
}

export const defaultStepRetention = { maxTasks: 10_000, maxBytes: 4_194_304 };
export const defaultStepIdentityLimits = { maxIdentities: 100_000, maxIdentityBytes: 16_777_216 };

export class WorkflowStepEvidence {
  readonly #tasks = new Map<string, ObservedStep | undefined>();
  readonly #steps = new Map<string, ObservedStep>();
  #taskCount = 0;
  #bytes = 0;
  #identityBytes = 0;
  #loss: Loss | null = null;

  constructor(
    private readonly limits: Required<RecordingStepRetentionOptions>,
    private readonly scope?: WorkflowStepScope,
  ) {}

  observe(task: LaquTaskEvent["task"], wasRetained: boolean): void {
    if (this.#loss) return;
    const scope = this.scope;
    const identity =
      task.workflowStep !== undefined && (scope === undefined || scope.includes(task.workflowStep))
        ? task.workflowStep
        : undefined;
    const previous = this.#tasks.get(task.id);
    if (previous !== undefined || this.#tasks.has(task.id)) {
      // After eviction, a keyed ID can no longer be verified as the same task occurrence.
      if (!wasRetained && (previous !== undefined || identity !== undefined)) {
        this.#loss = "identity-reused";
      } else if (previous !== undefined && !previous.ambiguous) {
        previous.status = task.status;
        previous.metrics = task.workflowStepMetrics;
      }
      return;
    }

    const idBytes = Buffer.byteLength(task.id);
    if (
      scope !== undefined &&
      (this.#tasks.size >= scope.maxIdentities ||
        idBytes > scope.maxIdentityBytes - this.#identityBytes)
    ) {
      this.#loss =
        this.#tasks.size >= scope.maxIdentities ? "identity-count-limit" : "identity-byte-limit";
      return;
    }
    const key = identity === undefined ? undefined : stepKey(identity);
    let entry = key === undefined ? undefined : this.#steps.get(key);
    if (scope === undefined || identity !== undefined) {
      const bytes =
        idBytes + (key !== undefined && entry === undefined ? Buffer.byteLength(key) : 0);
      if (this.#taskCount >= this.limits.maxTasks || bytes > this.limits.maxBytes - this.#bytes) {
        this.#loss =
          this.#taskCount >= this.limits.maxTasks ? "step-task-limit" : "step-byte-limit";
        return;
      }
      this.#taskCount++;
      this.#bytes += bytes;
    }

    if (key !== undefined && identity !== undefined) {
      if (entry === undefined) {
        entry = observeTask(task, identity);
        this.#steps.set(key, entry);
      } else entry.ambiguous = true;
    }
    this.#tasks.set(task.id, entry);
    if (scope !== undefined) this.#identityBytes += idBytes;
  }

  result(final: boolean): WorkflowSteps {
    return {
      final,
      truncated: this.#loss !== null,
      diagnostics: {
        reason: this.#loss,
        option: this.#loss ? remedies[this.#loss] : null,
        tasks: this.#taskCount,
        bytes: this.#bytes,
        ...this.limits,
        ...(this.scope
          ? {
              identities: this.#tasks.size,
              identityBytes: this.#identityBytes,
              maxIdentities: this.scope.maxIdentities,
              maxIdentityBytes: this.scope.maxIdentityBytes,
            }
          : {}),
      },
      entries: this.#steps,
    };
  }
}

export function collectWorkflowSteps(recording: RecordingState): WorkflowSteps {
  const entries = new Map<string, ObservedStep>();
  for (const { task } of recording.tasks()) {
    const identity = task.workflowStep;
    if (identity === undefined) continue;
    const key = stepKey(identity);
    const previous = entries.get(key);
    if (previous === undefined) entries.set(key, observeTask(task, identity));
    else previous.ambiguous = true;
  }
  return {
    final: recording.hasFinalSummary,
    truncated: recording.workflowStepsTruncated,
    diagnostics: {
      ...recording.retention,
      reason: recording.workflowStepsTruncated ? "keyed-task-evicted" : null,
      option: recording.workflowStepsTruncated ? "--retain-steps" : null,
    },
    entries,
  };
}

export function stepKey(identity: LaquWorkflowStepIdentity): string {
  return identity.invocationKey === undefined
    ? JSON.stringify([identity.workflowKey, identity.stepId])
    : JSON.stringify([
        identity.workflowKey,
        identity.workflowPath,
        identity.invocationKey,
        identity.stepId,
      ]);
}

export function stepIdentityFromKey(key: string) {
  const tuple = JSON.parse(key);
  const workflowKey: string = tuple[0],
    stepId: string = tuple.at(-1);
  const native = tuple.length === 4;
  return {
    workflowKey,
    stepId,
    workflowPath: native ? tuple[1] : undefined,
    invocationKey: native ? tuple[2] : undefined,
  };
}

function observeTask(
  task: LaquTaskEvent["task"],
  identity: LaquWorkflowStepIdentity,
): ObservedStep {
  return { identity, status: task.status, metrics: task.workflowStepMetrics, ambiguous: false };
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
            ...(baseline.queueWaitMs === undefined || candidate.queueWaitMs === undefined
              ? {}
              : { queueWaitMs: candidate.queueWaitMs - baseline.queueWaitMs }),
            ...(baseline.dependencyWaitMs === undefined || candidate.dependencyWaitMs === undefined
              ? {}
              : { dependencyWaitMs: candidate.dependencyWaitMs - baseline.dependencyWaitMs }),
          },
  };
}

function observe(recording: WorkflowSteps, entry: ObservedStep | undefined): StepObservation {
  if (entry?.ambiguous === true) return { state: "ambiguous" };
  // Incomplete evidence cannot rule out another occurrence of any retained logical key.
  if (recording.truncated) return { state: "truncated" };
  if (!recording.final) return { state: "partial" };
  if (entry === undefined) return { state: "missing" };
  if (!isTerminalStatus(entry.status)) return { state: "non-terminal" };
  return { state: "known", status: entry.status };
}
