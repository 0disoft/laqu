import { retryEvidence } from "./optimization.js";
import { analyze } from "./journal-report.js";
import type { Source } from "./verify.js";
import { canonical, key } from "./journal.js";
import { environment, type RecordingEnvironment } from "./recording-environment.js";
import { median, timingProfile } from "./timing-baseline.js";
export interface Sample {
  runId: string;
  startedAt?: number;
  retryEvidence?: ReturnType<typeof retryEvidence>;
  producerId: string;
  digest: string;
  environment?: RecordingEnvironment;
  excluded?: {
    workflowKey: string;
    stepId: string;
    invocationKey?: string;
    workflowPath?: readonly string[];
    reason: "failed" | "notExecuted" | "missingMetrics";
  }[];
  measurements: {
    workflowKey: string;
    stepId: string;
    workflowPath?: readonly string[];
    invocationKey?: string;
    executionMs: number;
  }[];
}
const sampleFields = new Set([
  "runId",
  "producerId",
  "digest",
  "startedAt",
  "environment",
  "measurements",
  "excluded",
  "retryEvidence",
]);
const identityFields = ["workflowKey", "workflowPath", "invocationKey", "stepId"];
const measurementFields = new Set([...identityFields, "executionMs"]);
const exclusionFields = new Set([...identityFields, "reason", "blockedBy"]);
const retryFields = new Set([
  ...identityFields,
  "planSequence",
  "blockedBy",
  "attempts",
  "failedAttempts",
  "failedAttemptTimeMs",
  "retryWaitMs",
  "recovered",
  "succeeded",
]);

function checkFields(value: unknown, allowed: ReadonlySet<string>) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((name) => !allowed.has(name))
  )
    throw new Error("invalid timing sample fields");
  if ("blockedBy" in value && value.blockedBy !== undefined) key(value.blockedBy);
}

