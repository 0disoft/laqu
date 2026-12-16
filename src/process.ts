import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import type { ProcessOutputMode, ProcessResult, TrackProcessOptions } from "./types.js";

export type LaquProcessErrorCode =
  | "LAQU_PROCESS_EXIT"
  | "LAQU_PROCESS_SIGNAL"
  | "LAQU_PROCESS_OUTPUT_LIMIT";

export class LaquProcessError extends Error {
  override readonly name = "LaquProcessError";
  constructor(
    readonly code: LaquProcessErrorCode,
    message: string,
    readonly result: ProcessResult,
  ) {
    super(message);
  }
}

const trackedChildren = new WeakSet<ChildProcess>();

export async function trackChildProcess(
  child: ChildProcess,
  options: TrackProcessOptions,
  log: (message: string) => void,
  flush: () => Promise<void>,
  outputFailure: AbortSignal,
): Promise<ProcessResult> {
  validateOptions(child, options);
  if (trackedChildren.has(child)) throw new Error("child process is already tracked");
  trackedChildren.add(child);
  const modes = { stdout: options.stdout, stderr: options.stderr ?? "log" };
  const maxBuffer = options.maxBuffer ?? 1_048_576;
  const maxLineLength = options.maxLineLength ?? 16_384;
  const stopSignal =
    options.signal === undefined ? outputFailure : AbortSignal.any([options.signal, outputFailure]);
  const captured: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
  let capturedBytes = 0;
  let failure: { error: unknown } | undefined;
  let stopRequested = false;
  let closed = false;
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const result = (): ProcessResult => ({
    exitCode,
    signal,
    ...(modes.stdout === "capture" ? { stdout: Buffer.concat(captured.stdout) } : {}),
    ...(modes.stderr === "capture" ? { stderr: Buffer.concat(captured.stderr) } : {}),
  });
  const stop = () => {
    if (stopRequested || closed || child.exitCode !== null || child.signalCode !== null) return;
    stopRequested = true;
    killTimer = setTimeout(() => {
      if (!closed) {
        try {
          child.kill("SIGKILL");
        } catch (error) {
          failure ??= { error };
        }
      }
    }, options.killTimeoutMs ?? 1000);
    killTimer.unref();
    try {
      child.kill("SIGTERM");
    } catch (error) {
      failure ??= { error };
    }
  };
  const fail = (error: unknown) => {
    failure ??= { error };
    stop();
    // A descendant may keep inherited pipes open after the direct child exits.
    // Release our read ends on failure so cancellation can still finish.
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const onError = (error: Error) => fail(error);
  const onAbort = () => fail(stopSignal.reason);
  let onClose!: (code: number | null, childSignal: NodeJS.Signals | null) => void;
  const closePromise = new Promise<void>((resolve) => {
    onClose = (code, childSignal) => {
      closed = true;
      exitCode = code;
      signal = childSignal;
      clearTimeout(killTimer);
      resolve();
    };
    child.once("close", onClose);
    child.on("error", onError);
  });

  async function pump(
    stream: Readable,
    channel: "stdout" | "stderr",
    mode: ProcessOutputMode,
  ): Promise<void> {
    const decoder = new StringDecoder("utf8");
    let pending = "";
    let lines = 0;
    const emit = async (text: string) => {
      log(text);
      if (++lines % 128 === 0) await flush();
    };
    const emitText = async (text: string, final = false) => {
      pending += text;
      let start = 0;
      while (start < pending.length) {
        const newline = pending.indexOf("\n", start);
        const lineEnd =
          newline < 0
            ? pending.length
            : newline > start && pending[newline - 1] === "\r"
              ? newline - 1
              : newline;
        while (lineEnd - start > maxLineLength) {
          // Wait for the next chunk to distinguish a CRLF from a literal CR.
          if (
            !final &&
            newline < 0 &&
            lineEnd - start === maxLineLength + 1 &&
            pending.endsWith("\r")
          )
            break;
          // Keep surrogate pairs together when fragmenting long UTF-8 log lines.
          const boundary = start + maxLineLength;
          const end = /[\uD800-\uDBFF]/u.test(pending[boundary - 1]!) ? boundary - 1 : boundary;
          await emit(pending.slice(start, end));
          start = end;
        }
        if (newline < 0) break;
        await emit(pending.slice(start, lineEnd));
        start = newline + 1;
      }
      pending = pending.slice(start);
      if (final && pending !== "") {
        await emit(pending);
        pending = "";
      }
    };
    try {
      for await (const chunk of stream) {
        if (failure !== undefined) continue;
        const bytes = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as string, stream.readableEncoding ?? "utf8");
        if (mode === "capture") {
          const remaining = maxBuffer - capturedBytes;
          if (bytes.length > remaining) {
            if (remaining > 0) captured[channel].push(Buffer.from(bytes.subarray(0, remaining)));
            fail(
              new LaquProcessError(
                "LAQU_PROCESS_OUTPUT_LIMIT",
                "captured child output exceeded maxBuffer",
                result(),
              ),
            );
          } else {
            captured[channel].push(Buffer.from(bytes));
            capturedBytes += bytes.length;
          }
        } else if (mode === "log") await emitText(decoder.write(bytes));
      }
      if (mode === "log" && failure === undefined) {
        await emitText(decoder.end(), true);
        await flush();
      }
    } catch (error) {
      fail(error);
    }
  }

  try {
    stopSignal.addEventListener("abort", onAbort, { once: true });
    if (stopSignal.aborted) onAbort();
    await Promise.all([
      closePromise,
      pump(child.stdout!, "stdout", modes.stdout),
      pump(child.stderr!, "stderr", modes.stderr),
    ]);
    if (failure !== undefined) throw failure.error;
    const output = result();
    if (signal !== null)
      throw new LaquProcessError(
        "LAQU_PROCESS_SIGNAL",
        `child process terminated by ${signal}`,
        output,
      );
    if (exitCode !== 0)
      throw new LaquProcessError(
        "LAQU_PROCESS_EXIT",
        `child process exited with code ${exitCode}`,
        output,
      );
    return output;
  } finally {
    clearTimeout(killTimer);
    stopSignal.removeEventListener("abort", onAbort);
    child.off("error", onError);
    child.off("close", onClose);
    trackedChildren.delete(child);
  }
}

function validateOptions(child: ChildProcess, options: TrackProcessOptions): void {
  if (typeof options !== "object" || options === null)
    throw new TypeError("trackProcess options are required");
  for (const [key, mode] of [
    ["stdout", options.stdout],
    ["stderr", options.stderr ?? "log"],
  ]) {
    if (mode !== "capture" && mode !== "log" && mode !== "ignore")
      throw new TypeError(`${key} must be capture, log, or ignore`);
  }
  for (const [key, value] of [
    ["maxBuffer", options.maxBuffer ?? 1_048_576],
    ["maxLineLength", options.maxLineLength ?? 16_384],
    ["killTimeoutMs", options.killTimeoutMs ?? 1000],
  ] as const) {
    if (
      !Number.isSafeInteger(value) ||
      value < (key === "maxLineLength" ? 2 : 0) ||
      (key === "killTimeoutMs" && value > 2_147_483_647)
    )
      throw new TypeError(`${key} is out of range`);
  }
  if (child.stdout === null || child.stderr === null)
    throw new TypeError("trackProcess requires piped stdout and stderr");
  if (
    (child.exitCode !== null || child.signalCode !== null) &&
    child.stdout.destroyed &&
    child.stderr.destroyed
  )
    throw new Error("attach trackProcess before child stdio closes");
}
