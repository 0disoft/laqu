import { Writable } from "node:stream";

import { neutralizeWorkflowCommands } from "./github-actions.js";
import type { PendingOutputBudget } from "./output-budget.js";
import type { Frame, JsonSerialization, Renderer } from "./renderer.js";
import type { RuntimeSnapshot } from "./task-store.js";
import type { StreamTarget } from "./types.js";
import { TerminalScreen } from "./terminal-screen.js";
import { escapeJsonDisplayControls } from "./width.js";

type JsonEvents = Extract<Frame, { readonly kind: "json" }>["events"];

interface PendingLiveFrame {
  readonly kind: "live";
  readonly scrollbackLines: string[];
  lines: readonly string[];
  bytes: number;
  lineBytes: number;
}

interface PendingChunk {
  readonly kind: "chunk";
  readonly chunk: string;
  readonly bytes: number;
}

interface PendingWrite {
  readonly bytes: number;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

export type LaquOutputErrorCode =
  | "LAQU_OUTPUT_SUMMARY_FAILED"
  | "LAQU_OUTPUT_WRITE_FAILED"
  | "LAQU_OUTPUT_WRITE_TIMEOUT"
  | "LAQU_OUTPUT_STREAM_IN_USE"
  | "LAQU_OUTPUT_BACKPRESSURE_TIMEOUT"
  | "LAQU_OUTPUT_BACKPRESSURE_UNSUPPORTED"
  | "LAQU_OUTPUT_BUFFER_OVERFLOW";

export class LaquOutputError extends Error {
  override readonly name = "LaquOutputError";

