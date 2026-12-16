import { ArtifactCleanupError } from "./artifacts.js";
import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { EventLineLimitError } from "./event-decoder.js";
import { OutputCoordinator } from "./output-coordinator.js";
import { RecordingRetentionError } from "./recording-state.js";
import { NullRenderer } from "./renderer.js";
import type { RuntimeEnvironment, StreamTarget } from "./types.js";
import { escapeJsonDisplayControls, sanitizeText } from "./width.js";

export const recordingLimitUsage = "[--max-tasks N] [--max-line-bytes N] [--max-retained-bytes N]";

export interface CliIO {
  stdin: Readable & { isTTY?: boolean };
  stdout: StreamTarget;
  stderr: StreamTarget;
  env: RuntimeEnvironment;
  signal?: AbortSignal;
}

export async function runRecordingCommand(
  io: CliIO,
  fallback: string,
  run: () => Promise<void | 1>,
): Promise<number> {
  try {
    return (await run()) ?? 0;
  } catch (error) {
    const cancelled = io.signal?.aborted === true;
    if (cancelled && !(error instanceof ArtifactCleanupError)) return 130;
    try {
      await message(
        io.stderr,
        `laqu: ${error instanceof Error ? recordingErrorMessage(error) : fallback}`,
      );
    } catch {
      /* Output failure already determines exit status. */
    }
    return cancelled ? 130 : 2;
  }
}

export async function withRecordingInput<T>(
  path: string | undefined,
  io: CliIO,
  run: (input: Readable) => Promise<T>,
): Promise<T> {
  if ((path === undefined || path === "-") && io.stdin.isTTY === true)
    throw new Error("provide an input file or pipe NDJSON to stdin");
  const input = path === undefined || path === "-" ? io.stdin : createReadStream(path);
  try {
    return await run(input);
  } finally {
    input.destroy();
  }
}

export function recordingErrorMessage(error: Error, byteOptions = false): string {
  if (byteOptions && error instanceof EventLineLimitError)
    return `${error.message}; increase --max-line-bytes`;
  if (error.cause instanceof RecordingRetentionError) {
    const message = `${error.message}; increase --max-tasks or reduce input payload size`;
    if (byteOptions && error.cause.byteLimit !== undefined)
      return `${message}; retained bytes exceed ${error.cause.byteLimit}, increase --max-retained-bytes`;
    return message;
  }
  return error.message;
}

export function parseCliLimit(flag: string, value: string | undefined): number {
  const max =
    flag === "--max-line-bytes" ||
    flag === "--max-retained-bytes" ||
    flag === "--max-step-tasks" ||
    flag === "--max-step-bytes" ||
    flag === "--max-step-identities" ||
    flag === "--max-step-identity-bytes"
      ? Number.MAX_SAFE_INTEGER
      : 100_000;
  const limit = Number(value);
  if (
    value === undefined ||
    !/^\d+$/u.test(value) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > max
  )
    throw new Error(`${flag} requires an integer between 1 and ${max}`);
  return limit;
}

export async function readCliJsonFile(
  path: string,
  { label, fileLabel, maxBytes }: { label: string; fileLabel: string; maxBytes: number },
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) {
      size += chunk.length;
      if (size > maxBytes) throw new Error(`${fileLabel} exceeds ${maxBytes} bytes`);
      chunks.push(chunk);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read failed";
    throw new Error(`cannot read ${label}: ${detail}`, { cause: error });
  }
  signal?.throwIfAborted();
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
  } catch (error) {
    throw new Error(`${label} must contain valid UTF-8 JSON`, { cause: error });
  }
}

export async function message(target: StreamTarget, text: string): Promise<void> {
  await writeLines(
    target,
    text
      .split("\n")
      .map((line) =>
        sanitizeText(line).replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#["),
      ),
  );
}

export function writeJsonReport(
  target: StreamTarget,
  report: object,
  maxBytes?: number,
): Promise<void> {
  // Keep terminal controls and CI command markers inert in the serialized report.
  const json = escapeJsonDisplayControls(JSON.stringify(report))
    .replaceAll("::", "\\u003a\\u003a")
    .replaceAll("##", "\\u0023\\u0023");
  if (maxBytes !== undefined && Buffer.byteLength(json) + 1 > maxBytes)
    throw new Error("baseline exceeds byte limit");
  return writeLines(target, [json]);
}

export async function writeLines(target: StreamTarget, lines: readonly string[]): Promise<void> {
  const output = new OutputCoordinator(target, new NullRenderer(), false);
  try {
    output.writeFrame({ kind: "plain", lines });
  } finally {
    await output.close();
  }
}
