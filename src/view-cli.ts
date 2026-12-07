import type { Readable } from "node:stream";
import { baselineUsage } from "./baseline-cli.js";
import {
  message,
  parseCliLimit,
  recordingErrorMessage,
  recordingLimitUsage,
  runRecordingCommand,
  withRecordingInput,
  type CliIO,
} from "./cli-io.js";
import { OutputCoordinator } from "./output-coordinator.js";
import { compareUsage, inspectUsage } from "./inspect-cli.js";
import { policyUsage } from "./policy-cli.js";
import { AnsiLiveRenderer, PlainLogRenderer, type Frame, type Renderer } from "./renderer.js";
import { compileTheme } from "./theme.js";
import { wrapToColumns } from "./width.js";
import { readViewEventRecords } from "./view-parse.js";
import { defaultMaxRecordingTasks, defaultMaxRetainedBytes } from "./recording-state.js";
import { ViewState } from "./view-state.js";

const usage = `Usage: laqu view [file|-] [--plain] [--max-rows N] ${recordingLimitUsage} [--require-summary]\n       ${inspectUsage}\n       ${compareUsage}\n       ${policyUsage}\n       ${baselineUsage}\n       laqu --help\n\nRead schema-v1 NDJSON from a file or stdin. View status stays on stderr.\nUse --require-summary with view or inspect to fail if the recording ends without a final summary.\nExit 0: valid input read (including recorded task failures). Exit 2: argument/input/output error.\n`;

export function runViewCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "viewer failed", async () => {
    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
      await message(io.stdout, usage.trimEnd());
      return;
    }
    if (args[0] !== "view") throw new Error("expected the view command; use laqu --help");
    let path: string | undefined;
    let plain = false;
    let requireSummary = false;
    let maxRows = 12;
    let maxTasks = defaultMaxRecordingTasks;
    let maxLineBytes: number | undefined;
    let maxRetainedBytes: number | undefined;
    let literal = false;
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]!;
      if (!literal && arg === "--") {
        literal = true;
        continue;
      }
      if (!literal && (arg === "--help" || arg === "-h")) {
        await message(io.stdout, usage.trimEnd());
        return;
      }
      if (!literal && arg === "--plain") {
        plain = true;
        continue;
      }
      if (!literal && arg === "--require-summary") {
        requireSummary = true;
        continue;
      }
      if (
        !literal &&
        (arg === "--max-rows" ||
          arg === "--max-tasks" ||
          arg === "--max-line-bytes" ||
          arg === "--max-retained-bytes")
      ) {
        const limit = parseCliLimit(arg, args[++index]);
        if (arg === "--max-rows") maxRows = limit;
        else if (arg === "--max-tasks") maxTasks = limit;
        else if (arg === "--max-line-bytes") maxLineBytes = limit;
        else maxRetainedBytes = limit;
        continue;
      }
      if (!literal && arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      if (path !== undefined) throw new Error("view accepts one input file");
      path = arg;
    }
    await withRecordingInput(path, io, (input) =>
      view(input, io, { plain, maxRows, maxTasks, maxLineBytes, maxRetainedBytes, requireSummary }),
    );
  });
}

