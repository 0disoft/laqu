import { createStats, counters } from "./output-stats.js";
import { environment } from "./recording-environment.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import type { Transform } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { LaquWorkflowStepIdentity, LaquWorkflowStepMetrics } from "./events.js";
import { trackChildProcess } from "./process.js";
import { githubActionsOptions, type GitHubActionsRenderer } from "./github-actions.js";

import { LaquOutputError, OutputCoordinator } from "./output-coordinator.js";
import { PendingOutputBudget } from "./output-budget.js";
import { chooseRenderer } from "./renderer.js";
import { packageVersion } from "./package-info.js";
import { updateNotifier } from "./update-notifier.js";
import { createMeter, iterateProgress } from "./wrappers.js";
import { prepareWorkflow, runWorkflow } from "./workflow.js";
import { timingColumns } from "./timing.js";
import {
  advanceProgress,
  currentProgressValue,
  ratioProgress,
  setCompletedProgress,
  setTotalProgress,
} from "./progress.js";
import { TaskStore, type RuntimeSnapshot } from "./task-store.js";
import type { TerminalTaskStatus } from "./task-status.js";
import { compileTheme } from "./theme.js";
import type {
  WorkflowOptions,
  WorkflowTask,
  WorkflowTaskResult,
  ProcessResult,
  TrackProcessOptions,
  IterateOptions,
  MeterOptions,
  ProgressPolicy,
  ProgressRuntime,
  RuntimeEnvironment,
  RuntimeOptions,
  StreamCapability,
  StreamTarget,
  TaskHandle,
  TaskOptions,
} from "./types.js";

const defaultFlushHz = 15;
const fatalShutdownTimeoutMs = 250;
const statusStreamLeases = new WeakSet<StreamTarget>();

import { Journal } from "./journal.js";
type RuntimeState = "open" | "draining" | "finalizing" | "closed";

interface StatusStreamLease {
  release(): void;
}

export function createLaqu(options: RuntimeOptions = {}): ProgressRuntime {
  return createProgressRuntime(options);
}

export function createProgressRuntime(options: RuntimeOptions = {}): ProgressRuntime {
  return createRuntime(options, undefined, true);
}

