import { analyze, policyV1, type RecordingComparisonPolicy } from "./journal-report.js";
import type { Source } from "./verify.js";
import { createHash } from "node:crypto";
import { key, canonical } from "./journal.js";
import { stepKey } from "./workflow-comparison.js";
import { median, minTimingSamples, type SampleQuality } from "./timing-baseline.js";
import { compareRepeatedTiming } from "./repeated-timing.js";
import { compileRecordingPolicy } from "./recording-policy.js";
import {
  retryEvidence,
  summarize,
  validateRecordingTimingBaseline,
  type Sample,
  type TimingBaseline,
} from "./timing-samples.js";
export {
  prepareBaseline,
  summarize,
  validateRecordingTimingBaseline,
  type Sample,
  type TimingBaseline,
} from "./timing-samples.js";

export async function createRecordingTimingBaseline(
  inputs: Iterable<Source> | AsyncIterable<Source>,
  options: { profile: string; window?: number },
) {
  return buildTimingBaseline(inputs, options.profile, options.window);
}
export async function buildTimingBaseline(
  inputs: Iterable<Source> | AsyncIterable<Source>,
  profile: string,
  window?: number,
  base?: TimingBaseline,
) {
  if (window !== undefined && (!Number.isSafeInteger(window) || window < 1))
    throw new Error("invalid window");
  const rows: Sample[] = [];
  const seen = new Map<string, string>();
  let cursor = 0,
    duplicates = 0;
  function accept(row: Sample) {
    if (window === undefined) {
      rows.push(row);
      return;
    }
    if (rows.length && canonical(rows[0]?.environment) !== canonical(row.environment))
      throw new Error("different environments");
    const id = JSON.stringify([row.runId, row.producerId]);
    const hash = createHash("sha256").update(canonical(row)).digest("hex");
    const previous = seen.get(id);
    if (previous !== undefined) {
      if (previous !== hash) throw new Error("conflicting sample");
      duplicates++;
      return;
    }
    seen.set(id, hash);
    if (rows.length < window) rows.push(row);
    else {
      rows[cursor] = row;
      cursor = (cursor + 1) % window;
    }
  }
  if (base) for (const row of validateRecordingTimingBaseline(base).samples) accept(row);
  for await (const source of inputs) {
    const { report, steps, startedAt } = await analyze(source, { coverage: true });
    if (report.integrity !== "verified" || steps.truncated)
      throw new Error("verified complete evidence required");
    const { runId, producerId, digest, recordingEnvironment } = report;
    accept({
      startedAt,
      retryEvidence: retryEvidence(steps),
      runId,
      producerId,
      digest,
      ...(recordingEnvironment && { environment: recordingEnvironment }),
      excluded: [
        ...report
          .analysis!.steps.filter((s) => !s.observed)
          .map(({ workflowKey, workflowPath, invocationKey, stepId }) => ({
            workflowKey,
            workflowPath,
            invocationKey,
            stepId,
            reason: "notExecuted" as const,
          })),
        ...[...steps.entries.values()]
          .filter((s) => s.status !== "succeeded" || !s.metrics?.attempts || s.ambiguous)
          .map((s) => ({
            ...s.identity,
            reason:
              s.status === "failed"
                ? ("failed" as const)
                : !s.metrics
                  ? ("missingMetrics" as const)
                  : ("notExecuted" as const),
          })),
      ],
      measurements: [...steps.entries.values()].flatMap((s) =>
        s.status === "succeeded" && !s.ambiguous && s.metrics?.attempts
          ? [{ ...s.identity, executionMs: s.metrics.executionMs }]
          : [],
      ),
    });
  }
  const result = summarize(
    profile,
    cursor ? [...rows.slice(cursor), ...rows.slice(0, cursor)] : rows,
  );
  if (duplicates) result.duplicatesIgnored = duplicates;
  return result;
}

export function mergeTimingBaselines(inputs: TimingBaseline[], window?: number) {
  if (window !== undefined && (!Number.isSafeInteger(window) || window < 1))
    throw new Error("invalid window");
  const profile = inputs[0]?.profile;
  if (!profile || inputs.some((b) => b.profile !== profile))
    throw new Error("missing or inconsistent profile");
  return summarize(
    profile,
    inputs.flatMap((b) => validateRecordingTimingBaseline(b).samples),
    window,
  );
}

