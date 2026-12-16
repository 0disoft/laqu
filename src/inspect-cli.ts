import { save } from "./artifacts.js";
import { appendFile } from "node:fs/promises";
import { formatRecordingPolicyExplanation } from "./policy-format.js";
import { profileOption, fileOption, isRecordingLimit, recordingLimit } from "./cli-options.js";
import { readTimingBaseline } from "./baseline-cli.js";
import {
  message,
  parseCliLimit,
  recordingLimitUsage,
  runRecordingCommand,
  writeJsonReport,
  type CliIO,
} from "./cli-io.js";
import { readPolicyFile } from "./policy-cli.js";
import { inspectInput } from "./recording-input-cli.js";
import {
  compareRecordingInputs,
  evaluateRecordingComparison,
  type RecordingComparisonOptions,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";
import {
  evaluateCompiledRecordingPolicy,
  explainCompiledRecordingPolicy,
  policyIncludesStep,
} from "./recording-policy.js";
import {
  defaultStepIdentityLimits,
  type RecordingStepRetentionOptions,
  type WorkflowStepScope,
  type WorkflowSteps,
} from "./workflow-comparison.js";

const reportFlags = `[--json] ${recordingLimitUsage}`;
export const inspectUsage = `laqu inspect [file|-] ${reportFlags} [--require-summary]`;
export const compareUsage = `laqu compare <baseline|-> <candidate|-> ${reportFlags} [--by-step] [--step-metrics] [--fail-on-new-failure | --policy FILE [--decision-json | --explain-json | --diagnostics-json] [--timing-baseline FILE --profile NAME] [--summary-file FILE | --github-summary] [--summary-format text|markdown]] [--retain-steps] [--max-step-tasks N] [--max-step-bytes N] [--scoped-evidence [--max-step-identities N] [--max-step-identity-bytes N]]`;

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
    let policyOutput: "--decision-json" | "--explain-json" | undefined;
    let timingPath: string | undefined;
    let profile: string | undefined;
    let summaryPath: string | undefined;
    let github = false;
    let format: "text" | "markdown" | undefined;
    let diagnostics = false;
    let scopedEvidence = false;
    let maxIdentities: number | undefined;
    let maxIdentityBytes: number | undefined;
    let requireSummary = false;
    let literal = false;
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]!;
      if (!literal) {
        if (isRecordingLimit(arg)) {
          options = { ...options, ...recordingLimit(arg, args[++index]) };
          continue;
        }
        switch (arg) {
          case "--":
            literal = true;
            continue;
          case "-h":
          case "--help":
            await message(
              io.stdout,
              compare
                ? `Usage: ${compareUsage}\n\nCompare two schema-v1 NDJSON recordings and write a JSON report to stdout.\n--step-metrics includes metrics for matched steps and implies --by-step.\n--fail-on-new-failure implies --by-step. Exits 1 for a new step failure or 2 if the check is indeterminate.\n--retain-steps keeps step evidence independently of task rows. The step limits enable it and apply per input.\n--policy applies a JSON step policy and exits 0 on pass, 1 on regression, or 2 if indeterminate or invalid.\n--decision-json requires --policy and writes the structured policy decision to stdout.\n--explain-json requires --policy and includes check values, thresholds, and per-input evidence.\n--scoped-evidence retains only policy-selected step evidence and requires --policy with --decision-json or --explain-json. The identity limits independently bound all task IDs per input.\n--timing-baseline requires a timing policy and --profile. It uses repeated runs as the reference for execution-time checks.`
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
          case "--scoped-evidence":
            if (!compare) throw new Error(`unknown option ${arg}`);
            scopedEvidence = true;
            continue;
          case "--max-step-identities":
          case "--max-step-identity-bytes": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            const limit = parseCliLimit(arg, args[++index]);
            if (arg === "--max-step-identities") maxIdentities = limit;
            else maxIdentityBytes = limit;
            continue;
          }
          case "--fail-on-new-failure":
            if (!compare) throw new Error(`unknown option ${arg}`);
            failOnNewFailure = true;
            continue;
          case "--policy": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            policyPath = fileOption(arg, policyPath, args[++index]);
            continue;
          }
          case "--timing-baseline": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            timingPath = fileOption(arg, timingPath, args[++index]);
            continue;
          }
          case "--profile": {
            if (!compare) throw new Error(`unknown option ${arg}`);
            profile = profileOption(profile, args[++index]);
            continue;
          }
          case "--summary-file":
            if (!compare) throw new Error("unknown option " + arg);
            if (summaryPath !== undefined)
              throw new Error("--summary-file accepts one output path");
            summaryPath = args[++index];
            if (!summaryPath || summaryPath.startsWith("-"))
              throw new Error("--summary-file requires an output path");
            continue;
          case "--github-summary":
            if (!compare) throw new Error("unknown option " + arg);
            github = true;
            continue;
          case "--summary-format": {
            if (!compare) throw new Error("unknown option " + arg);
            const value = args[++index];
            if (value !== "text" && value !== "markdown")
              throw new Error("--summary-format requires text or markdown");
            format = value;
            continue;
          }
          case "--diagnostics-json":
            if (!compare) throw new Error("unknown option " + arg);
            diagnostics = true;
            continue;
          case "--decision-json":
          case "--explain-json":
            if (!compare) throw new Error(`unknown option ${arg}`);
            if (policyOutput !== undefined && policyOutput !== arg)
              throw new Error("choose either --decision-json or --explain-json");
            policyOutput = arg;
            continue;
        }
        if (arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      }
      if (paths.length === (compare ? 2 : 1))
        throw new Error(compare ? compareInputs : "inspect accepts one input file");
      paths.push(arg);
    }

    if (github) {
      if (summaryPath || format === "text")
        throw new Error("--github-summary requires a Markdown GitHub summary destination");
      summaryPath = io.env["GITHUB_STEP_SUMMARY"];
      if (!summaryPath) throw new Error("GITHUB_STEP_SUMMARY is not set");
    }
    if (format && !summaryPath) throw new Error("--summary-format requires a summary destination");
    if (summaryPath && !policyPath) throw new Error("comparison summaries require --policy");
    if (diagnostics && policyOutput) throw new Error("choose only one comparison output");
    const inputs: Partial<Record<"baseline" | "candidate", WorkflowSteps["diagnostics"]>> = {};
    if (compare && paths.length !== 2) throw new Error(compareInputs);
    if (policyOutput !== undefined && policyPath === undefined)
      throw new Error(`${policyOutput} requires --policy`);
    if (policyPath !== undefined && failOnNewFailure)
      throw new Error("--policy cannot be combined with --fail-on-new-failure");
    if (
      scopedEvidence &&
      (policyPath === undefined || (!diagnostics && policyOutput === undefined))
    )
      throw new Error("--scoped-evidence requires --policy with --decision-json or --explain-json");
    if (!scopedEvidence && (maxIdentities !== undefined || maxIdentityBytes !== undefined))
      throw new Error("step identity limits require --scoped-evidence");
    if (timingPath !== undefined && (policyPath === undefined || profile === undefined))
      throw new Error("--timing-baseline requires --policy and --profile");
    if (profile !== undefined && timingPath === undefined)
      throw new Error("--profile requires --timing-baseline");
    const policy =
      policyPath === undefined ? undefined : await readPolicyFile(policyPath, io.signal);
    if (timingPath !== undefined && !policy?.rules.some((rule) => rule.executionTime !== undefined))
      throw new Error("--timing-baseline requires at least one execution-time rule");
    const timing =
      timingPath === undefined || profile === undefined
        ? undefined
        : await readTimingBaseline(timingPath, profile, io.signal);
    const stepScope: WorkflowStepScope | undefined =
      scopedEvidence && policy !== undefined
        ? {
            includes: (identity) => policyIncludesStep(policy, identity),
            maxIdentities: maxIdentities ?? defaultStepIdentityLimits.maxIdentities,
            maxIdentityBytes: maxIdentityBytes ?? defaultStepIdentityLimits.maxIdentityBytes,
          }
        : undefined;
    const report = compare
      ? await comparePaths(
          paths[0]!,
          paths[1]!,
          io,
          {
            ...options,
            byStep: diagnostics || byStep || failOnNewFailure || policy !== undefined,
            stepMetrics: stepMetrics || policy?.requiresMetrics === true,
            retainSteps: stepRetention ?? scopedEvidence,
          },
          stepScope,
          diagnostics ? inputs : undefined,
        )
      : (await inspectInput(paths[0], io, options)).report;
    io.signal?.throwIfAborted();
    if (requireSummary && report.schema === "laqu.inspect" && !report.hasFinalSummary)
      throw new Error("recording is missing a final summary");
    const explanation =
      (summaryPath !== undefined || policyOutput === "--explain-json") &&
      policy !== undefined &&
      report.schema === "laqu.compare"
        ? explainCompiledRecordingPolicy(report, policy, timing)
        : undefined;
    const policyDecision =
      explanation?.decision ??
      (policy !== undefined && report.schema === "laqu.compare"
        ? evaluateCompiledRecordingPolicy(report, policy, timing)
        : undefined);
    const output =
      (policyOutput === "--explain-json" ? explanation : undefined) ??
      (policyOutput === "--decision-json" && policyDecision !== undefined
        ? policyDecision
        : report);
    if (summaryPath && explanation) {
      const body = formatRecordingPolicyExplanation(explanation, format ?? "markdown");
      if (github) await appendFile(summaryPath, "\n" + body + "\n", "utf8");
      else await save(summaryPath, [body], io.signal);
    }
    await writeJsonReport(
      io.stdout,
      diagnostics
        ? {
            schema: "laqu.compare-diagnostics",
            version: 1,
            inputs,
            report,
            ...(policyDecision ? { decision: policyDecision } : {}),
          }
        : output,
    );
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

async function comparePaths(
  baselinePath: string,
  candidatePath: string,
  io: CliIO,
  options: RecordingComparisonOptions,
  stepScope?: WorkflowStepScope,
  inputs?: Partial<Record<"baseline" | "candidate", WorkflowSteps["diagnostics"]>>,
) {
  if (baselinePath === "-" && candidatePath === "-")
    throw new Error("compare accepts stdin for only one input");
  return compareRecordingInputs(async (side, byStep, stepRetention) => {
    const result = await inspectInput(
      side === "baseline" ? baselinePath : candidatePath,
      io,
      options,
      { byStep, stepRetention, stepScope },
      side,
    );
    if (inputs && result.steps) inputs[side] = result.steps.diagnostics;
    return result;
  }, options);
}