  constructor(
    readonly code: LaquOutputErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class OutputCoordinator {
  stats: import("./output-stats.js").OutputStats | undefined;
  #sampleQueue() {
    if (!this.stats) return;
    this.stats.pendingFrames = this.#pendingCount;
    this.stats.pendingBytes = this.#pendingBytes;
    this.stats.peakPendingBytes = Math.max(this.stats.peakPendingBytes, this.#pendingBytes);
  }
  readonly lease = { closed: false };
  readonly #screen: TerminalScreen;
  #waitingForDrain = false;
  #drainPromise: Promise<void> | undefined;
  #drainTimer: ReturnType<typeof setTimeout> | undefined;
  #settleDrain: (() => void) | undefined;
  #protectWorkflowOutput = false;
  #jsonArrayStarted = false;
  #jsonArrayNeedsComma = false;
  readonly #pendingFrames: (PendingChunk | undefined)[] = [];
  #pendingHead = 0;
  #pendingLiveFrame: PendingLiveFrame | undefined;
  #pendingLiveFrameCount = 0;
  #pendingCount = 0;
  #pendingBytes = 0;
  readonly #pendingWrites = new Set<PendingWrite>();
  #writePromise: Promise<void> | undefined;
  #resolveWrites: (() => void) | undefined;
  #outputError: LaquOutputError | undefined;
  #failureController: AbortController | undefined;
  readonly #onStreamError = (error: unknown): void => {
    this.#fail(
      new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status stream emitted an error", {
        cause: error,
      }),
    );
  };
  readonly #onStreamClose = (): void => {
    this.#fail(new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status stream closed"));
  };
  readonly #onStreamFinish = (): void => {
    this.#fail(new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status stream finished"));
  };

  constructor(
    private readonly target: StreamTarget,
    private readonly renderer: Renderer,
    private readonly live: boolean,
    private readonly jsonSerialization: JsonSerialization = "none",
    private readonly backpressureTimeoutMs = 1_000,
    private readonly maxPendingFrames = 4_096,
    private readonly budget?: PendingOutputBudget,
  ) {
    this.#screen = new TerminalScreen(live);
    if (target.on !== undefined && target.off !== undefined) {
      try {
        target.on("error", this.#onStreamError);
        target.on("close", this.#onStreamClose);
        target.on("finish", this.#onStreamFinish);
      } catch (error) {
        target.off("error", this.#onStreamError);
        target.off("close", this.#onStreamClose);
        target.off("finish", this.#onStreamFinish);
        throw error;
      }
    }
  }

  protectWorkflowOutput(): void {
    this.#protectWorkflowOutput = true;
  }

  render(snapshot: RuntimeSnapshot): void {
    if (this.lease.closed || this.#outputError !== undefined) {
      return;
    }
    this.writeFrame(this.renderer.render(snapshot));
  }

  get failureSignal(): AbortSignal {
    if (this.#outputError !== undefined) return AbortSignal.abort(this.#outputError);
    this.#failureController ??= new AbortController();
    return this.#failureController.signal;
  }

  reportFailure(error: LaquOutputError): void {
    this.#fail(error);
  }

  reportByteOverflow(): void {
    this.#fail(
      new LaquOutputError(
        "LAQU_OUTPUT_BUFFER_OVERFLOW",
        `pending status output exceeded ${this.budget?.limit} bytes`,
      ),
    );
  }

  canWriteImmediately(): boolean {
    // Pending completion callbacks do not block writes accepted without backpressure.
    return (
      !this.lease.closed &&
      this.#outputError === undefined &&
      !this.#waitingForDrain &&
      this.#pendingCount === 0
    );
  }

  writeFrame(frame: Frame): void {
    if (frame.kind === "none" || this.lease.closed || this.#outputError !== undefined) {
      return;
    }
    if (this.#protectWorkflowOutput) {
      if (frame.kind === "plain") {
        frame = { kind: "plain", lines: frame.lines.map(neutralizeWorkflowCommands) };
      } else if (frame.kind === "live") {
        frame = {
          kind: "live",
          lines: frame.lines.map(neutralizeWorkflowCommands),
          scrollbackLines: frame.scrollbackLines.map(neutralizeWorkflowCommands),
        };
      }
    }
    const queued = this.#waitingForDrain || this.#pendingCount > 0;
    if (queued && this.#pendingCount >= this.maxPendingFrames) {
      this.#fail(
        new LaquOutputError(
          "LAQU_OUTPUT_BUFFER_OVERFLOW",
          `status output exceeded ${this.maxPendingFrames} pending frames`,
        ),
      );
      return;
    }
    if (frame.kind === "live") {
      if (queued) this.#enqueueLive(frame);
      else this.#writeLive(frame.scrollbackLines, frame.lines);
      return;
    }
    const chunk =
      frame.kind === "plain"
        ? `${frame.lines.join("\n")}\n`
        : frame.encoded
          ? this.#encoded(frame.encoded, frame.ndjson)
          : this.#serializeJson(frame.events);
    if (chunk.length === 0) return;
    const bytes = this.#bytes(chunk);
    if (!this.#reserveBytes(0, bytes)) return;
    if (queued) {
      this.#pendingFrames.push({ kind: "chunk", chunk, bytes });
      this.#pendingCount += 1;
      this.#pendingBytes += bytes;
      if (this.stats) this.#sampleQueue();
    } else this.#writeRaw(chunk, bytes);
  }

  finalize(snapshot: RuntimeSnapshot): void {
    if (this.lease.closed || this.#outputError !== undefined) {
      return;
    }
    this.writeFrame(this.renderer.finalize?.(snapshot) ?? { kind: "none" });
  }

  invalidateLiveLayout(columns: number): void {
    if (this.live && !this.lease.closed) this.#screen.resize(columns);
  }

  async flush(): Promise<void> {
    while (true) {
      this.#throwIfFailed();
      if (this.#drainPromise !== undefined) {
        await this.#drainPromise;
        continue;
      }
      if (this.#writePromise !== undefined) {
        await this.#writePromise;
        continue;
      }
      const pending = this.#dequeuePending();
      if (pending === undefined) {
        break;
      }
      if (pending.kind === "live")
        this.#writeLive(pending.scrollbackLines, pending.lines, pending.bytes);
      else this.#writeRaw(pending.chunk, pending.bytes);
    }
    this.#throwIfFailed();
  }

  async close(): Promise<void> {
    if (this.lease.closed) {
      this.#throwIfFailed();
      return;
    }

    let closeFailure: unknown;
    try {
      if (this.#outputError === undefined) {
        try {
          await this.flush();
        } catch (error) {
          closeFailure = error;
        }
      }
      if (
        closeFailure === undefined &&
        this.#outputError === undefined &&
        this.jsonSerialization === "array"
      ) {
        this.#writeRaw(this.#jsonArrayStarted ? "]\n" : "[]\n");
        try {
          await this.flush();
        } catch (error) {
          closeFailure = error;
        }
      }
      if (this.live) {
        const cleanup = this.#screen.cleanup();
        if (closeFailure === undefined && this.#outputError === undefined) {
          this.#writeRaw(cleanup);
          try {
            await this.flush();
          } catch (error) {
            closeFailure = error;
            this.#writeBestEffortRaw(cleanup);
          }
        } else {
          this.#writeBestEffortRaw(cleanup);
        }
      }
    } finally {
      this.#settleDrain?.();
      if (
        this.target instanceof Writable &&
        this.target.closed &&
        this.#outputError !== undefined
      ) {
        // A completed destroy can still have its final stream events queued on nextTick.
        await new Promise<void>((resolve) => process.nextTick(resolve));
      }
      this.target.off?.("error", this.#onStreamError);
      this.target.off?.("close", this.#onStreamClose);
      this.target.off?.("finish", this.#onStreamFinish);
      this.lease.closed = true;
      this.#screen.reset();
      this.#jsonArrayStarted = false;
      this.#jsonArrayNeedsComma = false;
      this.#clearPending();
      this.renderer.dispose?.();
    }

    if (closeFailure !== undefined) {
      throw closeFailure;
    }
    this.#throwIfFailed();
  }

  #enqueueLive(frame: Extract<Frame, { readonly kind: "live" }>): void {
    const pending = this.#pendingLiveFrame;
    const previous = pending?.bytes ?? 0;
    const lineBytes = !this.budget && !this.stats ? 0 : utf8LineBytes(frame.lines, false);
    const scrollbackBytes =
      !this.budget && !this.stats ? 0 : utf8LineBytes(frame.scrollbackLines, true);
    const bytes = previous - (pending?.lineBytes ?? 0) + lineBytes + scrollbackBytes;
    if (!this.#reserveBytes(previous, bytes)) return;
    if (pending === undefined) {
      this.#pendingLiveFrame = {
        kind: "live",
        scrollbackLines: [...frame.scrollbackLines],
        lines: frame.lines,
        bytes,
        lineBytes,
      };
    } else {
      for (const line of frame.scrollbackLines) pending.scrollbackLines.push(line);
      if (this.stats) this.stats.coalescedFrames++;
      pending.lines = frame.lines;
      pending.bytes = bytes;
      pending.lineBytes = lineBytes;
    }
    this.#pendingCount += 1;
    this.#pendingLiveFrameCount += 1;
    this.#pendingBytes += bytes - previous;
    if (this.stats) this.#sampleQueue();
  }

  #dequeuePending(): PendingChunk | PendingLiveFrame | undefined {
    const frame = this.#pendingFrames[this.#pendingHead];
    if (frame !== undefined) {
      this.#pendingFrames[this.#pendingHead] = undefined;
      this.#pendingHead += 1;
      this.#pendingCount -= 1;
      this.#pendingBytes -= frame.bytes;
      if (this.stats) this.#sampleQueue();
      if (this.#pendingHead === this.#pendingFrames.length) {
        this.#pendingFrames.length = 0;
        this.#pendingHead = 0;
      } else if (
        this.#pendingHead >= 1_024 &&
        this.#pendingHead * 2 >= this.#pendingFrames.length
      ) {
        // Bound empty slots even when steady backpressure keeps the queue nonempty.
        this.#pendingFrames.splice(0, this.#pendingHead);
        this.#pendingHead = 0;
      }
      return frame;
    }
    if (this.#pendingLiveFrame !== undefined) {
      const liveFrame = this.#pendingLiveFrame;
      this.#pendingLiveFrame = undefined;
      this.#pendingCount -= this.#pendingLiveFrameCount;
      this.#pendingBytes -= liveFrame.bytes;
      if (this.stats) this.#sampleQueue();
      this.#pendingLiveFrameCount = 0;
      return liveFrame;
    }
    return undefined;
  }

  #clearPending(): void {
    this.budget?.release(this.#pendingBytes);
    this.#pendingBytes = 0;
    this.#pendingFrames.length = 0;
    this.#pendingHead = 0;
    this.#pendingLiveFrame = undefined;
    this.#pendingLiveFrameCount = 0;
    this.#pendingCount = 0;
    if (this.stats) this.#sampleQueue();
  }

  #encoded(lines: readonly string[], ndjson?: string) {
    let chunk: string;
    if (this.jsonSerialization === "array") {
      chunk = (this.#jsonArrayStarted ? "," : "[") + lines.map((l) => l.slice(0, -1)).join(",");
      this.#jsonArrayStarted = this.#jsonArrayNeedsComma = true;
    } else chunk = ndjson ?? lines.join("");
    const json = escapeJsonDisplayControls(chunk);
    return this.#protectWorkflowOutput ? json.replaceAll("##[", "\\u0023#[") : json;
  }
  #serializeJson(events: JsonEvents): string {
    if (events.length === 0) {
      return "";
    }
    if (this.jsonSerialization === "array") {
      let chunk = "";
      if (!this.#jsonArrayStarted) {
        chunk += "[";
        this.#jsonArrayStarted = true;
      }
      for (const event of events) {
        chunk += `${this.#jsonArrayNeedsComma ? "," : ""}${this.#serializeEvent(event)}`;
        this.#jsonArrayNeedsComma = true;
      }
      return chunk;
    }
    return `${events.map((event) => this.#serializeEvent(event)).join("\n")}\n`;
  }

  #serializeEvent(event: JsonEvents[number]): string {
    const json = escapeJsonDisplayControls(JSON.stringify(event));
    // The legacy command marker is active even inside a JSON string.
    return this.#protectWorkflowOutput ? json.replaceAll("##[", "\\u0023#[") : json;
  }

  #writeLive(scrollbackLines: readonly string[], lines: readonly string[], reserved = 0): void {
    const chunk = this.#screen.render(scrollbackLines, lines);
    if (chunk === undefined) {
      this.budget?.release(reserved);
      return;
    }
    const bytes = this.#bytes(chunk);
    if (!this.#reserveBytes(reserved, bytes)) {
      this.budget?.release(reserved);
      return;
    }
    this.#screen.recordFrame(lines);
    this.#writeRaw(chunk, bytes);
  }

  #bytes(chunk: string): number {
    return !this.budget && !this.stats ? 0 : Buffer.byteLength(chunk);
  }

  #reserveBytes(previous: number, next: number): boolean {
    if (this.budget === undefined || this.budget.replace(previous, next)) return true;
    this.reportByteOverflow();
    return false;
  }

  #writeRaw(chunk: string, reserved?: number): void {
    if (chunk.length === 0 || this.lease.closed || this.#outputError !== undefined) {
      this.budget?.release(reserved ?? 0);
      return;
    }
    const bytes = reserved ?? this.#bytes(chunk);
    if (reserved === undefined && !this.#reserveBytes(0, bytes)) return;
    let accepted: boolean;
    const trackedWrite = this.target instanceof Writable ? this.#trackWrite(bytes) : undefined;
    try {
      accepted =
        trackedWrite === undefined
          ? this.target.write(chunk)
          : (this.target as Writable).write(chunk, (error) =>
              this.#settleWrite(trackedWrite, error),
            );
    } catch (error) {
      if (trackedWrite !== undefined) {
        this.#settleWrite(trackedWrite);
      } else this.budget?.release(bytes);
      this.#fail(
        new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status output write failed", {
          cause: error,
        }),
      );
      return;
    }
    if (accepted !== false || this.#outputError !== undefined) {
      if (trackedWrite === undefined) this.budget?.release(bytes);
      return;
    }
    if (this.target.on === undefined || this.target.off === undefined) {
      if (trackedWrite === undefined) this.budget?.release(bytes);
      this.#fail(
        new LaquOutputError(
          "LAQU_OUTPUT_BACKPRESSURE_UNSUPPORTED",
          "status stream returned backpressure without removable drain listeners",
        ),
      );
      return;
    }
    this.#waitForDrain(trackedWrite === undefined ? bytes : 0);
  }

  #trackWrite(bytes: number): PendingWrite {
    if (this.#pendingWrites.size === 0) {
      this.#writePromise = new Promise((resolve) => {
        this.#resolveWrites = resolve;
      });
    }
    const pending: PendingWrite = {
      bytes,
      settled: false,
      timer: setTimeout(() => {
        this.#fail(
          new LaquOutputError(
            "LAQU_OUTPUT_WRITE_TIMEOUT",
            `status output write did not complete within ${this.backpressureTimeoutMs}ms`,
          ),
        );
      }, this.backpressureTimeoutMs),
    };
    this.#pendingWrites.add(pending);
    return pending;
  }

  #settleWrite(pending: PendingWrite, error?: Error | null): void {
    if (pending.settled) {
      if (error != null && this.lease.closed) {
        this.#guardLateWriteError(error);
      }
      return;
    }
    if (error != null) {
      this.#guardLateWriteError(error);
      this.#fail(
        new LaquOutputError("LAQU_OUTPUT_WRITE_FAILED", "status output write failed", {
          cause: error,
        }),
      );
      return;
    }
    pending.settled = true;
    clearTimeout(pending.timer);
    this.#pendingWrites.delete(pending);
    this.budget?.release(pending.bytes);
    if (this.#pendingWrites.size === 0) {
      this.#resolveWrites?.();
      this.#resolveWrites = undefined;
      this.#writePromise = undefined;
    }
  }

  #guardLateWriteError(error: Error): void {
    const target = this.target;
    if (
      !(target instanceof Writable) ||
      target.listenerCount("error") > Number(!this.lease.closed)
    ) {
      return;
    }
    // Node can defer the matching error while the Writable destroys its underlying resource.
    const release = (): void => {
      target.off("error", onError);
      target.off("close", release);
    };
    const onError = (emitted: Error): void => {
      if (emitted === error) release();
      else if (target.listenerCount("error") === 1) throw emitted;
    };
    target.on("error", onError);
    target.once("close", release);
    setImmediate(() => {
      if (!target.destroyed || target.closed) release();
    });
  }

  #waitForDrain(bytes: number): void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#drainPromise = promise;
    const started = this.stats ? performance.now() : 0;
    if (this.stats) this.stats.drainCount++;
    this.#waitingForDrain = true;
    let registering = true;
    const removeListener = () => {
      try {
        this.target.off?.("drain", settle);
      } catch (error) {
        this.#fail(
          new LaquOutputError(
            "LAQU_OUTPUT_WRITE_FAILED",
            "could not remove status drain listener",
            {
              cause: error,
            },
          ),
        );
      }
    };
    const settle = () => {
      if (this.#settleDrain !== settle) return;
      clearTimeout(this.#drainTimer);
      this.#drainTimer = undefined;
      if (this.stats) this.stats.drainWaitMs += performance.now() - started;
      this.#waitingForDrain = false;
      this.#drainPromise = undefined;
      this.#settleDrain = undefined;
      this.budget?.release(bytes);
      if (!registering) removeListener();
      resolve();
    };
    this.#settleDrain = settle;
    this.#drainTimer = setTimeout(() => {
      this.#fail(
        new LaquOutputError(
          "LAQU_OUTPUT_BACKPRESSURE_TIMEOUT",
          `status stream did not drain within ${this.backpressureTimeoutMs}ms`,
        ),
      );
    }, this.backpressureTimeoutMs);
    try {
      this.target.on?.("drain", settle);
    } catch (error) {
      this.#fail(
        new LaquOutputError(
          "LAQU_OUTPUT_WRITE_FAILED",
          "could not register status drain listener",
          {
            cause: error,
          },
        ),
      );
    } finally {
      registering = false;
      // A custom stream can notify or fail while registering its listener.
      if (this.#settleDrain !== settle) removeListener();
    }
  }

  #writeBestEffortRaw(chunk: string): void {
    if (chunk.length === 0) {
      return;
    }
    try {
      if (this.target instanceof Writable) {
        this.target.write(chunk, (error) => {
          if (error != null && this.lease.closed) this.#guardLateWriteError(error);
        });
      } else {
        this.target.write(chunk);
      }
    } catch {
      // The original output failure remains authoritative.
    }
  }

  #fail(error: LaquOutputError): void {
    this.#storeError(error);
    this.#settleDrain?.();
  }

  #storeError(error: LaquOutputError): void {
    this.#outputError ??= error;
    this.#clearPending();
    for (const pending of this.#pendingWrites) {
      pending.settled = true;
      clearTimeout(pending.timer);
      this.budget?.release(pending.bytes);
    }
    this.#pendingWrites.clear();
    this.#resolveWrites?.();
    this.#resolveWrites = undefined;
    this.#writePromise = undefined;
    this.#failureController?.abort(this.#outputError);
  }

  #throwIfFailed(): void {
    if (this.#outputError !== undefined) {
      throw this.#outputError;
    }
  }
}

function utf8LineBytes(lines: readonly string[], trailingNewline: boolean): number {
  const separators = lines.length - Number(!trailingNewline && lines.length > 0);
  return lines.reduce((bytes, line) => bytes + Buffer.byteLength(line), separators);
}