/** Internal injection point used by the isolated testing entrypoint. */
export function createRuntime(
  options: RuntimeOptions,
  clock?: { readonly now: () => number; readonly monotonicNow: () => number },
  native = false,
): ProgressRuntime {
  assertRuntimeOptions(options);
  if (options.outputStats !== undefined && typeof options.outputStats !== "boolean")
    throw new TypeError("outputStats must be a boolean");
  const stats = options.outputStats === true ? createStats() : undefined;
  const timing = timingColumns(options.timing);
  const stderr = options.statusStream ?? options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const github = githubActionsOptions(options.githubActions, env);
  const capability = options.streamCapability ?? detectCapability(stderr, env);
  const policy = options.progressPolicy ?? "auto";
  const theme = compileTheme({ useColor: defaultUseColor(capability, env), ...options.theme });
  const configuredMaxRows = validatedPositiveSafeInteger(options.maxRows ?? 12, "maxRows");
  const outputBudget =
    options.maxPendingOutputBytes === undefined
      ? undefined
      : new PendingOutputBudget(
          validatedPositiveSafeInteger(options.maxPendingOutputBytes, "maxPendingOutputBytes"),
        );
  const rendererOptions = {
    format: options.format ?? "human",
    ...(options.recordingEnvironment === undefined
      ? {}
      : { recordingEnvironment: environment(options.recordingEnvironment) }),
    emitEmptySummary: options.emitEmptySummary === true,
    policy,
    capability,
    theme,
    timing,
    githubActions: github,
    columns: () => normalizedColumns(stderr.columns),
    maxRows: () => normalizedRows(stderr.rows, configuredMaxRows),
  };
  const decision = chooseRenderer(rendererOptions);
  const monotonicNow = clock === undefined ? () => performance.now() : () => clock.monotonicNow();
  const journal =
    native && decision.jsonSerialization !== "none"
      ? new Journal(
          monotonicNow,
          clock ? () => clock.now() : Date.now,
          outputBudget,
          rendererOptions.recordingEnvironment,
          options.recordingManifest,
          false,
          options.recording,
          stats,
        )
      : undefined;
  const store = new TaskStore({
    maxLogs: options.retention?.maxLogs,
    maxTerminalTasks: options.retention?.maxTerminalTasks,
    recordOutput: !journal && !decision.live && policy !== "silent" && policy !== "never",
    recordLiveLogs: decision.live && outputBudget !== undefined,
    outputBudget,
    trackTiming: timing.length > 0,
    now: monotonicNow,
    ...(clock === undefined ? {} : { wallNow: () => clock.now() }),
  });
  if (journal) store.journal = journal;
  const statusStreamLease = acquireStatusStreamLease(stderr);
  if (statusStreamLease === undefined) {
    throw new LaquOutputError("LAQU_OUTPUT_STREAM_IN_USE", "status stream already has a runtime");
  }

  let runtime: LaquRuntime | undefined;
  try {
    const coordinator = new OutputCoordinator(
      stderr,
      journal ?? decision.renderer,
      decision.live,
      decision.jsonSerialization,
      undefined,
      undefined,
      outputBudget,
    );
    coordinator.stats = stats;
    if (
      decision.githubActions === undefined &&
      (env["GITHUB_ACTIONS"] === "true" || capability === "ci")
    ) {
      coordinator.protectWorkflowOutput();
    }
    runtime = new LaquRuntime(
      store,
      coordinator,
      policy,
      statusStreamLease,
      decision.live ? stderr : undefined,
      timing.length > 0,
      journal || decision.jsonSerialization === "ndjson" ? monotonicNow : undefined,
      decision.githubActions,
      decision.githubActions === undefined ? undefined : github?.summaryFile,
    );
    if (stats) counters.set(runtime, stats);
    if (options.manageProcessLifecycle === true) {
      runtime.manageProcessLifecycle();
    }
    if (
      (options.checkForUpdates ?? stderr === process.stderr) &&
      decision.live &&
      capability === "tty" &&
      stderr.isTTY === true &&
      env["CI"] === undefined &&
      env["TERM"] !== "dumb"
    ) {
      runtime.checkForUpdates();
    }
    return runtime;
  } catch (error) {
    runtime?.disposeInfrastructure();
    if (runtime === undefined) {
      statusStreamLease.release();
    }
    throw error;
  }
}

class LaquRuntime implements ProgressRuntime {
  #timingTimer: ReturnType<typeof setInterval> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #flushPromise: Promise<void> | undefined;
  #gracefulClosePromise: Promise<void> | undefined;
  #finalizePromise: Promise<void> | undefined;
  #dirty = false;
  #renderingOutputBatch = false;
  #state: RuntimeState = "open";
  #processLifecycle: ProcessLifecycleLease | undefined;
  #terminalResizeCleanup: (() => void) | undefined;
  #updateCheckCleanup: (() => void) | undefined;
  readonly #handles = new Set<StoreTaskHandle>();
  readonly #taskCloseContext = new AsyncLocalStorage<StoreTaskHandle>();
  readonly #activeScopedTasks = new Set<StoreTaskHandle>();
  #closeRequestedByScopedTask = false;
  #scopedTasksDrained: Promise<void> | undefined;
  #resolveScopedTasksDrained: (() => void) | undefined;

