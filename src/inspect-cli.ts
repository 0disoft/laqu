import { createReadStream } from "node:fs";
import { escapeJsonDisplayControls } from "./width.js";
import {
  message,
  parseCliLimit,
  recordingErrorMessage,
  recordingLimitUsage,
  runRecordingCommand,
  withRecordingInput,
  writeLines,
  type CliIO,
} from "./cli-io.js";
import {
  analyzeRecording,
  compareRecordingInputs,
  evaluateRecordingComparison,
  type RecordingComparisonOptions,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
import { compileRecordingPolicy, evaluateCompiledRecordingPolicy } from "./recording-policy.js";
import type { RecordingStepRetentionOptions } from "./workflow-comparison.js";

const reportFlags = `[--json] ${recordingLimitUsage}`;
export const inspectUsage = `laqu inspect [file|-] ${reportFlags} [--require-summary]`;
export const compareUsage = `laqu compare <baseline|-> <candidate|-> ${reportFlags} [--by-step] [--step-metrics] [--fail-on-new-failure | --policy FILE [--decision-json]] [--retain-steps] [--max-step-tasks N] [--max-step-bytes N]`;
const maxPolicyBytes = 1_048_576;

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
    let stepRetention: RecordingStepRetentionOptions | undefined;
    let failOnNewFailure = false;
    let policyPath: string | undefined;
    let decisionJson = false;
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
                ? `Usage: ${compareUsage}\n\nCompare two schema-v1 NDJSON recordings and write a JSON report to stdout.\n--step-metrics includes metrics for matched steps and implies --by-step.\n--fail-on-new-failure implies --by-step. Exits 1 for a new step failure or 2 if the check is indeterminate.\n--retain-steps keeps step evidence independently of task rows. The step limits enable it and apply per input.\n--policy applies a JSON step policy and exits 0 on pass, 1 on regression, or 2 if indeterminate or invalid.\n--decision-json requires --policy and writes the structured policy decision to stdout.`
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
          case "--retain-steps":
            if (!compare) throw new Error(`unknown option ${arg}`);
            stepRetention ??= {};
            continue;
          case "--max-step-tasks":
          case "--max-step-bytes": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            const limit = parseCliLimit(arg, args[++index]);
            stepRetention = {
              ...stepRetention,
              ...(arg === "--max-step-tasks" ? { maxTasks: limit } : { maxBytes: limit }),
            };
            continue;
          }
          case "--fail-on-new-failure":
            if (!compare) throw new Error(`unknown option ${arg}`);
            failOnNewFailure = true;
            continue;
          case "--policy": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            if (policyPath !== undefined) throw new Error("--policy accepts one policy file");
            const value = args[++index];
            if (value === undefined || value === "" || value.startsWith("-"))
              throw new Error("--policy requires a local JSON file path");
            policyPath = value;
            continue;
          }
          case "--decision-json":
            if (!compare) throw new Error(`unknown option ${arg}`);
            decisionJson = true;
            continue;
          case "--max-tasks":
            options = { ...options, maxTasks: parseCliLimit(arg, args[++index]) };
            continue;
          case "--max-line-bytes":
            options = {
              ...options,
              maxLineBytes: parseCliLimit(arg, args[++index]),
            };
            continue;
          case "--max-retained-bytes":
            options = {
              ...options,
              maxRetainedBytes: parseCliLimit(arg, args[++index]),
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
    if (decisionJson && policyPath === undefined)
      throw new Error("--decision-json requires --policy");
    if (policyPath !== undefined && failOnNewFailure)
      throw new Error("--policy cannot be combined with --fail-on-new-failure");
    const policy =
      policyPath === undefined ? undefined : await readPolicyFile(policyPath, io.signal);
    const report = compare
      ? await comparePaths(paths[0]!, paths[1]!, io, {
          ...options,
          byStep: byStep || failOnNewFailure || policy !== undefined,
          stepMetrics: stepMetrics || policy?.requiresMetrics === true,
          retainSteps: stepRetention ?? false,
        })
      : (await inspectInput(paths[0], io, options)).report;
    io.signal?.throwIfAborted();
    if (requireSummary && report.schema === "laqu.inspect" && !report.hasFinalSummary)
      throw new Error("recording is missing a final summary");
    const policyDecision =
      policy !== undefined && report.schema === "laqu.compare"
        ? evaluateCompiledRecordingPolicy(report, policy)
        : undefined;
    // Keep terminal controls and CI command markers inert in the serialized report.
    const output = decisionJson && policyDecision !== undefined ? policyDecision : report;
    const json = escapeJsonDisplayControls(JSON.stringify(output))
      .replaceAll("::", "\\u003a\\u003a")
      .replaceAll("##", "\\u0023\\u0023");
    await writeLines(io.stdout, [json]);
    if (policyDecision !== undefined) {
      io.signal?.throwIfAborted();
      if (policyDecision.status === "regression") return 1;
      const firstIssue = policyDecision.issues[0];
      if (firstIssue !== undefined) {
        const rule = "rule" in firstIssue ? ` (rule ${firstIssue.rule})` : "";
        throw new Error(`cannot evaluate comparison policy: ${firstIssue.reason}${rule}`);
      }
    }
    if (failOnNewFailure && report.schema === "laqu.compare") {
      io.signal?.throwIfAborted();
      const decision = evaluateRecordingComparison(report);
      if (decision.status === "regression") return 1;
      if (decision.status === "indeterminate")
        throw new Error(
          decision.reason === "missing-final-summary"
            ? "cannot check for new failures without both final summaries"
            : "cannot check for new failures without complete, unambiguous workflow step matches",
        );
    }
    return undefined;
  });
}

async function readPolicyFile(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) {
      size += chunk.length;
      if (size > maxPolicyBytes) throw new Error(`policy file exceeds ${maxPolicyBytes} bytes`);
      chunks.push(chunk);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read failed";
    throw new Error(`cannot read comparison policy: ${detail}`, { cause: error });
  }
  signal?.throwIfAborted();
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
  } catch (error) {
    throw new Error("comparison policy must contain valid UTF-8 JSON", { cause: error });
  }
  return compileRecordingPolicy(value);
}

async function inspectInput(
  path: string | undefined,
  io: CliIO,
  options: RecordingInspectionOptions,
  side?: "baseline" | "candidate",
  byStep = false,
  stepRetention?: Required<RecordingStepRetentionOptions>,
) {
  io.signal?.throwIfAborted();
  try {
    return await withRecordingInput(path, io, async (input) => {
      const onAbort = () => input.destroy();
      io.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await analyzeRecording(input, options, byStep, stepRetention);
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
    (side, byStep, stepRetention) =>
      inspectInput(
        side === "baseline" ? baselinePath : candidatePath,
        io,
        options,
        side,
        byStep,
        stepRetention,
      ),
    options,
  );
}
