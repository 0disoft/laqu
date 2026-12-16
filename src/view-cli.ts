import { isRecordingLimit, recordingLimit } from "./cli-options.js";
import type { Readable } from "node:stream";
import { baselineUsage, repeatedUsage, validateUsage } from "./baseline-cli.js";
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

const usage = `Usage: laqu view [file|-] [--plain] [--max-rows N] ${recordingLimitUsage} [--require-summary]\n       ${inspectUsage}\n       ${compareUsage}\n       ${policyUsage}\n       ${baselineUsage}\n       ${validateUsage}\n       ${repeatedUsage}\n       laqu --help\n\nlaqu index FILE [--interval N] [--max-index-bytes N]
       laqu view FILE [--from-sequence N --to-sequence N | --at 120s --until 135s] [--workflow KEY] [--step ID]
       laqu inspect FILE --coverage
       laqu analyze A B --critical-path-diff | laqu analyze FILE --parallelism
       laqu compare A B --top-regressions N
       laqu policy validate P --recording FILE [--baseline BASE --profile NAME]
       laqu baseline inspect FILE --quality | laqu baseline compare A B --policy P
       laqu export FILE --format otlp-json --output FILE [--include-logs] [--include-titles] [--include-messages] [--include-locations] [--include-environment]\nlaqu inspect FILE --integrity | laqu recover FILE --output PREFIX
       laqu migrate recording|policy OLD --output NEW [--to-v1] | laqu migrate check DIR
       laqu analyze FILE --critical-path | laqu merge FILE... --output FILE
       laqu policy validate FILE --v2 | laqu compare A B --policy FILE --incremental-decisions
       laqu baseline create --v2 --profile NAME FILE... [--output FILE]
       laqu baseline merge FILE... --output FILE
       laqu baseline update --baseline FILE --window N FILE... --output FILE
       laqu index inspect FILE | laqu index rebuild FILE
       laqu policy validate P --recording FILE --require-complete-coverage
       laqu merge - FILE --spool --max-spool-bytes N --output NEW [--copy-output]
       laqu baseline samples FILE | laqu baseline stability FILE
       laqu baseline trend FILE --workflow KEY --step ID --window N [--max-baseline-bytes N]
       laqu analyze FILE --simulate-concurrency 1,2,4 | laqu analyze FILE --retry-cost
       laqu report BEFORE AFTER [--policy POLICY] [--timing-baseline BASE --profile NAME] [--format json|markdown|text] [--output NEW]
Report exits 1 for regression and 2 for indeterminate policy or errors.

Read schema-v1 or v2 NDJSON from a file or stdin. View status stays on stderr.\nUse --require-summary with view or inspect to fail if the recording ends without a final summary.\nExit 0: valid input read (including recorded task failures). Exit 2: argument/input/output error.\n`;

export function runViewCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "viewer failed", async () => {
    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
      await message(io.stdout, usage.trimEnd());
      return;
    }
    if (args[0] !== "view") throw new Error("expected the view command; use laqu --help");
    let path: string | undefined;
    let target: import("./seek.js").Target | undefined;
    let end: import("./seek.js").Target | undefined;
    let workflow: string | undefined, step: string | undefined;
    let seekInfo = false;
    let plain = false;
    let requireSummary = false;
    let maxRows = 12;
    let limits = {
      maxTasks: defaultMaxRecordingTasks,
      maxLineBytes: undefined as number | undefined,
      maxRetainedBytes: defaultMaxRetainedBytes,
    };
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
      if (!literal && (arg === "--workflow" || arg === "--step")) {
        const value = args[++index];
        if (!value?.trim() || value.startsWith("--") || (arg === "--step" ? step : workflow))
          throw new Error("invalid filter");
        if (arg === "--workflow") workflow = value;
        else step = value;
        continue;
      }
      if (!literal && ["--from-sequence", "--to-sequence", "--at", "--until"].includes(arg)) {
        const upper = arg === "--until" || arg === "--to-sequence";
        const raw = args[++index] ?? "";
        const time = arg === "--at" || arg === "--until";
        const value = time ? Number(raw.slice(0, -1) + "e3") : Number(raw);
        if (
          (upper ? end : target) ||
          !(time
            ? /^\d+(?:\.\d+)?s$/u.test(raw) && Number.isFinite(value)
            : /^\d+$/u.test(raw) && Number.isSafeInteger(value) && value > 0)
        )
          throw new Error("invalid seek target");
        if (upper) end = { field: time ? "elapsedMs" : "sequence", value };
        else target = { field: time ? "elapsedMs" : "sequence", value };
        continue;
      }
      if (!literal && arg === "--seek-info") {
        seekInfo = true;
        continue;
      }
      if (!literal && arg === "--plain") {
        plain = true;
        continue;
      }
      if (!literal && arg === "--require-summary") {
        requireSummary = true;
        continue;
      }
      if (!literal && isRecordingLimit(arg)) {
        limits = { ...limits, ...recordingLimit(arg, args[++index]) };
        continue;
      }
      if (!literal && arg === "--max-rows") {
        maxRows = parseCliLimit(arg, args[++index]);
        continue;
      }
      if (!literal && arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      if (path !== undefined) throw new Error("view accepts one input file");
      path = arg;
    }
    if (end || workflow || step) {
      target ??= { field: end?.field ?? "sequence", value: 0 };
      if (requireSummary || (end && (end.field !== target.field || end.value < target.value)))
        throw new Error("incompatible range or summary");
      if (end) target.end = end.value;
      if (workflow) target.workflow = workflow;
      if (step) target.step = step;
    }
    const info: import("./seek.js").SeekInfo | undefined = seekInfo
      ? { format: "sequential", pages: 0, offset: 0, restored: 0, reason: "no-target" }
      : undefined;
    await withRecordingInput(path, io, async (input) =>
      view(
        target
          ? (await import("./seek.js")).seekInput(path, input, target, limits.maxLineBytes, info)
          : input,
        io,
        { plain, maxRows, ...limits, requireSummary, projected: target !== undefined },
      ),
    );
    if (info) await message(io.stderr, JSON.stringify(info));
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
    projected,
  }: {
    plain: boolean;
    maxRows: number;
    maxTasks: number;
    maxLineBytes: number | undefined;
    maxRetainedBytes: number | undefined;
    requireSummary: boolean;
    projected: boolean;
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
    // seekInput already checked the source lines. A snapshot can combine several deltas.
    const lineLimit = projected ? Number.MAX_SAFE_INTEGER : maxLineBytes;
    for await (const record of readViewEventRecords(input, lineLimit)) {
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
