import type { AggregateProgress } from "./progress.js";
import type { TaskStatus } from "./task-status.js";
import type { TaskSnapshot, TaskSummaryCounts } from "./task-store.js";
import type { ByteBase, TaskLocation, TaskTiming } from "./types.js";

export const LAQU_EVENT_SCHEMA = "laqu.event";
export const LAQU_EVENT_SCHEMA_VERSION = 1;

export type LaquEvent = LaquTaskEvent | LaquLogEvent | LaquSummaryEvent;

export interface LaquEventBase {
  readonly schema: typeof LAQU_EVENT_SCHEMA;
  readonly version: typeof LAQU_EVENT_SCHEMA_VERSION;
  readonly type: LaquEvent["type"];
  readonly createdAt: number;
}

export interface LaquWorkflowStepIdentity {
  readonly workflowKey: string;
  readonly stepId: string;
  readonly planSequence?: number;
  readonly blockedBy?: string;
  readonly invocationKey?: string;
  readonly workflowPath?: readonly string[];
}

export interface LaquWorkflowStepMetrics {
  readonly attempts: number;
  readonly firstAttemptMs?: number;
  readonly failedAttemptTimeMs?: number;
  readonly failedAttempts?: number;
  readonly executionMs: number;
  readonly retryWaitMs: number;
  readonly queueWaitMs?: number;
  readonly dependencyWaitMs?: number;
}

export interface LaquTaskEvent extends Omit<LaquEventBase, "type"> {
  readonly type: "task";
  readonly task: {
    readonly workflowStep?: LaquWorkflowStepIdentity;
    readonly workflowStepMetrics?: LaquWorkflowStepMetrics;
    readonly location?: TaskLocation;
    readonly unit?: string;
    readonly byteBase?: ByteBase;
    readonly timing?: TaskTiming;
    readonly id: string;
    readonly title: string;
    readonly parentId?: string;
    readonly status: TaskStatus;
    readonly progress: LaquEventProgress;
    readonly ownProgress: LaquEventOwnProgress;
    readonly message?: string;
    readonly detail?: string;
    readonly depth: number;
  };
}

export interface LaquLogEvent extends Omit<LaquEventBase, "type"> {
  readonly type: "log";
  readonly message: string;
}

export interface LaquSummaryEvent extends Omit<LaquEventBase, "type"> {
  readonly type: "summary";
  readonly recordingEnvironment?: import("./recording-environment.js").RecordingEnvironment;
  readonly tasks: {
    readonly total: number;
    readonly running: number;
    readonly succeeded: number;
    readonly failed: number;
    readonly cancelled: number;
    readonly skipped: number;
  };
}

export type LaquEventProgress =
  | { readonly kind: "none" }
  | { readonly kind: "mixed" }
  | { readonly kind: "ratio"; readonly ratio: number; readonly overrun: boolean };

export type LaquEventOwnProgress =
  | { readonly kind: "none" }
  | { readonly kind: "ratio"; readonly ratio: number; readonly overrun: boolean }
  | {
      readonly kind: "determinate";
      readonly current: number;
      readonly total: number;
      readonly ratio: number;
      readonly overrun: boolean;
    }
  | { readonly kind: "indeterminate" }
  | { readonly kind: "counter"; readonly current: number };

export function taskEvent(task: TaskSnapshot, createdAt = Date.now()): LaquTaskEvent {
  return {
    schema: LAQU_EVENT_SCHEMA,
    version: LAQU_EVENT_SCHEMA_VERSION,
    type: "task",
    createdAt,
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      progress: eventProgress(task.aggregate),
      ownProgress: task.progress,
      depth: task.depth,
      ...(task.location === undefined ? {} : { location: task.location }),
      ...(task.unit === undefined ? {} : { unit: task.unit }),
      ...(task.byteBase === undefined ? {} : { byteBase: task.byteBase }),
      ...(task.timing === undefined ? {} : { timing: task.timing }),
      ...(task.parentId === undefined ? {} : { parentId: task.parentId }),
      ...(task.message === undefined ? {} : { message: task.message }),
      ...(task.detail === undefined ? {} : { detail: task.detail }),
      ...(task.workflowStep === undefined ? {} : { workflowStep: task.workflowStep }),
      ...(task.workflowStepMetrics === undefined
        ? {}
        : { workflowStepMetrics: task.workflowStepMetrics }),
    },
  };
}

export function logEvent(message: string, createdAt: number): LaquLogEvent {
  return {
    schema: LAQU_EVENT_SCHEMA,
    version: LAQU_EVENT_SCHEMA_VERSION,
    type: "log",
    message,
    createdAt,
  };
}

export function summaryEvent(counts: TaskSummaryCounts, createdAt: number): LaquSummaryEvent {
  return {
    schema: LAQU_EVENT_SCHEMA,
    version: LAQU_EVENT_SCHEMA_VERSION,
    type: "summary",
    createdAt,
    tasks: {
      total: counts.total,
      running: counts.running,
      succeeded: counts.succeeded,
      failed: counts.failed,
      cancelled: counts.cancelled,
      skipped: counts.skipped,
    },
  };
}

function eventProgress(progress: AggregateProgress): LaquEventProgress {
  switch (progress.kind) {
    case "none":
      return { kind: "none" };
    case "mixed":
      return { kind: "mixed" };
    case "ratio":
      return { kind: "ratio", ratio: progress.ratio, overrun: progress.overrun };
  }
}
