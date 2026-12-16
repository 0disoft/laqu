import type { Transform } from "node:stream";
import type { ChildProcess } from "node:child_process";

export type OutputFormat = "human" | "json" | "ndjson";
export type StreamCapability = "tty" | "ci" | "pipe" | "dumb";
export type ChannelRole = "data" | "status" | "log";
export type ProgressPolicy = "auto" | "always" | "never" | "plain" | "jsonl" | "silent";

export interface StreamTarget {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  write(chunk: string): boolean;
  on?(
    event: "drain" | "error" | "close" | "finish",
    listener: (...args: readonly unknown[]) => void,
  ): unknown;
  off?(
    event: "drain" | "error" | "close" | "finish",
    listener: (...args: readonly unknown[]) => void,
  ): unknown;
}

export interface RuntimeEnvironment {
  readonly [key: string]: string | undefined;
  readonly CI?: string | undefined;
  readonly TERM?: string | undefined;
  readonly NO_COLOR?: string | undefined;
  readonly FORCE_COLOR?: string | undefined;
}

export interface RuntimeOptions {
  readonly outputStats?: boolean;
  readonly recordingEnvironment?: import("./recording-environment.js").RecordingEnvironment;
  readonly githubActions?: boolean | GitHubActionsOptions;
  /** Opt in to timing columns and event metrics; true selects all three columns. */
  readonly timing?: boolean | readonly TimingColumn[];
  readonly stdout?: StreamTarget;
  readonly stderr?: StreamTarget;
  readonly statusStream?: StreamTarget;
  readonly format?: OutputFormat;
  readonly recording?: import("./journal.js").RecordingOptions;
  readonly recordingManifest?: import("./journal.js").Manifest;
  /** Include a final zero-task summary when NDJSON output is enabled. */
  readonly emitEmptySummary?: boolean;
  readonly streamCapability?: StreamCapability;
  readonly progressPolicy?: ProgressPolicy;
  readonly env?: RuntimeEnvironment;
  readonly maxRows?: number;
  /** Optional UTF-8 byte limit for pending status output. */
  readonly maxPendingOutputBytes?: number;
  readonly retention?: RuntimeRetentionOptions;
  readonly theme?: ThemeInput;
  readonly manageProcessLifecycle?: boolean;
  readonly checkForUpdates?: boolean;
}

export interface GitHubActionsOptions {
  /** One runtime-wide group, safe for concurrent tasks; default "Laqu tasks". */
  readonly group?: string | false;
  /** Append to GITHUB_STEP_SUMMARY, a supplied path, or disable with false. */
  readonly summary?: boolean | string;
}

export interface TaskLocation {
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
}

export type TimingColumn = "eta" | "rate" | "elapsed";

export interface TaskTiming {
  /** Monotonic duration, frozen when the task reaches a terminal state. */
  readonly elapsedMs: number;
  /** Direct count units per second over the recent five seconds, including idle time. */
  readonly ratePerSecond?: number;
  /** Remaining milliseconds, present only for a running task with a usable count rate and total. */
  readonly etaMs?: number;
}

export interface RuntimeRetentionOptions {
  readonly maxLogs?: number | undefined;
  readonly maxTerminalTasks?: number | undefined;
}

export interface TaskOptions {
  readonly location?: TaskLocation;
  readonly unit?: string;
  readonly byteBase?: ByteBase;
  readonly formatters?: TaskFormatters;
  readonly total?: number;
  readonly completed?: number;
  readonly ratio?: number;
  readonly weight?: number;
  readonly message?: string;
  readonly detail?: string;
  readonly signal?: AbortSignal;
}

export type ByteBase = 1000 | 1024;

export interface CountFormatContext {
  readonly current: number;
  readonly total?: number;
  readonly unit?: string;
  readonly byteBase: ByteBase;
}

export interface RateFormatContext {
  readonly ratePerSecond: number;
  readonly unit?: string;
  readonly byteBase: ByteBase;
}

export interface TaskFormatters {
  readonly count?: (context: CountFormatContext) => string;
  readonly rate?: (context: RateFormatContext) => string;
}

export interface TaskHandle {
  readonly id: string;
  setTotal(total: number): void;
  setCompleted(completed: number): void;
  advance(delta: number): void;
  setRatio(ratio: number): void;
  setPercent(percent: number): void;
  setIndeterminate(message?: string): void;
  setMessage(message: string): void;
  setDetail(detail: string): void;
  succeed(message?: string): void;
  fail(error?: unknown): void;
  cancel(message?: string): void;
  skip(message?: string): void;
  child(title: string, options?: TaskOptions): TaskHandle;
}

export interface IterateOptions extends Omit<TaskOptions, "completed" | "ratio"> {
  readonly title?: string;
}

export interface MeterOptions {
  readonly objectMode?: boolean;
  readonly highWaterMark?: number;
  readonly signal?: AbortSignal;
  readonly size?: (chunk: unknown) => number;
}