function counts(b: TimingBaseline) {
  const result = new Map<string, SampleQuality>();
  for (const sample of b.samples) {
    for (const entry of [...sample.measurements, ...(sample.excluded ?? [])]) {
      const { workflowKey, workflowPath, invocationKey, stepId } = entry;
      const id = stepKey(entry);
      const row: SampleQuality = result.get(id) ?? {
        workflowKey,
        stepId,
        ...(workflowPath && { workflowPath }),
        ...(invocationKey && { invocationKey }),
        observed: 0,
        accepted: 0,
        failed: 0,
        ambiguous: 0,
        missingMetrics: 0,
        notExecuted: 0,
      };
      row.observed++;
      row["reason" in entry ? entry.reason : "accepted"]++;
      result.set(id, row);
    }
  }
  return result;
}
export function inspectTimingBaseline(input: TimingBaseline) {
  const b = validateRecordingTimingBaseline(input);
  const stats = new Map(b.steps.map((s) => [stepKey(s), s]));
  const steps = [...counts(b)].map(([id, q]) => ({
    ...q,
    missing: b.recordingCount - q.observed,
    statistics: stats.get(id) ?? null,
    ready: q.accepted >= minTimingSamples,
  }));
  return {
    profile: b.profile,
    recordingCount: b.recordingCount,
    duplicatesIgnored: b.duplicatesIgnored ?? null,
    environment: b.samples[0]?.environment,
    exclusionsKnown: b.samples.every((s) => s.excluded !== undefined),
    steps,
    ready: steps.length > 0 && steps.every((s) => s.ready),
  };
}
export function compareTimingBaselines(
  left: TimingBaseline,
  right: TimingBaseline,
  policy: RecordingComparisonPolicy,
) {
  const a = validateRecordingTimingBaseline(left),
    b = validateRecordingTimingBaseline(right);
  const compiled = compileRecordingPolicy(policyV1(policy, false), true);
  if (!compiled.rules.some((r) => r.executionTime)) throw new Error("timing rule required");
  const env = a.samples[0]?.environment,
    other = b.samples[0]?.environment;
  const result = compareRepeatedTiming(
    {
      profile: a.profile,
      candidateProfile: b.profile,
      recordingCount: a.recordingCount,
      ...(env && { environment: env }),
      byStep: new Map(a.steps.map((s) => [stepKey(s), s])),
    },
    {
      ...b,
      version: 1,
      duplicatesIgnored: b.duplicatesIgnored ?? 0,
      ...(other && { environment: other }),
    },
    compiled,
    counts(b),
    true,
  );
  return { ...result, version: 2 as const };
}

export function baselineSamples(input: TimingBaseline) {
  return validateRecordingTimingBaseline(input).samples.map(
    ({ runId, producerId, digest, startedAt, environment, measurements, excluded }) => ({
      runId,
      producerId,
      digest,
      startedAt,
      environment,
      measurements,
      excluded: excluded ?? null,
    }),
  );
}
export function timingTrend(
  input: TimingBaseline,
  workflowKey: string,
  stepId: string,
  window: number,
) {
  key(workflowKey);
  key(stepId);
  if (!Number.isSafeInteger(window) || window < 1) throw new Error("expected positive window");
  const b = validateRecordingTimingBaseline(input);
  const groupWindow = (rows: Sample[]) => {
    const groups = new Map<string, number[]>();
    for (const row of rows) {
      for (const m of row.measurements) {
        if (m.workflowKey !== workflowKey || m.stepId !== stepId) continue;
        const id = stepKey(m);
        const points = groups.get(id);
        if (points) points.push(m.executionMs);
        else groups.set(id, [m.executionMs]);
      }
    }
    return { groups, from: rows[0]?.startedAt, to: rows.at(-1)?.startedAt };
  };
  const before = groupWindow(b.samples.slice(-2 * window, -window));
  const after = groupWindow(b.samples.slice(-window));
  const stats = ({ groups, from, to }: ReturnType<typeof groupWindow>, id: string) => {
    const points = groups.get(id);
    if (!points) return null;
    const value = median(points);
    return {
      count: points.length,
      medianMs: value,
      madMs: median(points.map((n) => Math.abs(n - value))),
      from,
      to,
    };
  };

  return b.steps
    .filter((s) => s.workflowKey === workflowKey && s.stepId === stepId)
    .map((step) => {
      const id = stepKey(step);
      const previous = stats(before, id),
        current = stats(after, id);
      const deltaMs =
        previous?.count === window && current?.count === window
          ? current.medianMs - previous.medianMs
          : null;
      return {
        workflowKey,
        stepId,
        workflowPath: step.workflowPath,
        invocationKey: step.invocationKey,
        window,
        order: "input",
        previous,
        current,
        deltaMs,
        deltaPercent:
          deltaMs !== null && previous?.medianMs ? (100 * deltaMs) / previous.medianMs : null,
        trend:
          deltaMs === null
            ? "insufficient"
            : deltaMs > 0
              ? "increasing"
              : deltaMs < 0
                ? "decreasing"
                : "flat",
      };
    });
}
export function baselineOverview(inputs: readonly TimingBaseline[]) {
  if (!inputs.length) throw new Error("expected baselines");
  return inputs.map(inspectTimingBaseline);
}
