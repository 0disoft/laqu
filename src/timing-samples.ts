import { stepIdentityFromKey, stepKey, type WorkflowSteps } from "./workflow-comparison.js";
import { canonical, key } from "./journal.js";
import { environment, type RecordingEnvironment } from "./recording-environment.js";
import { median, timingProfile } from "./timing-baseline.js";

export function retryEvidence(steps: WorkflowSteps) {
  return [...steps.entries.values()].flatMap(({ identity, metrics: m, status }) =>
    m?.attempts
      ? [
          {
            ...identity,
            attempts: m.attempts,
            failedAttempts: m.failedAttempts ?? 0,
            failedAttemptTimeMs: m.failedAttemptTimeMs ?? 0,
            retryWaitMs: m.retryWaitMs,
            recovered: status === "succeeded" && m.attempts > 1,
            succeeded: status === "succeeded",
          },
        ]
      : [],
  );
}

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
          e.failedAttempts < e.attempts - 1 ||
          e.failedAttempts > e.attempts ||
          (e.succeeded && e.failedAttempts === e.attempts) ||
          (e.failedAttempts === 0 && (e.failedAttemptTimeMs !== 0 || e.retryWaitMs !== 0)) ||
          typeof e.succeeded !== "boolean" ||
          e.recovered !== (e.succeeded && e.attempts > 1) ||
          ![e.failedAttemptTimeMs, e.retryWaitMs].every((n) => Number.isFinite(n) && n >= 0) ||
          seenRetry.has(stepKey(e))
        )
          throw new Error("invalid retry evidence");
        for (const segment of e.workflowPath) key(segment);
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
    const successByStep = new Map<string, boolean | undefined>();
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
          successByStep.has(stepKey(entry))
        )
          throw new Error("invalid exclusion");
        for (const segment of entry.workflowPath) key(segment);
        successByStep.set(stepKey(entry), entry.reason === "failed" ? false : undefined);
      }
    }
    for (const measurement of row.measurements) {
      checkFields(measurement, measurementFields);
      const { workflowKey, stepId, workflowPath, invocationKey, executionMs } = measurement;
      key(workflowKey);
      key(stepId);
      key(invocationKey);
      if (!Array.isArray(workflowPath)) throw new Error("invalid path");
      for (const segment of workflowPath) key(segment);
      const k = stepKey(measurement);
      if (successByStep.has(k) || !Number.isFinite(executionMs) || executionMs < 0)
        throw new Error("invalid measurement");
      successByStep.set(k, true);
      const values = groups.get(k) ?? [];
      values.push(executionMs);
      groups.set(k, values);
    }
    for (const retry of row.retryEvidence ?? []) {
      const succeeded = successByStep.get(stepKey(retry));
      if (succeeded !== undefined && succeeded !== retry.succeeded)
        throw new Error("inconsistent retry evidence");
    }
  }
  const steps = [...groups.keys()].sort().map((k) => {
    const {
      workflowKey,
      workflowPath,
      invocationKey,
      stepId,
    }: { workflowKey: string; workflowPath: string[]; invocationKey: string; stepId: string } =
      stepIdentityFromKey(k);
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