  constructor(
    private readonly store: TaskStore,
    private readonly coordinator: OutputCoordinator,
    private readonly policy: ProgressPolicy,
    private readonly statusStreamLease: StatusStreamLease,
    private readonly resizeTarget: StreamTarget | undefined,
    trackTiming: boolean,
    private readonly workflowMetricsClock: (() => number) | undefined,
    private readonly github?: GitHubActionsRenderer,
    private readonly summaryFile?: string,
  ) {
    if (resizeTarget !== undefined) {
      if (trackTiming) {
        this.#timingTimer = setInterval(() => this.markDirty(true), 1_000);
        this.#timingTimer.unref();
      }
      this.#terminalResizeCleanup = subscribeToResize(resizeTarget, () => {
        this.coordinator.invalidateLiveLayout(normalizedColumns(resizeTarget.columns));
        this.markDirty(true);
      });
    }
  }

  disposeInfrastructure(): void {
    clearInterval(this.#timingTimer);
    this.#timingTimer = undefined;
    this.#updateCheckCleanup?.();
    this.#updateCheckCleanup = undefined;
    this.#processLifecycle?.dispose();
    this.#processLifecycle = undefined;
    this.#terminalResizeCleanup?.();
    this.#terminalResizeCleanup = undefined;
    this.statusStreamLease.release();
  }

  async task<T>(title: string, callback: (task: TaskHandle) => T | Promise<T>): Promise<Awaited<T>>;
  async task<T>(
    title: string,
    options: TaskOptions,
    callback: (task: TaskHandle) => T | Promise<T>,
  ): Promise<Awaited<T>>;
  async task<T>(
    title: string,
    optionsOrCallback: TaskOptions | ((task: TaskHandle) => T | Promise<T>),
    maybeCallback?: (task: TaskHandle) => T | Promise<T>,
  ): Promise<Awaited<T>> {
    const options = typeof optionsOrCallback === "function" ? {} : optionsOrCallback;
    const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
    if (callback === undefined) {
      throw new TypeError("task callback is required");
    }
    return this.#runScopedTask(title, options, callback);
  }

  async #runScopedTask<T>(
    title: string,
    options: TaskOptions,
    callback: (task: TaskHandle) => T | Promise<T>,
    parent?: TaskHandle,
    workflowStep?: LaquWorkflowStepIdentity,
    readStepMetrics?: () => LaquWorkflowStepMetrics,
  ): Promise<Awaited<T>> {
    const handle =
      parent === undefined
        ? this.#createRootHandle(title, options, true)
        : this.#createChildHandle(parent.id, title, options, true, workflowStep, readStepMetrics);
    if (parent !== undefined) this.store.retainForScope(handle.id);
    this.#activeScopedTasks.add(handle);
    let result!: Awaited<T>;
    let callbackFailure: { error: unknown } | undefined;
    let cleanupFailure: { error: unknown } | undefined;
    try {
      result = await this.#taskCloseContext.run(handle, () => callback(handle));
      if (this.#acceptsHandleMutation(true)) {
        handle.succeed();
      }
    } catch (error) {
      callbackFailure = { error };
      if (this.#acceptsHandleMutation(true)) {
        if (options.signal?.aborted === true) {
          this.store.forceTerminalUpdate(handle.id, { status: "cancelled", message: "aborted" });
        } else {
          const message = unknownToMessage(error);
          this.store.forceTerminalUpdate(handle.id, { status: "failed", message });
        }
        this.markDirty(true);
      }
    } finally {
      this.store.releaseScope(handle.id);
      handle.dispose();
      this.#activeScopedTasks.delete(handle);
      if (this.#activeScopedTasks.size === 0) {
        this.#resolveScopedTasksDrained?.();
        this.#resolveScopedTasksDrained = undefined;
        this.#scopedTasksDrained = undefined;
      }
      try {
        await this.flush();
      } catch (error) {
        if (!(error instanceof LaquOutputError)) cleanupFailure = { error };
      }
      if (this.#closeRequestedByScopedTask && this.#activeScopedTasks.size === 0) {
        this.#closeRequestedByScopedTask = false;
        try {
          await this.#gracefulClosePromise;
        } catch (error) {
          if (!(error instanceof LaquOutputError)) cleanupFailure ??= { error };
        }
      }
    }
    if (callbackFailure !== undefined) {
      throw callbackFailure.error;
    }
    if (cleanupFailure !== undefined) {
      throw cleanupFailure.error;
    }
    return result;
  }

  workflow(
    tasks: readonly WorkflowTask[],
    options?: WorkflowOptions,
  ): Promise<readonly WorkflowTaskResult[]>;
  workflow<Context>(
    tasks: readonly WorkflowTask<Context>[],
    options: WorkflowOptions<Context>,
  ): Promise<readonly WorkflowTaskResult[]>;
  async workflow<Context>(
    tasks: readonly WorkflowTask<Context>[],
    options: WorkflowOptions<Context> = {} as WorkflowOptions<Context>,
  ): Promise<readonly WorkflowTaskResult[]> {
    const plan = prepareWorkflow(tasks, options);
    const journal = this.store.journal;
    const settings = { ...options, ...(journal && { recordWaitMetrics: true }) };
    const planSequence = journal?.declare({
      workflowKey: options.recordingKey ?? "",
      workflowPath: options.workflowPath ?? [],
      invocationKey: options.invocationKey ?? "default",
      steps: plan.steps.map((s) => ({ id: s.id ?? "", dependsOn: s.dependsOn ?? [] })),
    });
    return this.task(
      settings.title ?? "Workflow",
      settings.signal === undefined ? {} : { signal: settings.signal },
      (parent) =>
        runWorkflow(
          plan,
          settings,
          parent,
          (title, taskOptions, callback, workflowStep, readStepMetrics) =>
            this.#runScopedTask(
              title,
              taskOptions,
              callback,
              parent,
              workflowStep,
              readStepMetrics,
            ),
          settings.recordWaitMetrics === true || settings.recordStepMetrics === true
            ? this.workflowMetricsClock
            : undefined,
          journal,
          planSequence,
        ),
    );
  }

  iterate<T>(
    source: Iterable<T> | AsyncIterable<T>,
    options?: IterateOptions,
  ): AsyncIterableIterator<Awaited<T>> {
    return iterateProgress(
      (title, taskOptions) => this.createTask(title, taskOptions),
      source,
      options,
    );
  }

  trackProcess(child: ChildProcess, options: TrackProcessOptions): Promise<ProcessResult> {
    return this.task(
      options?.title ?? "Process",
      {
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        ...(options?.location === undefined ? {} : { location: options.location }),
      },
      async () => {
        const scope = this.#taskCloseContext.getStore()!;
        return trackChildProcess(
          child,
          options,
          (message) => this.#taskCloseContext.run(scope, () => this.log(message)),
          () => this.flush(),
          this.coordinator.failureSignal,
        );
      },
    );
  }

  meter(task: TaskHandle, options?: MeterOptions): Transform {
    this.#assertOpen();
    return createMeter(task, options);
  }

  createTask(title: string, options: TaskOptions = {}): TaskHandle {
    return this.#createRootHandle(title, options, false);
  }

  log(message: string): void {
    this.#assertLogWritable();
    this.store.addLog(message);
    this.markDirty(true);
  }

  async flush(): Promise<void> {
    do {
      this.#flushPromise ??= this.#flushOnce().finally(() => {
        this.#flushPromise = undefined;
      });
      await this.#flushPromise;
    } while (
      this.#dirty &&
      this.#state !== "closed" &&
      this.policy !== "silent" &&
      this.policy !== "never"
    );
  }

  async close(): Promise<void> {
    const calledFromScopedTask = this.#shouldDeferScopedClose();
    this.#beginDraining();
    this.#gracefulClosePromise ??= this.#closeAfterScopedTasks();
    if (calledFromScopedTask) {
      this.#closeRequestedByScopedTask = true;
      await this.flush();
      return;
    }
    await this.#gracefulClosePromise;
  }

  async #closeAfterScopedTasks(): Promise<void> {
    if (this.#activeScopedTasks.size > 0) {
      this.#scopedTasksDrained ??= new Promise<void>((resolve) => {
        this.#resolveScopedTasksDrained = resolve;
      });
      await this.#scopedTasksDrained;
    }
    await this.#finalize();
  }

  manageProcessLifecycle(): void {
    this.#processLifecycle ??= new ProcessLifecycleLease(() => {
      return this.#closeForProcessTermination();
    });
  }

  checkForUpdates(): void {
    this.#updateCheckCleanup = updateNotifier.subscribe((latest) => {
      if (this.#state !== "open") return;
      this.log(
        `Update available: laqu ${packageVersion} → ${latest}. Run npm install @0disoft/laqu@latest`,
      );
    });
  }

  async #closeForProcessTermination(): Promise<void> {
    this.#beginDraining();
    await waitForSettlement(this.#finalize(), fatalShutdownTimeoutMs);
  }

  async #flushOnce(): Promise<void> {
    if (this.policy === "silent" || this.policy === "never") {
      this.store.pruneWithoutOutput();
      await this.coordinator.flush();
      return;
    }
    do {
      if (this.#timer !== undefined) {
        clearTimeout(this.#timer);
        this.#timer = undefined;
      }
      this.#dirty = false;
      this.#renderOutput();
      await this.coordinator.flush();
    } while (this.#dirty && this.#state !== "closed");
  }

  #snapshot(): RuntimeSnapshot {
    return this.store.snapshot(this.resizeTarget === undefined ? true : "live");
  }

  #renderOutput(): void {
    const snapshot = this.#snapshot();
    if (snapshot.outputOverflowed === true) this.#reportJournalOverflow();
    this.coordinator.render(snapshot);
  }

  #reportJournalOverflow(): void {
    if (this.store.outputOverflow === "bytes") {
      this.coordinator.reportByteOverflow();
    } else {
      this.coordinator.reportFailure(
        new LaquOutputError(
          "LAQU_OUTPUT_BUFFER_OVERFLOW",
          "task and log output exceeded 4096 pending records",
        ),
      );
    }
  }

  #finalize(): Promise<void> {
    this.#finalizePromise ??= this.#finalizeOnce();
    return this.#finalizePromise;
  }

  async #finalizeOnce(): Promise<void> {
    if (this.#state === "closed") {
      return;
    }
    this.#state = "finalizing";
    this.#processLifecycle?.dispose();
    this.#processLifecycle = undefined;
    for (const handle of this.#handles) {
      handle.forceCancel();
    }
    let outputFailure: unknown;
    try {
      try {
        await this.flush();
      } catch (error) {
        outputFailure = error;
      }
      try {
        this.coordinator.finalize(this.#snapshot());
      } catch (error) {
        outputFailure ??= error;
      }
      if (this.github !== undefined && this.summaryFile !== undefined) {
        try {
          await this.github.writeSummary(this.summaryFile, this.#snapshot().summary);
        } catch (error) {
          const failure = new LaquOutputError(
            "LAQU_OUTPUT_SUMMARY_FAILED",
            "GitHub Actions summary could not be written",
            { cause: error },
          );
          this.coordinator.reportFailure(failure);
          outputFailure ??= failure;
        }
      }
      try {
        await this.coordinator.close();
      } catch (error) {
        outputFailure ??= error;
      }
      if (outputFailure !== undefined) {
        throw outputFailure;
      }
    } finally {
      this.#state = "closed";
      this.disposeInfrastructure();
    }
  }

  private markDirty(immediate = false): void {
    if (this.#state === "finalizing" || this.#state === "closed") {
      return;
    }
    if (this.policy === "silent" || this.policy === "never") {
      this.store.pruneWithoutOutput();
      return;
    }
    this.#dirty = true;
    if (this.store.outputOverflowed) {
      this.#reportJournalOverflow();
      return;
    }
    if (
      !this.#renderingOutputBatch &&
      this.store.needsOutputDrain() &&
      this.coordinator.canWriteImmediately()
    ) {
      this.#renderingOutputBatch = true;
      try {
        this.#renderOutput();
      } catch (error) {
        this.coordinator.reportFailure(
          new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status output batch failed", {
            cause: error,
          }),
        );
      } finally {
        this.#renderingOutputBatch = false;
      }
    }
    if (immediate) {
      this.#flushInBackground();
      return;
    }
    if (this.#timer !== undefined) {
      return;
    }
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        if (this.#dirty) {
          this.#flushInBackground();
        }
      },
      Math.round(1000 / defaultFlushHz),
    );
  }

  #flushInBackground(): void {
    void this.flush().catch(() => {
      this.#dirty = false;
    });
  }

  #shouldDeferScopedClose(): boolean {
    const scope = this.#taskCloseContext.getStore();
    return (
      scope !== undefined &&
      this.#activeScopedTasks.has(scope) &&
      this.#state !== "finalizing" &&
      this.#state !== "closed"
    );
  }

  #beginDraining(): void {
    if (this.#state === "open") {
      this.#updateCheckCleanup?.();
      this.#updateCheckCleanup = undefined;
      this.#state = "draining";
    }
  }

  #acceptsHandleMutation(allowDuringDrain: boolean): boolean {
    return this.#state === "open" || (this.#state === "draining" && allowDuringDrain);
  }

  #assertOpen(): void {
    if (this.#state !== "open") {
      throw new Error("Laqu runtime is closing");
    }
  }

  #assertLogWritable(): void {
    if (
      this.#state === "open" ||
      (this.#state === "draining" && this.#taskCloseContext.getStore() !== undefined)
    ) {
      return;
    }
    throw new Error("Laqu runtime is closing");
  }

  #assertHandleWritable(allowDuringDrain: boolean): void {
    if (!this.#acceptsHandleMutation(allowDuringDrain)) {
      throw new Error("Laqu runtime is closing");
    }
  }

  #createRootHandle(
    title: string,
    options: TaskOptions,
    allowDuringDrain: boolean,
  ): StoreTaskHandle {
    this.#assertOpen();
    const id = this.store.createTask(title, options);
    const handle = this.#createHandle(id, allowDuringDrain);
    if (allowDuringDrain) {
      this.store.retainForScope(id);
    }
    try {
      handle.bindSignal(options.signal);
    } catch (error) {
      this.store.releaseScope(id);
      throw error;
    }
    this.markDirty(true);
    return handle;
  }

  #createHandle(id: string, allowDuringDrain: boolean): StoreTaskHandle {
    let handle: StoreTaskHandle;
    handle = new StoreTaskHandle(
      id,
      this.store,
      (immediate) => this.markDirty(immediate),
      () => this.#assertHandleWritable(allowDuringDrain),
      (parentId, title, options) =>
        this.#createChildHandle(parentId, title, options, allowDuringDrain),
      () => {
        this.#handles.delete(handle);
      },
    );
    this.#handles.add(handle);
    return handle;
  }

  #createChildHandle(
    parentId: string,
    title: string,
    options: TaskOptions,
    allowDuringDrain: boolean,
    workflowStep?: LaquWorkflowStepIdentity,
    readStepMetrics?: () => LaquWorkflowStepMetrics,
  ): StoreTaskHandle {
    this.#assertHandleWritable(allowDuringDrain);
    const id = this.store.createTask(title, options, parentId, workflowStep, readStepMetrics);
    const handle = this.#createHandle(id, allowDuringDrain);
    handle.bindSignal(options.signal);
    this.markDirty(true);
    return handle;
  }
}