export type ProcessOutputMode = "capture" | "log" | "ignore";

export interface TrackProcessOptions {
  readonly location?: TaskLocation;
  readonly title?: string;
  /** Explicitly choose where the child's stdout goes; never writes parent stdout. */
  readonly stdout: ProcessOutputMode;
  readonly stderr?: ProcessOutputMode;
  readonly signal?: AbortSignal;
  /** Combined captured bytes; default 1 MiB. */
  readonly maxBuffer?: number;
  /** Maximum log fragment in UTF-16 code units; default 16 KiB. */
  readonly maxLineLength?: number;
  /** SIGTERM grace period before SIGKILL; default 1000 ms. */
  readonly killTimeoutMs?: number;
}

export interface ProcessResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout?: Buffer;
  readonly stderr?: Buffer;
}

/** The runner owns the lifecycle of each workflow step. */
export type WorkflowTaskHandle = Omit<TaskHandle, "succeed" | "fail" | "cancel" | "skip">;

export interface WorkflowTaskContext<Context = undefined> {
  readonly context: Context;
  readonly task: WorkflowTaskHandle;
  readonly signal: AbortSignal;
  /** One-based execution attempt. */
  readonly attempt: number;
}

export interface WorkflowRetryContext {
  readonly attempt: number;
  readonly error: unknown;
  readonly signal: AbortSignal;
}
export interface WorkflowTask<Context = undefined> {
  /** Unique dependency ID within the workflow. */
  readonly id?: string;
  /** Step IDs that must succeed before this step can run. */
  readonly dependsOn?: readonly string[];
  readonly title: string;
  readonly task: (scope: WorkflowTaskContext<Context>) => unknown | Promise<unknown>;
  readonly options?: Omit<TaskOptions, "signal">;
  readonly skip?:
    | boolean
    | string
    | ((context: Context) => boolean | string | Promise<boolean | string>);
  /** Extra attempts after callback failure, default zero. */
  readonly retry?: number;
  readonly shouldRetry?: (failure: WorkflowRetryContext) => boolean;
  /** Fixed or calculated delay after a failed attempt. */
  readonly retryDelayMs?: number | ((failure: WorkflowRetryContext) => number);
}

export type WorkflowOptions<Context = undefined> = {
  readonly title?: string;
  readonly concurrency?: number;
  /** Stable name for recording steps that declare an id. */
  readonly recordingKey?: string;
  readonly workflowPath?: readonly string[];
  readonly invocationKey?: string;
  /** Include attempt and timing metrics in terminal NDJSON step events. Defaults to false. */
  readonly recordStepMetrics?: boolean;
  /** Include dependency and dispatch queue waits. Implies recordStepMetrics. */ readonly recordWaitMetrics?: boolean;
  /** Stop starting steps after the first exhausted failure; default true. */
  readonly exitOnError?: boolean;
  /** Also signal other active steps to stop when exitOnError is enabled. */
  readonly cancelRunningOnError?: boolean;
  readonly signal?: AbortSignal;
} & (undefined extends Context ? { readonly context?: Context } : { readonly context: Context });

export type WorkflowTaskResult =
  | { readonly status: "succeeded"; readonly attempts: number; readonly value: unknown }
  | { readonly status: "failed"; readonly attempts: number; readonly error: unknown }
  | { readonly status: "skipped"; readonly attempts: 0; readonly message?: string };

export interface ProgressRuntime {
  workflow(
    tasks: readonly WorkflowTask[],
    options?: WorkflowOptions,
  ): Promise<readonly WorkflowTaskResult[]>;
  workflow<Context>(
    tasks: readonly WorkflowTask<Context>[],
    options: WorkflowOptions<Context>,
  ): Promise<readonly WorkflowTaskResult[]>;
  trackProcess(child: ChildProcess, options: TrackProcessOptions): Promise<ProcessResult>;
  iterate<T>(
    source: Iterable<T> | AsyncIterable<T>,
    options?: IterateOptions,
  ): AsyncIterableIterator<Awaited<T>>;
  meter(task: TaskHandle, options?: MeterOptions): Transform;
  task<T>(title: string, callback: (task: TaskHandle) => T | Promise<T>): Promise<Awaited<T>>;
  task<T>(
    title: string,
    options: TaskOptions,
    callback: (task: TaskHandle) => T | Promise<T>,
  ): Promise<Awaited<T>>;
  createTask(title: string, options?: TaskOptions): TaskHandle;
  log(message: string): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface ThemeTokens {
  readonly successSymbol: string;
  readonly failSymbol: string;
  readonly cancelSymbol: string;
  readonly runningSymbol: string;
  readonly pendingSymbol: string;
  readonly progressComplete: string;
  readonly progressIncomplete: string;
  readonly progressIndeterminate: string;
  readonly indent: string;
  readonly gap: string;
  readonly overflowMarker: string;
}

export type ThemeInput = Partial<ThemeTokens> & {
  readonly useColor?: boolean;
};
