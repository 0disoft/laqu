import { analyze } from "./journal-report.js";
import type { Source } from "./verify.js";
import { canonical, key } from "./journal.js";
import { environment, type RecordingEnvironment } from "./recording-environment.js";
import { median, timingProfile } from "./timing-baseline.js";
export interface Sample {
  runId: string;
  producerId: string;
  digest: string;
  environment?: RecordingEnvironment;
  measurements: {
    workflowKey: string;
    stepId: string;
    workflowPath?: readonly string[];
    invocationKey?: string;
    executionMs: number;
  }[];
}
export function summarize(profile: string, rows: Sample[]) {
  timingProfile(profile);
  if (!rows.length) throw new Error("no samples");
  const seen = new Map<string, Sample>();
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    key(row.runId);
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
    const steps = new Set<string>();
    for (const {
      workflowKey,
      stepId,
      workflowPath,
      invocationKey,
      executionMs,
    } of row.measurements) {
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
    recordingCount: seen.size,
    samples: [...seen.values()],
    steps,
  };
}
export type TimingBaseline = ReturnType<typeof summarize>;
export function validateRecordingTimingBaseline(b: TimingBaseline) {
  const checked = summarize(b.profile, b.samples);
  if (canonical(checked) !== canonical(b)) throw new Error("invalid timing baseline");
  return checked;
}
export async function createRecordingTimingBaseline(
  inputs: Iterable<Source> | AsyncIterable<Source>,
  options: { profile: string },
) {
  const rows: Sample[] = [];
  for await (const source of inputs) {
    const { report, steps } = await analyze(source, {});
    if (report.integrity !== "verified" || steps.truncated)
      throw new Error("verified complete evidence required");
    const { runId, producerId, digest, recordingEnvironment } = report;
    rows.push({
      runId,
      producerId,
      digest,
      ...(recordingEnvironment && { environment: recordingEnvironment }),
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
  const all = summarize(
    profile,
    inputs.flatMap((b) => validateRecordingTimingBaseline(b).samples),
  );
  return window === undefined ? all : summarize(profile, all.samples.slice(-window));
}