class ProcessLifecycleLease {
  readonly #onSignal: NodeJS.SignalsListener;
  readonly #onException: NodeJS.UncaughtExceptionListener;
  readonly #onRejection: NodeJS.UnhandledRejectionListener;

  constructor(cleanup: () => Promise<void>) {
    let terminationStarted = false;
    const runCleanup = (after: () => void) => {
      if (terminationStarted) {
        return;
      }
      terminationStarted = true;
      void cleanup().then(after, after);
    };
    this.#onSignal = (signal) => {
      runCleanup(() => {
        process.kill(process.pid, signal);
      });
    };
    this.#onException = (error) => {
      process.exitCode = 1;
      runCleanup(() => {
        setImmediate(() => {
          throw error;
        });
      });
    };
    this.#onRejection = (reason) => {
      process.exitCode = 1;
      runCleanup(() => {
        setImmediate(() => {
          throw unknownToRejectionError(reason);
        });
      });
    };
    process.once("SIGINT", this.#onSignal);
    process.once("SIGTERM", this.#onSignal);
    process.once("uncaughtException", this.#onException);
    process.once("unhandledRejection", this.#onRejection);
  }

  dispose(): void {
    process.off("SIGINT", this.#onSignal);
    process.off("SIGTERM", this.#onSignal);
    process.off("uncaughtException", this.#onException);
    process.off("unhandledRejection", this.#onRejection);
  }
}

class StoreTaskHandle implements TaskHandle {
  #abortCleanup: (() => void) | undefined;
  #disposed = false;

  constructor(
    readonly id: string,
    private readonly store: TaskStore,
    private readonly onChange: (immediate: boolean) => void,
    private readonly assertWritable: () => void,
    private readonly createChildHandle: (
      parentId: string,
      title: string,
      options: TaskOptions,
    ) => TaskHandle,
    private readonly onDispose: () => void,
  ) {}

  bindSignal(signal: AbortSignal | undefined): void {
    if (signal === undefined) {
      return;
    }
    if (signal.aborted) {
      this.cancel("aborted");
      return;
    }
    // Abort is an internal lifecycle transition, including while close drains work.
    const subscription = addAbortListener(signal, () => this.forceCancel("aborted"));
    this.#abortCleanup = () => subscription[Symbol.dispose]();
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#disposeAbortCleanup();
    this.onDispose();
  }

  forceCancel(message?: string): void {
    if (!this.#disposed) this.#finish("cancelled", message, "force");
  }

  setTotal(total: number): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, {
      progress: setTotalProgress(total, currentProgressValue(this.store.getProgress(this.id))),
    });
    this.onChange(false);
  }

  setCompleted(completed: number): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, {
      progress: setCompletedProgress(completed, this.store.getProgress(this.id)),
    });
    this.onChange(false);
  }

  advance(delta: number): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, {
      progress: advanceProgress(delta, this.store.getProgress(this.id)),
    });
    this.onChange(false);
  }

  setRatio(ratio: number): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, { progress: ratioProgress(ratio) });
    this.onChange(false);
  }

  setPercent(percent: number): void {
    this.setRatio(percent / 100);
  }

  setIndeterminate(message?: string): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, {
      progress: { kind: "indeterminate" },
      ...(message === undefined ? {} : { message }),
    });
    this.onChange(false);
  }

  setMessage(message: string): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, { message });
    this.onChange(false);
  }

  setDetail(detail: string): void {
    if (!this.#canMutate()) {
      return;
    }
    this.store.update(this.id, { detail });
    this.onChange(false);
  }

  succeed(message?: string): void {
    if (this.#canMutate()) this.#finish("succeeded", message);
  }

  fail(error?: unknown): void {
    if (this.#canMutate()) this.#finish("failed", unknownToMessage(error));
  }

  cancel(message?: string): void {
    if (this.#canMutate()) this.#finish("cancelled", message);
  }

  skip(message?: string): void {
    if (this.#canMutate()) this.#finish("skipped", message);
  }

  child(title: string, options: TaskOptions = {}): TaskHandle {
    this.assertWritable();
    if (this.#disposed) {
      throw new Error(`Cannot create child task under terminal task: ${this.id}`);
    }
    return this.createChildHandle(this.id, title, options);
  }

  #canMutate(): boolean {
    this.assertWritable();
    return !this.#disposed;
  }

  #finish(status: TerminalTaskStatus, message?: string, mode: "normal" | "force" = "normal"): void {
    const update = { status, ...(message === undefined ? {} : { message }) };
    if (mode === "force") this.store.forceTerminalUpdate(this.id, update);
    else this.store.update(this.id, update);
    this.dispose();
    this.onChange(true);
  }

  #disposeAbortCleanup(): void {
    this.#abortCleanup?.();
    this.#abortCleanup = undefined;
  }
}

