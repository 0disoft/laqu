import { parseCliLimit } from "./cli-io.js";
import { timingProfile } from "./timing-baseline.js";
export function profileOption(previous: string | undefined, value: string | undefined) {
  if (previous !== undefined) throw new Error("--profile accepts one profile name");
  if (value === undefined || value.startsWith("-"))
    throw new Error("--profile requires a profile name");
  return timingProfile(value);
}
export function fileOption(flag: string, previous: string | undefined, value: string | undefined) {
  if (previous !== undefined)
    throw new Error(flag + " accepts one " + (flag === "--policy" ? "policy file" : "file"));
  if (!value || value.startsWith("-")) throw new Error(flag + " requires a local JSON file path");
  return value;
}
const limits = {
  "--max-tasks": "maxTasks",
  "--max-line-bytes": "maxLineBytes",
  "--max-retained-bytes": "maxRetainedBytes",
} as const;
export function isRecordingLimit(arg: string): arg is keyof typeof limits {
  return Object.hasOwn(limits, arg);
}
export function recordingLimit(flag: keyof typeof limits, value: string | undefined) {
  return { [limits[flag]]: parseCliLimit(flag, value) };
}

export const analysisCommands = {
  report:
    "BEFORE AFTER [--diagnose [--top N] [--simulate-concurrency N,...]] [--resource-usage] [--include integrity,coverage,comparison,critical-path,retry-cost,timing] [--detail summary|full] [--format json|text|markdown] [--output FILE] [--policy FILE] [--timing-baseline FILE --profile NAME]",
  analyze:
    "FILE --include coverage,critical-path,parallelism,retry-cost [--resource-usage] | --critical-path | --parallelism | --retry-cost | --simulate-concurrency N,... [--recommend-concurrency [--min-gain-percent P]] | --what-if-step ID --reduce-percent P --concurrency N | BEFORE AFTER --critical-path-diff",
};
export function sectionList<T extends string>(value: string, allowed: readonly T[]): T[] {
  const result = new Set<T>();
  for (const token of value.split(",")) {
    const name = allowed.find(
      (k) => k === token || k.replace(/[A-Z]/gu, (c) => "-" + c.toLowerCase()) === token,
    );
    if (!name || result.has(name)) throw new Error("invalid or duplicate section");
    result.add(name);
  }
  return [...result];
}
const standardLimits = [
  "maxTasks",
  "maxLineBytes",
  "maxRetainedBytes",
  "maxStepTasks",
  "maxStepBytes",
] as const;
import { budgetKeys } from "./analysis-budget.js";
const limitFlag = (name: string) => "--" + name.replace(/[A-Z]/gu, (c) => "-" + c.toLowerCase());
export function analysisLimits(option: (flag: string) => string | undefined, extended = false) {
  const result: Partial<
    Record<(typeof standardLimits)[number] | (typeof budgetKeys)[number], number>
  > = {};
  for (const name of extended ? [...standardLimits, ...budgetKeys] : standardLimits) {
    const flag = limitFlag(name);
    const raw = option(flag);
    if (raw !== undefined) result[name] = Number(raw);
  }
  return result;
}
export const analysisLimitUsage = [...standardLimits, ...budgetKeys]
  .map((name) => limitFlag(name) + " N")
  .join(" ");
const takesValue = new Set([
  ...budgetKeys.map(limitFlag),
  ...standardLimits.map(limitFlag),
  "--include",
  "--detail",
  "--top",
  "--top-regressions",
  "--max-baseline-bytes",
  "--workflow",
  "--step",
  "--format",
  "--recording",
  "--max-spool-bytes",
  "--min-gain-percent",
  "--what-if-step",
  "--reduce-percent",
  "--concurrency",
  "--simulate-concurrency",
  "--interval",
  "--max-index-bytes",
  "--policy",
  "--profile",
  "--timing-baseline",
  "--max-step-identities",
  "--max-step-identity-bytes",
  "--summary-file",
  "--summary-format",
  "--output",
  "--window",
  "--candidate",
  "--baseline",
]);
export function recordingArgs(args: readonly string[], probe = false) {
  const [command, ...tokens] = args;
  const rest: string[] = [];
  const flags = new Map<string, string | true>();
  let literal = false;
  let literalCount = 0;
  for (let i = 0; i < tokens.length; i++) {
    const name = tokens[i]!;
    if (literal || !name.startsWith("--")) {
      if (literal) literalCount++;
      rest.push(name);
      continue;
    }
    if (name === "--") {
      literal = true;
      continue;
    }
    if (!probe && flags.has(name)) throw new Error("duplicate option " + name);
    if (takesValue.has(name)) {
      const value = tokens[++i];
      if (!value || value.startsWith("--")) {
        if (!probe) throw new Error("missing value for " + name);
        continue;
      }
      flags.set(name, value);
    } else flags.set(name, true);
  }
  function option(name: string) {
    const value = flags.get(name);
    flags.delete(name);
    if (typeof value === "string") return value;
    if (value) throw new Error("missing value for " + name);
    return;
  }
  function flag(name: string) {
    return flags.delete(name);
  }
  function done() {
    if (flags.size) throw new Error("unknown option " + flags.keys().next().value);
  }
  function files(count: number) {
    done();
    if (rest.length !== count) throw new Error("invalid recording arguments");
    return rest as [string, string];
  }
  return { command, rest, option, flag, files, done, literalCount };
}
