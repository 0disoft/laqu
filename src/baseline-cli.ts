import { createHash } from "node:crypto";
import {
  message,
  parseCliLimit,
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
  compileTimingBaseline,
  createTimingBaseline,
  maxTimingArtifactBytes,
  maxTimingRecordings,
  timingProfile,
} from "./timing-baseline.js";
import { defaultStepIdentityLimits, defaultStepRetention } from "./workflow-comparison.js";

export const baselineUsage = `laqu baseline create --profile NAME [--policy FILE] ${recordingLimitUsage} <recording|->...`;
const usage = `Usage: ${baselineUsage}\n\nBuild a JSON timing baseline from up to ${maxTimingRecordings} complete NDJSON recordings. Use --policy to collect only steps with execution-time rules.`;

export function runBaselineCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "timing baseline creation failed", async () => {
    const command = args[1];
    if (command === undefined || command === "--help" || command === "-h") {
      await message(io.stdout, usage);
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
        switch (arg) {
          case "--":
            literal = true;
            continue;
          case "-h":
          case "--help":
            await message(io.stdout, usage);
            return;
          case "--profile": {
            if (profile !== undefined) throw new Error("--profile accepts one profile name");
            const value = args[++index];
            if (value === undefined || value.startsWith("-"))
              throw new Error("--profile requires a profile name");
            profile = timingProfile(value);
            continue;
          }
          case "--policy": {
            if (policyPath !== undefined) throw new Error("--policy accepts one policy file");
            const value = args[++index];
            if (value === undefined || value === "" || value.startsWith("-"))
              throw new Error("--policy requires a local JSON file path");
            policyPath = value;
            continue;
          }
          case "--max-tasks":
            options = { ...options, maxTasks: parseCliLimit(arg, args[++index]) };
            continue;
          case "--max-line-bytes":
            options = { ...options, maxLineBytes: parseCliLimit(arg, args[++index]) };
            continue;
          case "--max-retained-bytes":
            options = { ...options, maxRetainedBytes: parseCliLimit(arg, args[++index]) };
            continue;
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

export async function readTimingBaseline(path: string, profile: string, signal?: AbortSignal) {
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