export function summarize(profile: string, rows: Sample[], window?: number) {
  timingProfile(profile);
  if (!rows.length) throw new Error("no samples");
  const seen = new Map<string, Sample>();
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    checkFields(row, sampleFields);
    key(row.runId);
    if (row.retryEvidence !== undefined) {
      if (!Array.isArray(row.retryEvidence)) throw new Error("invalid retry evidence");
      const seenRetry = new Set<string>();
      for (const e of row.retryEvidence) {
        checkFields(e, retryFields);
        if (
          e.planSequence !== undefined &&
          (!Number.isSafeInteger(e.planSequence) || e.planSequence < 1)
        )
          throw new Error("invalid retry evidence");
        key(e.workflowKey);
        key(e.invocationKey);
        key(e.stepId);
        if (
          !Array.isArray(e.workflowPath) ||
          !Number.isSafeInteger(e.attempts) ||
          e.attempts < 1 ||
          !Number.isSafeInteger(e.failedAttempts) ||
          e.failedAttempts < 0 ||
          e.failedAttempts > e.attempts ||
          typeof e.succeeded !== "boolean" ||
          e.recovered !== (e.succeeded && e.attempts > 1) ||
          ![e.failedAttemptTimeMs, e.retryWaitMs].every((n) => Number.isFinite(n) && n >= 0) ||
          seenRetry.has(stepKey(e))
        )
          throw new Error("invalid retry evidence");
        e.workflowPath.forEach(key);
        seenRetry.add(stepKey(e));
      }
    }
    if (row.startedAt !== undefined && (!Number.isFinite(row.startedAt) || row.startedAt < 0))
      throw new Error("invalid sample time");
    key(row.producerId);
    if (
      typeof row.digest !== "string" ||
      !/^[a-f0-9]{64}$/u.test(row.digest) ||
      !Array.isArray(row.measurements)
    )
      throw new Error("invalid sample");
    if (row.environment !== undefined) environment(row.environment);
    if (canonical(row.environment) !== canonical(rows[0]?.environment))
      throw new Error("different environments");
    const id = JSON.stringify([row.runId, row.producerId]);
    if (seen.has(id)) {
      if (canonical(seen.get(id)) !== canonical(row)) throw new Error("conflicting sample");
      continue;
    }
    seen.set(id, row);
  }
  const selected = [...seen.values()].slice(window === undefined ? 0 : -window);
  for (const row of selected) {
    const steps = new Set<string>();
    if (row.excluded !== undefined) {
      if (!Array.isArray(row.excluded)) throw new Error("invalid exclusions");
      for (const entry of row.excluded) {
        checkFields(entry, exclusionFields);
        key(entry.workflowKey);
        key(entry.stepId);
        key(entry.invocationKey);
        if (
          !Array.isArray(entry.workflowPath) ||
          !["failed", "notExecuted", "missingMetrics"].includes(entry.reason) ||
          steps.has(stepKey(entry))
        )
          throw new Error("invalid exclusion");
        entry.workflowPath.forEach(key);
        steps.add(stepKey(entry));
      }
    }
    for (const measurement of row.measurements) {
      checkFields(measurement, measurementFields);
      const { workflowKey, stepId, workflowPath, invocationKey, executionMs } = measurement;
      key(workflowKey);
      key(stepId);
      key(invocationKey);
      if (!Array.isArray(workflowPath)) throw new Error("invalid path");
      workflowPath.forEach(key);
      const k = JSON.stringify([workflowKey, workflowPath, invocationKey, stepId]);
      if (steps.has(k) || !Number.isFinite(executionMs) || executionMs < 0)
        throw new Error("invalid measurement");
      steps.add(k);
      const values = groups.get(k) ?? [];
      values.push(executionMs);
      groups.set(k, values);
    }
  }
  const steps = [...groups.keys()].sort().map((k) => {
    const [workflowKey, workflowPath, invocationKey, stepId]: [string, string[], string, string] =
      JSON.parse(k);
    const values = groups.get(k)!;
    const medianExecutionMs = median(values);
    return {
      workflowKey,
      stepId,
      workflowPath,
      invocationKey,
      sampleCount: values.length,
      medianExecutionMs,
      madExecutionMs: median(values.map((x) => Math.abs(x - medianExecutionMs))),
    };
  });
  return {
    schema: "laqu.timing-baseline" as const,
    version: 2 as const,
    measurement: "executionMs/v1" as const,
    profile,
    recordingCount: selected.length,
    samples: selected,
    ...(rows.length > seen.size && { duplicatesIgnored: rows.length - seen.size }),
    steps,
  };
}
export type TimingBaseline = ReturnType<typeof summarize>;
const checkedArtifacts = new WeakSet<TimingBaseline>();
export function prepareBaseline(b: TimingBaseline) {
  const copy = structuredClone(validateRecordingTimingBaseline(b));
  function freeze(value: unknown) {
    if (value && typeof value === "object") {
      for (const v of Object.values(value)) freeze(v);
      Object.freeze(value);
    }
  }
  freeze(copy);
  checkedArtifacts.add(copy);
  return copy;
}
export function validateRecordingTimingBaseline(b: TimingBaseline) {
  if (checkedArtifacts.has(b)) return b;
  const checked = summarize(b.profile, b.samples);
  if (b.duplicatesIgnored !== undefined) {
    if (!Number.isSafeInteger(b.duplicatesIgnored) || b.duplicatesIgnored < 0)
      throw new Error("invalid duplicate count");
    checked.duplicatesIgnored = b.duplicatesIgnored;
  }
  if (canonical(checked) !== canonical(b)) throw new Error("invalid timing baseline");
  return checked;
}
export async function createRecordingTimingBaseline(
  inputs: Iterable<Source> | AsyncIterable<Source>,
  options: { profile: string },
) {
  const rows: Sample[] = [];
  for await (const source of inputs) {
    const { report, steps, startedAt } = await analyze(source, { coverage: true });
    if (report.integrity !== "verified" || steps.truncated)
      throw new Error("verified complete evidence required");
    const { runId, producerId, digest, recordingEnvironment } = report;
    rows.push({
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
  return summarize(options.profile, rows);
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
import { stepKey } from "./workflow-comparison.js";
import { minTimingSamples, type SampleQuality } from "./timing-baseline.js";
import { compareRepeatedTiming } from "./repeated-timing.js";
import { compileRecordingPolicy } from "./recording-policy.js";
import { policyV1, type RecordingComparisonPolicy } from "./journal-report.js";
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
