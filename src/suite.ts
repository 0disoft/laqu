import { createHash } from "node:crypto";
import { packageVersion } from "./package-info.js";
import { canonical } from "./journal.js";
import {
  analyze,
  comparison,
  explainRecordingPolicy,
  type RecordingComparisonPolicy,
  type RecordingComparisonOptions,
} from "./journal-report.js";
import { profileCollector, compareProfiles } from "./critical-path.js";
import { retrySummary } from "./optimization.js";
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
  baseline: Source;
  candidate: Source;
  policy?: RecordingComparisonPolicy;
  timingBaseline?: TimingBaseline;
  profile?: string;
  include?: readonly (typeof sections)[number][];
  limits?: Omit<RecordingComparisonOptions, "coverage" | "includeStep">;
}
const digest = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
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
    maxLineBytes: limits.maxLineBytes ?? defaultMaxEventLineBytes,
    maxTasks: limits.maxTasks ?? defaultMaxRecordingTasks,
    maxRetainedBytes: limits.maxRetainedBytes ?? defaultMaxRetainedBytes,
    maxStepTasks: limits.maxStepTasks ?? defaultStepRetention.maxTasks,
    maxStepBytes: limits.maxStepBytes ?? defaultStepRetention.maxBytes,
  };
  async function read(input: Source) {
    const profiles = include.includes("criticalPath") ? profileCollector() : undefined;
    const data = await analyze(
      input,
      {
        ...effective,
        ...(limits.signal && { signal: limits.signal }),
        coverage: include.includes("coverage"),
      },
      undefined,
      profiles?.observe,
    );
    return {
      data,
      profiles: data.report.integrity === "verified" ? profiles?.finish(data.plans) : undefined,
    };
  }
  const a = await read(baseline),
    b = await read(candidate);
  const report = comparison(a.data, b.data);
  const explanation = policy
    ? explainRecordingPolicy(
        report,
        policy,
        timingBaseline && profile ? { timingBaseline, profile } : undefined,
      )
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
    provenance,
    integrity: { baseline: a.data.report.integrity, candidate: b.data.report.integrity },
    ...(include.includes("coverage") && {
      coverage: { baseline: a.data.report.analysis, candidate: b.data.report.analysis },
    }),
    ...(include.includes("comparison") && { comparison: report }),
    ...(include.includes("criticalPath") && {
      criticalPath: a.profiles && b.profiles ? compareProfiles(a.profiles, b.profiles) : null,
    }),
    ...(include.includes("retryCost") && {
      retryCost: { baseline: retrySummary(a.data.steps), candidate: retrySummary(b.data.steps) },
    }),
    ...(include.includes("timing") && {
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
