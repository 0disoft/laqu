import type { CliIO } from "./cli-io.js";
import type { recordingArgs } from "./cli-options.js";
import {
  compareRecordings,
  explainRecordingPolicy,
  evaluateRecordingComparison,
  type RecordingComparisonOptions,
} from "./journal-report.js";
import { save } from "./artifacts.js";
import type { ReportIO } from "./analysis-cli.js";
export async function runNativeCompare(
  { files, flag, option }: ReturnType<typeof recordingArgs>,
  io: CliIO,
  { input, report, rulesFile, timingFile }: ReportIO,
  limits: RecordingComparisonOptions,
): Promise<void | 1> {
  const explain = flag("--explain-json"),
    summary = option("--summary-file"),
    github = flag("--github-summary"),
    format = option("--summary-format");
  const incremental = flag("--incremental-decisions");
  const timing = option("--timing-baseline"),
    profile = option("--profile");
  const policy = option("--policy"),
    gate = flag("--fail-on-new-failure"),
    decision = flag("--decision-json");
  flag("--step-metrics");
  flag("--by-step");
  const [a, b] = files(2);
  if (
    ((explain || summary || github || format) && (!policy || incremental)) ||
    (explain && decision) ||
    (github && summary) ||
    (format && ((!summary && !github) || !["text", "markdown"].includes(format)))
  )
    throw new Error("incompatible report arguments");
  if ((a === "-" && b === "-") || (gate && policy) || (decision && !policy))
    throw new Error("incompatible comparison arguments");
  if ((timing || profile) && !(timing && profile && policy))
    throw new Error("timing requires policy and profile");
  if (incremental) {
    if (!policy || decision)
      throw new Error("incremental decisions require --policy without --decision-json");
    const { incrementalDecisions } = await import("./journal-report.js");
    const rules = await rulesFile(policy);
    const stats =
      timing && profile ? { timingBaseline: await timingFile(timing), profile } : undefined;
    const d = await incrementalDecisions(input(a), input(b), rules, report, limits, stats);
    if (d.status === "indeterminate") throw new Error("indeterminate comparison");
    if (d.status === "regression") return 1;
    return;
  }
  const r = await compareRecordings(input(a), input(b), {
    ...limits,
    coverage: limits.coverage || explain || !!summary || github,
  });
  const explanation = policy
    ? explainRecordingPolicy(
        r,
        await rulesFile(policy),
        timing && profile ? { timingBaseline: await timingFile(timing), profile } : undefined,
      )
    : undefined;
  const result = explanation?.decision ?? (gate ? evaluateRecordingComparison(r) : undefined);
  if (explanation && (summary || github)) {
    const { formatRecordingPolicyExplanation } = await import("./native-format.js");
    const body = formatRecordingPolicyExplanation(
      explanation,
      format === "text" ? "text" : format === "markdown" || github ? "markdown" : "text",
    );
    if (github) {
      const path = io.env["GITHUB_STEP_SUMMARY"];
      if (!path) throw new Error("GITHUB_STEP_SUMMARY required");
      await import("node:fs/promises").then((fs) => fs.appendFile(path, "\n" + body + "\n"));
    } else await save(summary!, [body], io.signal);
  }
  await report(explain && explanation ? explanation : decision && result ? result : r);
  if (result?.status === "indeterminate") throw new Error("indeterminate comparison");
  if (result?.status === "regression") return 1;
  return;
}
