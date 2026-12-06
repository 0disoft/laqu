import {
  message,
  parseCliLimit,
  recordingErrorMessage,
  runRecordingCommand,
  withRecordingInput,
  writeLines,
  type CliIO,
} from "./cli-io.js";
import { readRecordingState, type RecordingInspectionOptions } from "./recording-inspection.js";
import type { RecordingInspectionReport } from "./recording-state.js";
import { collectWorkflowSteps, compareWorkflowSteps } from "./workflow-comparison.js";

const reportFlags = "[--json] [--max-tasks N] [--max-line-bytes N] [--max-retained-bytes N]";
export const inspectUsage = `laqu inspect [file|-] ${reportFlags}`;
export const compareUsage = `laqu compare <baseline|-> <candidate|-> ${reportFlags} [--by-step]`;

export function runInspectCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runReportCommand("inspect", args, io);
}

export function runCompareCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runReportCommand("compare", args, io);
}

function runReportCommand(
  command: "inspect" | "compare",
  args: readonly string[],
  io: CliIO,
): Promise<number> {
  const compare = command === "compare";
  const compareInputs = "compare accepts exactly two input recordings";
  return runRecordingCommand(io, compare ? "comparison failed" : "inspection failed", async () => {
    const paths: string[] = [];
    let options: RecordingInspectionOptions = io.signal === undefined ? {} : { signal: io.signal };
    let byStep = false;
    let literal = false;
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]!;
      if (!literal) {
        switch (arg) {
          case "--":
            literal = true;
            continue;
          case "-h":
          case "--help":
            await message(
              io.stdout,
              compare
                ? `Usage: ${compareUsage}\n\nCompare two schema-v1 NDJSON recordings and write a JSON report to stdout.`
                : `Usage: ${inspectUsage}\n\nRead one schema-v1 NDJSON recording and write a JSON report to stdout.`,
            );
            return;
          case "--json":
            continue;
          case "--by-step":
            if (!compare) throw new Error(`unknown option ${arg}`);
            byStep = true;
            continue;
          case "--max-tasks":
            options = { ...options, maxTasks: parseCliLimit(arg, args[++index]) };
            continue;
          case "--max-line-bytes":
            options = {
              ...options,
              maxLineBytes: parseCliLimit(arg, args[++index], Number.MAX_SAFE_INTEGER),
            };
            continue;
          case "--max-retained-bytes":
            options = {
              ...options,
              maxRetainedBytes: parseCliLimit(arg, args[++index], Number.MAX_SAFE_INTEGER),
            };
            continue;
        }
        if (arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      }
      if (paths.length === (compare ? 2 : 1))
        throw new Error(compare ? compareInputs : "inspect accepts one input file");
      paths.push(arg);
    }

    if (compare && paths.length !== 2) throw new Error(compareInputs);
    const report = compare
      ? await compareRecordings(paths[0]!, paths[1]!, io, options, byStep)
      : (await inspectInput(paths[0], io, options)).report;
    io.signal?.throwIfAborted();
    // Keep terminal controls and CI command markers inert in the serialized report.
    const json = JSON.stringify(report)
      .replace(
        /[\u007f-\u009f\u2028\u2029]/gu,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
      )
      .replaceAll("::", "\\u003a\\u003a")
      .replaceAll("##", "\\u0023\\u0023");
    await writeLines(io.stdout, [json]);
  });
}

async function inspectInput(
  path: string | undefined,
  io: CliIO,
  options: RecordingInspectionOptions,
  side?: "baseline" | "candidate",
  byStep = false,
) {
  io.signal?.throwIfAborted();
  try {
    return await withRecordingInput(path, io, async (input) => {
      const onAbort = () => input.destroy();
      io.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const recording = await readRecordingState(input, options);
        return {
          report: recording.inspect(),
          steps: byStep ? collectWorkflowSteps(recording) : undefined,
        };
      } finally {
        io.signal?.removeEventListener("abort", onAbort);
      }
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const description = recordingErrorMessage(error, true);
    if (side === undefined && description === error.message) throw error;
    throw new Error(side === undefined ? description : `${side}: ${description}`, { cause: error });
  }
}

async function compareRecordings(
  baselinePath: string,
  candidatePath: string,
  io: CliIO,
  options: RecordingInspectionOptions,
  byStep: boolean,
) {
  if (baselinePath === "-" && candidatePath === "-")
    throw new Error("compare accepts stdin for only one input");
  // Reduce one stream at a time so only its retained task state is kept alongside the reports.
  const { report: baseline, steps: baselineSteps } = await inspectInput(
    baselinePath,
    io,
    options,
    "baseline",
    byStep,
  );
  const { report: candidate, steps: candidateSteps } = await inspectInput(
    candidatePath,
    io,
    options,
    "candidate",
    byStep,
  );
  return {
    schema: "laqu.compare",
    version: 1,
    baseline,
    candidate,
    delta:
      baseline.hasFinalSummary && candidate.hasFinalSummary
        ? compareCounts(baseline.tasks, candidate.tasks)
        : null,
    ...(baselineSteps === undefined || candidateSteps === undefined
      ? {}
      : { steps: compareWorkflowSteps(baselineSteps, candidateSteps) }),
  };
}

function compareCounts(
  baseline: RecordingInspectionReport["tasks"],
  candidate: RecordingInspectionReport["tasks"],
): RecordingInspectionReport["tasks"] {
  return {
    total: candidate.total - baseline.total,
    running: candidate.running - baseline.running,
    succeeded: candidate.succeeded - baseline.succeeded,
    failed: candidate.failed - baseline.failed,
    cancelled: candidate.cancelled - baseline.cancelled,
    skipped: candidate.skipped - baseline.skipped,
  };
}
