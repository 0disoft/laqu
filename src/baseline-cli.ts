import { compareRepeatedTiming } from "./repeated-timing.js";
import type { SampleQuality } from "./timing-baseline.js";
import { environment } from "./recording-environment.js";
import { profileOption, fileOption, isRecordingLimit, recordingLimit } from "./cli-options.js";
import { timingSample } from "./recording-baseline.js";
import {
  message,
  readCliJsonFile,
  recordingLimitUsage,
  runRecordingCommand,
  writeJsonReport,
  type CliIO,
} from "./cli-io.js";
import { readPolicyFile } from "./policy-cli.js";
import { inspectInput } from "./recording-input-cli.js";
import type { RecordingInspectionOptions } from "./recording-inspection.js";

import {
  baselineReadiness,
  compileTimingBaseline,
  createTimingBaseline,
  maxTimingArtifactBytes,
  maxTimingRecordings,
} from "./timing-baseline.js";

export const baselineUsage = `laqu baseline create --profile NAME [--policy FILE] ${recordingLimitUsage} <recording|->...`;
export const validateUsage =
  "laqu baseline validate FILE [--profile NAME] [--require-ready] [--environment FILE] [--policy FILE]";
export const repeatedUsage =
  "laqu compare-timing --baseline FILE --profile NAME --policy FILE <recording|->...";
const usage = `Usage: ${baselineUsage}\n       ${validateUsage}\n       ${repeatedUsage}\n\nBuild a JSON timing baseline from up to ${maxTimingRecordings} complete NDJSON recordings. Use --policy to collect only steps with execution-time rules.`;

export function runBaselineCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "timing baseline creation failed", async () => {
    const repeated = args[0] === "compare-timing";
    const command = repeated ? "create" : args[1];
    let baselinePath: string | undefined;
    if (command === undefined || command === "--help" || command === "-h") {
      await message(io.stdout, usage);
      return;
    }
    if (command === "validate") {
      let path: string | undefined, profile: string | undefined;
      let environmentPath: string | undefined, policyPath: string | undefined;
      let strict = false,
        literal = false;
      for (let i = 2; i < args.length; i++) {
        const arg = args[i]!;
        if (!literal && arg === "--") {
          literal = true;
          continue;
        }
        if (!literal && (arg === "--help" || arg === "-h")) {
          await message(io.stdout, usage);
          return;
        }
        if (!literal && arg === "--environment") {
          environmentPath = fileOption(arg, environmentPath, args[++i]);
          continue;
        }
        if (!literal && arg === "--policy") {
          policyPath = fileOption(arg, policyPath, args[++i]);
          continue;
        }
        if (!literal && arg === "--require-ready") {
          strict = true;
          continue;
        }
        if (!literal && arg === "--profile") {
          profile = profileOption(profile, args[++i]);
          continue;
        }
        if (path !== undefined || !arg || arg === "-" || (!literal && arg.startsWith("-")))
          throw new Error("baseline validate requires one local JSON file path");
        path = arg;
      }
      if (!path) throw new Error("baseline validate requires one local JSON file path");
      const expected = environmentPath
        ? environment(
            await readCliJsonFile(
              environmentPath,
              { label: "environment", fileLabel: "environment", maxBytes: 8192 },
              io.signal,
            ),
          )
        : undefined;
      const policy = policyPath ? await readPolicyFile(policyPath, io.signal) : undefined;
      const result = baselineReadiness(
        await readTimingBaseline(path, profile, io.signal),
        expected,
        policy?.rules.filter((rule) => rule.executionTime),
      );
      await writeJsonReport(io.stdout, result);
      if (strict && !result.ready) throw new Error("timing baseline is not ready");
      return;
    }
    if (command !== "create")
      throw new Error("expected the baseline create command; use laqu baseline --help");

    let profile: string | undefined;
    let policyPath: string | undefined;
    let literal = false;
    const paths: string[] = [];
    let options: RecordingInspectionOptions = io.signal === undefined ? {} : { signal: io.signal };
    for (let index = repeated ? 1 : 2; index < args.length; index++) {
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
            await message(io.stdout, usage);
            return;
          case "--profile": {
            profile = profileOption(profile, args[++index]);
            continue;
          }
          case "--baseline":
            if (!repeated) throw new Error("unknown option " + arg);
            baselinePath = fileOption(arg, baselinePath, args[++index]);
            continue;
          case "--policy": {
            policyPath = fileOption(arg, policyPath, args[++index]);
            continue;
          }
        }
        if (arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      }
      if (arg === "-" && paths.includes("-"))
        throw new Error("baseline create accepts stdin for only one input");
      if (paths.length === maxTimingRecordings)
        throw new Error(`baseline create accepts up to ${maxTimingRecordings} recordings`);
      paths.push(arg);
    }
    if (repeated && (!baselinePath || !policyPath || !profile || !paths.length))
      throw new Error("expected " + repeatedUsage);
    if (profile === undefined) throw new Error("baseline create requires --profile NAME");
    if (paths.length === 0) throw new Error("baseline create requires at least one recording");
    const policy =
      policyPath === undefined ? undefined : await readPolicyFile(policyPath, io.signal);
    if (policy !== undefined && !policy.rules.some((rule) => rule.executionTime !== undefined))
      throw new Error("baseline create --policy requires at least one execution-time rule");
    const reference = baselinePath
      ? await readTimingBaseline(baselinePath, profile, io.signal)
      : undefined;
    const quality = repeated ? new Map<string, SampleQuality>() : undefined;
    const report = await createTimingBaseline(profile, readSamples(), quality);
    io.signal?.throwIfAborted();
    if (reference && policy && quality) {
      const result = compareRepeatedTiming(reference, report, policy, quality);
      await writeJsonReport(io.stdout, result);
      if (result.status === "indeterminate")
        throw new Error("cannot evaluate repeated timing comparison");
      if (result.status === "regression") return 1;
      return;
    }
    await writeJsonReport(io.stdout, report);
    return undefined;

    async function* readSamples() {
      for (const [index, path] of paths.entries()) {
        const label = "recording " + (index + 1);
        yield await timingSample(label, policy, (analysis) =>
          inspectInput(path, io, options, analysis, label),
        );
      }
    }
  });
}

export async function readTimingBaseline(
  path: string,
  profile: string | undefined,
  signal?: AbortSignal,
) {
  const value = await readCliJsonFile(
    path,
    {
      label: "timing baseline",
      fileLabel: "timing baseline file",
      maxBytes: maxTimingArtifactBytes,
    },
    signal,
  );
  return compileTimingBaseline(value, profile);
}
