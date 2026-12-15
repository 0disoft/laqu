import { profileOption, fileOption, isRecordingLimit, recordingLimit } from "./cli-options.js";
import { createHash } from "node:crypto";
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
import { policyTimesStep } from "./recording-policy.js";
import {
  baselineReadiness,
  compileTimingBaseline,
  createTimingBaseline,
  maxTimingArtifactBytes,
  maxTimingRecordings,
} from "./timing-baseline.js";
import { defaultStepIdentityLimits, defaultStepRetention } from "./workflow-comparison.js";

export const baselineUsage = `laqu baseline create --profile NAME [--policy FILE] ${recordingLimitUsage} <recording|->...`;
export const validateUsage = "laqu baseline validate FILE [--profile NAME] [--require-ready]";
const usage = `Usage: ${baselineUsage}\n       ${validateUsage}\n\nBuild a JSON timing baseline from up to ${maxTimingRecordings} complete NDJSON recordings. Use --policy to collect only steps with execution-time rules.`;

export function runBaselineCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "timing baseline creation failed", async () => {
    const command = args[1];
    if (command === undefined || command === "--help" || command === "-h") {
      await message(io.stdout, usage);
      return;
    }
    if (command === "validate") {
      let path: string | undefined, profile: string | undefined;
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
      const result = baselineReadiness(await readTimingBaseline(path, profile, io.signal));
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
    for (let index = 2; index < args.length; index++) {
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
    if (profile === undefined) throw new Error("baseline create requires --profile NAME");
    if (paths.length === 0) throw new Error("baseline create requires at least one recording");
    const policy =
      policyPath === undefined ? undefined : await readPolicyFile(policyPath, io.signal);
    if (policy !== undefined && !policy.rules.some((rule) => rule.executionTime !== undefined))
      throw new Error("baseline create --policy requires at least one execution-time rule");
    const report = await createTimingBaseline(profile, readSamples());
    io.signal?.throwIfAborted();
    await writeJsonReport(io.stdout, report);

    async function* readSamples() {
      for (const [index, path] of paths.entries()) {
        const hash = createHash("sha256");
        const label = `recording ${index + 1}`;
        const { steps } = await inspectInput(
          path,
          io,
          options,
          {
            stepRetention: defaultStepRetention,
            stepScope:
              policy === undefined
                ? undefined
                : {
                    ...defaultStepIdentityLimits,
                    includes: (step) => policyTimesStep(policy, step),
                  },
            onEvent: (event) => {
              hash.update(JSON.stringify(event)).update("\n");
            },
          },
          label,
        );
        if (steps?.final !== true) throw new Error(`${label}: missing final summary`);
        if (steps.truncated) throw new Error(`${label}: truncated step evidence`);
        yield { digest: hash.digest("hex"), steps };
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