async function waitForSettlement(promise: Promise<void>, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    void promise.then(finish, finish);
  });
}

function detectCapability(stream: StreamTarget, env: RuntimeEnvironment): StreamCapability {
  if (env.CI !== undefined) {
    return "ci";
  }
  if (env.TERM === "dumb") {
    return "dumb";
  }
  return stream.isTTY === true ? "tty" : "pipe";
}

function defaultUseColor(capability: StreamCapability, env: RuntimeEnvironment): boolean {
  if (env.NO_COLOR !== undefined) {
    return false;
  }
  if (env.FORCE_COLOR === "0") {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") {
    return true;
  }
  return capability === "tty";
}

function normalizedColumns(columns: number | undefined): number {
  if (typeof columns === "number" && Number.isSafeInteger(columns) && columns > 0) {
    return columns;
  }
  return 80;
}

function normalizedRows(rows: number | undefined, maxRows: number): number {
  if (typeof rows === "number" && Number.isSafeInteger(rows) && rows > 0) {
    return Math.min(rows, maxRows);
  }
  return maxRows;
}

function assertRuntimeOptions(options: RuntimeOptions): void {
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new TypeError("runtime options must be an object");
  }
  if (options.checkForUpdates !== undefined && typeof options.checkForUpdates !== "boolean") {
    throw new TypeError("checkForUpdates must be a boolean");
  }
  if (options.emitEmptySummary !== undefined && typeof options.emitEmptySummary !== "boolean") {
    throw new TypeError("emitEmptySummary must be a boolean");
  }
  assertStreamTarget(options.stdout, "stdout");
  assertStreamTarget(options.stderr, "stderr");
  assertStreamTarget(options.statusStream, "statusStream");
  assertOutputFormat(options.format);
  assertStreamCapability(options.streamCapability);
  assertProgressPolicy(options.progressPolicy);
  if (
    options.retention !== undefined &&
    (typeof options.retention !== "object" ||
      options.retention === null ||
      Array.isArray(options.retention))
  ) {
    throw new TypeError("retention must be an object");
  }
}

