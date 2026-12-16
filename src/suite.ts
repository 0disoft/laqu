import { budget, budgetLimits, type AnalysisLimits } from "./analysis-budget.js";
import { createHash } from "node:crypto";
import { packageVersion } from "./package-info.js";
import { canonical } from "./journal.js";
import {
  analyze,
  comparisonSettings,
  comparison,
  explainRecordingPolicy,
  type RecordingComparisonPolicy,
  type RecordingComparisonOptions,
} from "./journal-report.js";
import { profileCollector, compareProfiles } from "./critical-path.js";
import { diagnoseChanges } from "./diagnosis.js";
import { retrySummary, simulateEvidence, recommendations } from "./optimization.js";
import { formatRecordingPolicyExplanation } from "./native-format.js";
import { defaultMaxEventLineBytes } from "./event-decoder.js";
import { defaultStepRetention } from "./workflow-comparison.js";
import { defaultMaxRecordingTasks, defaultMaxRetainedBytes } from "./recording-state.js";
import { safeLog, markdown } from "./report-text.js";
import type { Source } from "./verify.js";
import type { TimingBaseline } from "./samples.js";
export const sections = [
  "integrity",
  "coverage",
  "comparison",
  "criticalPath",
  "retryCost",
  "timing",
] as const;
export interface SuiteOptions {
  diagnose?: boolean;
  top?: number;
  concurrency?: readonly number[];
  baseline: Source;
  candidate: Source;
  policy?: RecordingComparisonPolicy;
  timingBaseline?: TimingBaseline;
  profile?: string;
  include?: readonly (typeof sections)[number][];
  resourceUsage?: boolean;
  limits?: Omit<RecordingComparisonOptions, "coverage" | "includeStep"> & AnalysisLimits;
}
const digest = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
export const singleSections = ["coverage", "criticalPath", "parallelism", "retryCost"] as const;
export interface AnalysisOptions {
  include?: readonly (typeof singleSections)[number][];
  resourceUsage?: boolean;
  limits?: SuiteOptions["limits"];
  concurrency?: readonly number[];
}
async function collect(
  input: Source,
  include: readonly string[],
  settings: RecordingComparisonOptions & AnalysisLimits,
  diagnostics = false,
) {
  const limits = budgetLimits(settings);
  const meter = diagnostics || Object.keys(limits).length ? budget(limits) : undefined;
  let profileLoss = false;
  let collector =
    include.includes("criticalPath") || include.includes("parallelism")
      ? profileCollector()
      : undefined;
  const data = await analyze(
    input,
    { ...comparisonSettings(settings), coverage: include.includes("coverage") },
    undefined,
    (event) => {
      meter?.observe(event);
      if (
        collector &&
        limits.maxProfileSteps !== undefined &&
        meter &&
        meter.usage.declaredSteps > limits.maxProfileSteps
      ) {
        collector = undefined;
        profileLoss = true;
      }
      collector?.observe(event);
    },
  );
  const profiles = data.report.integrity === "verified" ? collector?.finish(data.plans) : undefined;
  const status = Object.fromEntries(
    include.map((name) => {
      const profile = name === "criticalPath" || name === "parallelism";
      const reason = !data.steps.final
        ? "unverified"
        : name === "integrity"
          ? null
          : profile
            ? profileLoss
              ? "profile-step-limit"
              : name === "criticalPath" && profiles?.some((p) => !p.complete)
                ? "incomplete-path"
                : null
            : (data.steps.diagnostics.reason ??
              (name === "coverage" && data.report.analysis?.workflow !== "complete"
                ? "incomplete-workflow"
                : null));
      return [name, { status: reason ? "partial" : "complete", reason }];
    }),
  );
  return {
    data,
    profiles,
    usage: meter
      ? { ...meter.usage, evidence: data.steps.diagnostics, analysisStatus: status }
      : undefined,
  };
}
export async function analyzeRecording(input: Source, options: AnalysisOptions = {}) {
  const include = [...(options.include ?? singleSections)];
  if (include.some((k) => !singleSections.includes(k)))
    throw new Error("invalid analysis sections");
  const concurrency = options.concurrency;
  const levels = concurrency && [...new Set(concurrency)];
  if (levels && (!levels.length || levels.some((n) => !Number.isSafeInteger(n) || n < 1)))
    throw new Error("positive concurrency levels required");
  const { data, profiles, usage } = await collect(
    input,
    include,
    options.limits ?? {},
    options.resourceUsage,
  );
  return {
    schema: "laqu.analysis" as const,
    version: 1 as const,
    integrity: data.report.integrity,
    ...(usage && { resourceUsage: usage }),
    digest: data.report.digest,
    ...(include.includes("coverage") && { coverage: data.report.analysis }),
    ...(include.includes("criticalPath") && {
      criticalPath:
        profiles?.map(({ steps: _steps, parallelism: _parallelism, ...path }) => path) ?? null,
    }),
    ...(include.includes("parallelism") && {
      parallelism:
        profiles?.map(({ workflowKey, workflowPath, invocationKey, parallelism }) => ({
          workflowKey,
          workflowPath,
          invocationKey,
          ...parallelism,
        })) ?? null,
    }),
    ...(include.includes("retryCost") && { retryCost: retrySummary(data.steps) }),
    ...(levels && { simulation: simulateEvidence(data, levels) }),
  };
}
export async function analyzeRecordingSuite(options: SuiteOptions) {
  const { baseline, candidate, limits = {}, include: requested = sections } = options;
  if (!Array.isArray(requested)) throw new Error("invalid report sections");
  const include = [...requested];
  if (include.some((k) => !sections.includes(k))) throw new Error("invalid report sections");
  const policy = options.policy && structuredClone(options.policy),
    timingBaseline = options.timingBaseline && structuredClone(options.timingBaseline);
  const profile = options.profile ?? timingBaseline?.profile;
  if ((profile || timingBaseline) && !(policy && timingBaseline && profile))
    throw new Error("timing requires policy and baseline");
  const effective = {
    ...budgetLimits(limits),
    maxLineBytes: limits.maxLineBytes ?? defaultMaxEventLineBytes,
    maxTasks: limits.maxTasks ?? defaultMaxRecordingTasks,
    maxRetainedBytes: limits.maxRetainedBytes ?? defaultMaxRetainedBytes,
    maxStepTasks: limits.maxStepTasks ?? defaultStepRetention.maxTasks,
    maxStepBytes: limits.maxStepBytes ?? defaultStepRetention.maxBytes,
  };
  const settings = { ...effective, ...(limits.signal && { signal: limits.signal }) };
  const diagnose = options.diagnose === true,
    top = options.top ?? 5;
  if (
    !Number.isSafeInteger(top) ||
    top < 1 ||
    (!diagnose && (options.top !== undefined || options.concurrency !== undefined))
  )
    throw new Error("expected --diagnose and positive top");
  const levels = diagnose ? [...new Set(options.concurrency ?? [1, 2, 4, 8])] : [];
  if (diagnose && (!levels.length || levels.some((n) => !Number.isSafeInteger(n) || n < 1)))
    throw new Error("positive concurrency levels required");
  const needed = diagnose
    ? [...new Set([...include, "criticalPath", "comparison", "coverage"])]
    : include;
  const diagnostics = options.resourceUsage === true;
  const a = await collect(baseline, needed, settings, diagnostics),
    b = await collect(candidate, needed, settings, diagnostics);
  const report =
    diagnose || policy || include.includes("comparison") || include.includes("timing")
      ? comparison(a.data, b.data)
      : undefined;
  const explanation =
    policy && report
      ? explainRecordingPolicy(
          report,
          policy,
          timingBaseline && profile ? { timingBaseline, profile } : undefined,
        )
      : undefined;
  const paths = a.profiles && b.profiles ? compareProfiles(a.profiles, b.profiles) : null;
  const diagnosis =
    diagnose && report
      ? {
          ...diagnoseChanges(report, paths, explanation, timingBaseline, top),
          simulations:
            b.data.steps.final && !b.data.steps.truncated
              ? recommendations(simulateEvidence(b.data, levels))
              : null,
        }
      : undefined;
  const provenance = {
    version: packageVersion,
    baselineDigest: a.data.report.digest,
    candidateDigest: b.data.report.digest,
    policyDigest: policy ? digest(policy) : null,
    timingDigest: timingBaseline ? digest(timingBaseline) : null,
    profile,
    sampleCount: timingBaseline?.recordingCount ?? 0,
    limits: effective,
  };
  return {
    schema: "laqu.report" as const,
    version: 1 as const,
    ...(a.usage && b.usage && { resourceUsage: { baseline: a.usage, candidate: b.usage } }),
    provenance,
    integrity: { baseline: a.data.report.integrity, candidate: b.data.report.integrity },
    ...(include.includes("coverage") && {
      coverage: { baseline: a.data.report.analysis, candidate: b.data.report.analysis },
    }),
    ...(report && include.includes("comparison") && { comparison: report }),
    ...(include.includes("criticalPath") && {
      criticalPath: paths,
    }),
    ...(include.includes("retryCost") && {
      retryCost: { baseline: retrySummary(a.data.steps), candidate: retrySummary(b.data.steps) },
    }),
    ...(report &&
      include.includes("timing") && {
        timing: report.steps.matched.map(
          ({ workflowKey, workflowPath, invocationKey, stepId, metrics }) => ({
            workflowKey,
            workflowPath,
            invocationKey,
            stepId,
            metrics,
          }),
        ),
      }),
    ...(diagnosis && { diagnosis }),
    ...(explanation && { explanation }),
  };
}
export type RecordingSuite = Awaited<ReturnType<typeof analyzeRecordingSuite>>;
export function formatRecordingSuite(
  r: RecordingSuite,
  format: "markdown" | "text" = "markdown",
  detail: "summary" | "full" = "summary",
) {
  if (format !== "markdown" && format !== "text") throw new Error("invalid report format");
  const md = format === "markdown";
  const text = (v: string) => (md ? markdown(safeLog(v)) : safeLog(v));
  const lines = [
    (md ? "## " : "") + "Laqu CI report · " + r.provenance.version,
    "",
    "- Integrity " + r.integrity.baseline + " → " + r.integrity.candidate,
  ];
  const label = (step: {
    workflowKey: string;
    workflowPath?: readonly string[];
    invocationKey?: string;
    stepId: string;
  }) =>
    text(
      [
        step.workflowKey,
        ...(step.workflowPath ?? []),
        step.invocationKey ?? "default",
        step.stepId,
      ].join(" / "),
    );
  if (r.diagnosis) {
    const d = r.diagnosis;
    lines.push(
      "",
      (md ? "### " : "") +
        "Measured changes · " +
        (d.evidenceComplete ? "complete" : "partial") +
        " evidence",
      "- " +
        d.changes.length +
        " of " +
        d.total +
        " changes · " +
        d.unresolvedSteps +
        " unresolved steps",
    );
    if (d.environmentDifferences.length)
      lines.push("- Environment changes " + text(d.environmentDifferences.join(", ")));
    if (d.baselineEnvironmentDifferences.length)
      lines.push(
        "- Historical environment mismatch " + text(d.baselineEnvironmentDifferences.join(", ")),
      );
    const ms = (n: number | null) => (n === null ? "unknown" : (n > 0 ? "+" : "") + n + " ms");
    for (const row of d.changes) {
      lines.push(
        "- " +
          label(row) +
          " · " +
          row.baselineStatus +
          " → " +
          row.candidateStatus +
          " · critical " +
          (row.wasCritical ?? "unknown") +
          " → " +
          (row.critical ?? "unknown"),
        "  - Execution " +
          ms(row.executionMs) +
          " · queue " +
          ms(row.queueWaitMs) +
          " · retry wait " +
          ms(row.retryWaitMs),
        "  - Failed attempts within execution " + ms(row.failedAttemptTimeMs),
      );
      if (row.statistics)
        lines.push(
          "  - Historical samples " +
            row.statistics.sampleCount +
            " · median " +
            row.statistics.medianExecutionMs +
            " ms · MAD " +
            row.statistics.madExecutionMs +
            " ms",
        );
      for (const c of row.checks)
        lines.push(
          "  - " + (c.rule ? "Rule " + c.rule + " · " : "") + text(c.check) + " " + text(c.status),
        );
    }
    lines.push(
      "",
      (md ? "### " : "") + "Concurrency estimates · fixed durations without contention",
    );
    if (!d.simulations) lines.push("- Unavailable");
    for (const w of d.simulations ?? [])
      lines.push(
        "- " +
          text([w.workflowKey, ...w.workflowPath, w.invocationKey].join(" / ")) +
          " · " +
          (w.available
            ? "suggested " +
              w.recommended +
              " · " +
              w.estimates.map((e) => e.concurrency + " slots " + e.elapsedMs + " ms").join(", ")
            : "unavailable"),
      );
  }
  if (detail === "full" && r.comparison) {
    const { matched, unresolved } = r.comparison.steps;
    lines.push(
      "- Comparison " + matched.length + " matched · " + unresolved.length + " unresolved",
    );
    for (const step of matched)
      lines.push("- " + label(step) + " " + step.baselineStatus + " → " + step.candidateStatus);
    for (const step of unresolved)
      lines.push("- " + label(step) + " " + step.baseline.state + " → " + step.candidate.state);
  }
  if (r.resourceUsage) lines.push("- Analysis usage " + text(JSON.stringify(r.resourceUsage)));
  const c = r.coverage?.candidate;
  if (c) {
    lines.push("- Workflow " + c.workflow + " · " + c.observed + "/" + c.declared + " observed");
    for (const s of c.steps)
      if (s.status !== "completed")
        lines.push(
          "- " +
            text([s.workflowKey, ...s.workflowPath, s.invocationKey, s.stepId].join("/")) +
            " · " +
            s.status +
            (s.rootFailure ? " (dependency " + text(s.rootFailure) + ")" : ""),
        );
  }
  if (r.retryCost)
    lines.push(
      "- Failed attempts " +
        r.retryCost.candidate.failedAttemptTimeMs +
        " ms · retry wait " +
        r.retryCost.candidate.retryWaitMs +
        " ms",
    );
  if (r.criticalPath === null) lines.push("- Critical path unavailable");
  if (r.criticalPath) {
    for (const w of r.criticalPath.workflows)
      lines.push(
        "- Critical path " +
          text([w.workflowKey, ...w.workflowPath, w.invocationKey].join("/")) +
          " · " +
          (w.complete ? w.durationMs + " ms change" : w.reason),
      );
    for (const s of r.criticalPath.regressions)
      lines.push(
        "- " + (detail === "full" ? label(s) : text(s.stepId)) + " +" + s.increaseMs + " ms",
      );
  }
  if (r.timing) lines.push("- Matched step timings " + r.timing.length);
  if (r.explanation) {
    const { confirmedViolations, unresolved } = r.explanation.decision.summary;
    lines.push(
      "- Confirmed violations " + confirmedViolations + " · unresolved " + unresolved,
      "",
      formatRecordingPolicyExplanation(r.explanation, format),
    );
  }
  lines.push("", "Inputs and settings");
  for (const [key, value] of Object.entries(r.provenance))
    if (value != null)
      lines.push(
        "- " + key + " " + text(typeof value === "object" ? JSON.stringify(value) : String(value)),
      );
  return lines.join("\n") + "\n";
}