async function view(
  input: Readable,
  io: CliIO,
  {
    plain,
    maxRows,
    maxTasks,
    maxLineBytes,
    maxRetainedBytes,
    requireSummary,
  }: {
    plain: boolean;
    maxRows: number;
    maxTasks: number;
    maxLineBytes: number | undefined;
    maxRetainedBytes: number | undefined;
    requireSummary: boolean;
  },
): Promise<void> {
  const live =
    !plain && io.stderr.isTTY === true && io.env["CI"] === undefined && io.env["TERM"] !== "dumb";
  const columns = () => Math.max(1, Math.min(1000, io.stderr.columns ?? 80));
  const rows = () => Math.max(1, Math.min(io.stderr.rows ?? maxRows, maxRows));
  const state = new ViewState({
    maxTasks,
    maxBytes: maxRetainedBytes ?? defaultMaxRetainedBytes,
    live,
  });
  const theme = compileTheme({ useColor: live && io.env["NO_COLOR"] === undefined });
  const base = live
    ? new AnsiLiveRenderer(theme, columns, rows, ["eta", "rate", "elapsed"])
    : new PlainLogRenderer(theme, undefined, undefined, ["eta", "rate", "elapsed"]);
  const clean = (frame: Frame): Frame => {
    const text = (value: string) =>
      value.replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#[");
    if (frame.kind === "plain") return { kind: "plain", lines: frame.lines.map(text) };
    if (frame.kind === "live")
      return {
        ...frame,
        lines: frame.lines.map(text),
        scrollbackLines: frame.scrollbackLines.map(text),
      };
    return frame;
  };
  const renderer: Renderer = {
    render: (snapshot) => clean(base.render(snapshot)),
    finalize: (snapshot) => {
      const frame = base.render(snapshot);
      const summary = state.summaryText(snapshot);
      return clean(
        frame.kind === "live"
          ? {
              ...frame,
              scrollbackLines: [
                ...frame.scrollbackLines,
                ...summary.flatMap((line) => wrapToColumns(line, columns())),
              ],
            }
          : { kind: "plain", lines: [...(frame.kind === "plain" ? frame.lines : []), ...summary] },
      );
    },
  };
  const coordinator = new OutputCoordinator(io.stderr, renderer, live);
  const outputSignal = coordinator.failureSignal;
  const renderPending = () => {
    if (base instanceof PlainLogRenderer) {
      const records = state.takePlainRecords();
      if (records !== undefined) {
        coordinator.writeFrame(clean(base.renderRecords(records)));
        return;
      }
    }
    coordinator.render(state.snapshot(live ? "live" : undefined));
  };
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deliveryFailure: { error: unknown } | undefined;
  const flush = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (dirty) {
      dirty = false;
      renderPending();
    }
    await coordinator.flush();
  };
  const failDelivery = (error: unknown) => {
    deliveryFailure ??= { error };
    input.destroy();
  };
  const backgroundFlush = () => void flush().catch(failDelivery);
  const onOutputFailure = () => failDelivery(outputSignal.reason);
  const onAbort = () => input.destroy();
  const target = io.stderr as unknown as {
    on?(event: string, listener: () => void): unknown;
    off?(event: string, listener: () => void): unknown;
  };
  const onResize = () => {
    coordinator.invalidateLiveLayout(columns());
    dirty = true;
    backgroundFlush();
  };
  let original: { error: unknown } | undefined;
  try {
    io.signal?.addEventListener("abort", onAbort, { once: true });
    io.signal?.throwIfAborted();
    outputSignal.addEventListener("abort", onOutputFailure, { once: true });
    if (outputSignal.aborted) throw outputSignal.reason;
    if (live && target.on !== undefined && target.off !== undefined) target.on("resize", onResize);
    let count = 0;
    for await (const record of readViewEventRecords(input, maxLineBytes)) {
      io.signal?.throwIfAborted();
      state.applyRecord(record);
      dirty = true;
      if (++count % 32 === 0) await flush();
      else timer ??= setTimeout(backgroundFlush, 67);
    }
    io.signal?.throwIfAborted();
    if (deliveryFailure !== undefined) throw deliveryFailure.error;
    await flush();
  } catch (error) {
    original = { error };
  } finally {
    clearTimeout(timer);
    io.signal?.removeEventListener("abort", onAbort);
    outputSignal.removeEventListener("abort", onOutputFailure);
    if (live) target.off?.("resize", onResize);
    try {
      coordinator.finalize(state.snapshot());
      await coordinator.close();
    } catch (error) {
      original ??= { error };
    }
  }
  if (deliveryFailure !== undefined) throw deliveryFailure.error;
  if (original !== undefined) {
    const { error } = original;
    if ((maxLineBytes !== undefined || maxRetainedBytes !== undefined) && error instanceof Error) {
      const description = recordingErrorMessage(error, true);
      if (description !== error.message) throw new Error(description, { cause: error });
    }
    throw error;
  }
  if (requireSummary && !state.hasFinalSummary)
    throw new Error("recording is missing a final summary");
}
