import { escapeJsonDisplayControls } from "./width.js";
import {
  message,
  parseCliLimit,
  recordingErrorMessage,
  runRecordingCommand,
  withRecordingInput,
  writeLines,
  type CliIO,
} from "./cli-io.js";
import {
  analyzeRecording,
  compareRecordingInputs,
  type RecordingComparisonOptions,
  type RecordingComparisonReport,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";

const reportFlags = "[--json] [--max-tasks N] [--max-line-bytes N] [--max-retained-bytes N]";
export const inspectUsage = `laqu inspect [file|-] ${reportFlags} [--require-summary]`;
export const compareUsage = `laqu compare <baseline|-> <candidate|-> ${reportFlags} [--by-step] [--step-metrics] [--fail-on-new-failure]`;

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
    let stepMetrics = false;
    let failOnNewFailure = false;
    let requireSummary = false;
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
                ? `Usage: ${compareUsage}\n\nCompare two schema-v1 NDJSON recordings and write a JSON report to stdout.\n--step-metrics includes metrics for matched steps and implies --by-step.\n--fail-on-new-failure implies --by-step. Exits 1 for a new step failure or 2 if the check is indeterminate.`
                : `Usage: ${inspectUsage}\n\nRead one schema-v1 NDJSON recording and write a JSON report to stdout.`,
            );
            return;
          case "--json":
            continue;
          case "--require-summary":
            if (compare) throw new Error(`unknown option ${arg}`);
            requireSummary = true;
            continue;
          case "--by-step":
            if (!compare) throw new Error(`unknown option ${arg}`);
            byStep = true;
            continue;
          case "--step-metrics":
            if (!compare) throw new Error(`unknown option ${arg}`);
            stepMetrics = true;
            continue;
          case "--fail-on-new-failure":
            if (!compare) throw new Error(`unknown option ${arg}`);
            failOnNewFailure = true;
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
      ? await comparePaths(paths[0]!, paths[1]!, io, {
          ...options,
          byStep: byStep || failOnNewFailure,
          stepMetrics,
        })
      : (await inspectInput(paths[0], io, options)).report;
    io.signal?.throwIfAborted();
    if (requireSummary && report.schema === "laqu.inspect" && !report.hasFinalSummary)
      throw new Error("recording is missing a final summary");
    // Keep terminal controls and CI command markers inert in the serialized report.
    const json = escapeJsonDisplayControls(JSON.stringify(report))
      .replaceAll("::", "\\u003a\\u003a")
      .replaceAll("##", "\\u0023\\u0023");
    await writeLines(io.stdout, [json]);
    if (failOnNewFailure && report.schema === "laqu.compare") {
      io.signal?.throwIfAborted();
      return checkForNewFailures(report);
    }
    return undefined;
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
        return await analyzeRecording(input, options, byStep);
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

async function comparePaths(
  baselinePath: string,
  candidatePath: string,
  io: CliIO,
  options: RecordingComparisonOptions,
) {
  if (baselinePath === "-" && candidatePath === "-")
    throw new Error("compare accepts stdin for only one input");
  return compareRecordingInputs(
    (side, byStep) =>
      inspectInput(side === "baseline" ? baselinePath : candidatePath, io, options, side, byStep),
    options,
  );
}

function checkForNewFailures({
  baseline,
  candidate,
  steps,
}: RecordingComparisonReport): 1 | undefined {
  if (!baseline.hasFinalSummary || !candidate.hasFinalSummary)
    throw new Error("cannot check for new failures without both final summaries");
  if (
    steps === undefined ||
    steps.baselineTruncated ||
    steps.candidateTruncated ||
    steps.unresolved.length > 0 ||
    steps.matched.length === 0
  )
    throw new Error(
      "cannot check for new failures without complete, unambiguous workflow step matches",
    );
  if (
    steps.matched.some(
      (step) => step.baselineStatus !== "failed" && step.candidateStatus === "failed",
    )
  )
    return 1;
  return undefined;
}
