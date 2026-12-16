import { type recordingArgs, sectionList } from "./cli-options.js";
import type { CliIO } from "./cli-io.js";
import type { RecordingComparisonPolicy, RecordingComparisonOptions } from "./journal-report.js";
import type { TimingBaseline } from "./samples.js";
import type { Source } from "./verify.js";
import { canonical } from "./journal.js";
import { publish } from "./artifacts.js";
type Args = ReturnType<typeof recordingArgs>;
type Reader = { input: (name: string) => Source; report: (value: object) => Promise<void> };
function budgets(option: Args["option"]) {
  const value = (key: string) => {
    const raw = option(key);
    return raw === undefined ? undefined : Number(raw);
  };
  const plans = value("--max-plans"),
    steps = value("--max-declared-steps"),
    edges = value("--max-dependency-edges"),
    bytes = value("--max-analysis-bytes"),
    profiles = value("--max-profile-steps");
  return {
    ...(plans !== undefined && { maxPlans: plans }),
    ...(steps !== undefined && { maxDeclaredSteps: steps }),
    ...(edges !== undefined && { maxDependencyEdges: edges }),
    ...(bytes !== undefined && { maxAnalysisBytes: bytes }),
    ...(profiles !== undefined && { maxProfileSteps: profiles }),
  };
}
export async function runAnalysis(
  { files, flag, option }: Args,
  { input, report }: Reader,
  top?: string,
) {
  const { criticalPaths, workflowProfiles, compareCriticalPaths } =
    await import("./critical-path.js");
  if (top !== undefined || flag("--critical-path-diff")) {
    const [a, b] = files(2);
    if (a === "-" && b === "-") throw new Error("expected distinct inputs");
    await report(
      await compareCriticalPaths(input(a), input(b), top === undefined ? 5 : Number(top)),
    );
    return;
  }
  const levels = option("--simulate-concurrency");
  const stepId = option("--what-if-step");
  if (stepId) {
    if (levels) throw new Error("incompatible simulation options");
    const { simulateStepReduction } = await import("./optimization.js");
    const reducePercent = Number(option("--reduce-percent")),
      concurrency = Number(option("--concurrency"));
    await report(
      await simulateStepReduction(input(files(1)[0]), { stepId, reducePercent, concurrency }),
    );
    return;
  }
  if (flag("--recommend-concurrency")) {
    if (!levels) throw new Error("expected --simulate-concurrency");
    const { recommendConcurrency } = await import("./optimization.js");
    const threshold = Number(option("--min-gain-percent") ?? 5);
    await report(
      await recommendConcurrency(input(files(1)[0]), levels.split(",").map(Number), threshold),
    );
    return;
  }
  const include = option("--include");
  const resourceUsage = flag("--resource-usage");
  if (include || resourceUsage) {
    const limits = budgets(option);
    const { analyzeRecording, singleSections } = await import("./suite.js");
    await report(
      await analyzeRecording(input(files(1)[0]), {
        limits,
        resourceUsage,
        ...(include && { include: sectionList(include, singleSections) }),
        ...(levels && { concurrency: levels.split(",").map(Number) }),
      }),
    );
    return;
  }
  if (levels || flag("--retry-cost")) {
    const { simulateConcurrency, retryCost } = await import("./optimization.js");
    const file = input(files(1)[0]);
    await report(
      levels
        ? await simulateConcurrency(file, levels.split(",").map(Number))
        : await retryCost(file),
    );
    return;
  }
  const parallel = flag("--parallelism");
  if (!parallel && !flag("--critical-path"))
    throw new Error("expected --critical-path or --parallelism");
  const [path] = files(1);
  await report({ workflows: await (parallel ? workflowProfiles : criticalPaths)(input(path)) });
  return;
}
export async function runReport(
  { files, option, flag }: Args,
  io: CliIO,
  {
    input,
    report,
    rulesFile,
    timingFile,
  }: Reader & {
    rulesFile: (name: string) => Promise<RecordingComparisonPolicy>;
    timingFile: (name: string) => Promise<TimingBaseline>;
  },
  limits: RecordingComparisonOptions,
): Promise<void | 1> {
  const path = option("--output"),
    format = option("--format") ?? "json",
    policy = option("--policy"),
    timing = option("--timing-baseline"),
    profile = option("--profile");
  const resourceUsage = flag("--resource-usage"),
    extra = budgets(option);
  const selected = option("--include"),
    detail = option("--detail") ?? "summary";
  if (detail !== "summary" && detail !== "full") throw new Error("invalid report detail");
  const [a, b] = files(2);
  if ((a === "-" && b === "-") || (format !== "json" && format !== "text" && format !== "markdown"))
    throw new Error("invalid report inputs");
  const { analyzeRecordingSuite, formatRecordingSuite, sections } = await import("./suite.js");
  const result = await analyzeRecordingSuite({
    baseline: input(a),
    candidate: input(b),
    limits: { ...limits, ...extra },
    resourceUsage,
    ...(selected && { include: sectionList(selected, sections) }),
    ...(policy && { policy: await rulesFile(policy) }),
    ...(timing && { timingBaseline: await timingFile(timing) }),
    ...(profile && { profile }),
  });
  if (format === "json" && !path) await report(result);
  else {
    const body =
      format === "json" ? canonical(result) : formatRecordingSuite(result, format, detail);
    if (path) await publish(path, [body], true, io.signal);
    else {
      const { writeLines } = await import("./cli-io.js");
      await writeLines(io.stdout, body.trimEnd().split("\n"));
    }
  }
  if (result.explanation?.decision.status === "regression") return 1;
  if (result.explanation?.decision.status === "indeterminate")
    throw new Error("indeterminate comparison");
  return;
}