function assertStreamTarget(value: StreamTarget | undefined, name: string): void {
  if (value === undefined) {
    return;
  }
  if (!hasCallableProperty(value, "write")) {
    throw new TypeError(`${name} must be a writable stream target`);
  }
}

function hasCallableProperty(value: unknown, property: string): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof Reflect.get(value, property) === "function"
  );
}

function assertOutputFormat(format: RuntimeOptions["format"]): void {
  if (format === undefined || format === "human" || format === "json" || format === "ndjson") {
    return;
  }
  throw new TypeError("format must be one of: human, json, ndjson");
}

function assertStreamCapability(capability: RuntimeOptions["streamCapability"]): void {
  if (
    capability === undefined ||
    capability === "tty" ||
    capability === "ci" ||
    capability === "pipe" ||
    capability === "dumb"
  ) {
    return;
  }
  throw new TypeError("streamCapability must be one of: tty, ci, pipe, dumb");
}

function assertProgressPolicy(policy: RuntimeOptions["progressPolicy"]): void {
  if (
    policy === undefined ||
    policy === "auto" ||
    policy === "always" ||
    policy === "never" ||
    policy === "plain" ||
    policy === "jsonl" ||
    policy === "silent"
  ) {
    return;
  }
  throw new TypeError("progressPolicy must be one of: auto, always, never, plain, jsonl, silent");
}

function validatedPositiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a safe positive integer`);
  }
  return value;
}

function unknownToMessage(error: unknown): string | undefined {
  if (error === undefined) {
    return undefined;
  }
  if (isError(error)) {
    try {
      const message = error.message;
      return typeof message === "string" ? message : "Error";
    } catch {
      return "Error";
    }
  }
  if (typeof error === "string") {
    return error;
  }
  if (error === null) {
    return "Non-Error thrown";
  }
  if (
    typeof error === "number" ||
    typeof error === "boolean" ||
    typeof error === "bigint" ||
    typeof error === "symbol"
  ) {
    return String(error);
  }
  return "Non-Error thrown";
}

export function unknownToRejectionError(reason: unknown): Error {
  if (isError(reason)) {
    return reason;
  }
  const message = unknownToMessage(reason);
  return new Error(
    message === undefined
      ? "Unhandled promise rejection"
      : `Unhandled promise rejection: ${message}`,
    { cause: reason },
  );
}

function isError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    // A revoked Proxy or a throwing prototype trap must not replace the failure.
    return false;
  }
}

function acquireStatusStreamLease(stream: StreamTarget): StatusStreamLease | undefined {
  if (statusStreamLeases.has(stream)) {
    return undefined;
  }
  statusStreamLeases.add(stream);
  let released = false;
  return {
    release() {
      if (released) {
        return;
      }
      released = true;
      statusStreamLeases.delete(stream);
    },
  };
}

interface ResizeEventTarget {
  on(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

function subscribeToResize(stream: StreamTarget, listener: () => void): (() => void) | undefined {
  const target = stream as unknown as Partial<ResizeEventTarget>;
  if (typeof target.on !== "function" || typeof target.off !== "function") {
    return undefined;
  }
  try {
    target.on("resize", listener);
  } catch {
    return undefined;
  }
  return () => {
    try {
      target.off?.("resize", listener);
    } catch {
      // Resize events are an optional EventEmitter-compatible capability.
    }
  };
}
