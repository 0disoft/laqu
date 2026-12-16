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

const takesValue = new Set([
  "--top-regressions",
  "--max-baseline-bytes",
  "--workflow",
  "--step",
  "--format",
  "--recording",
  "--max-spool-bytes",
  "--simulate-concurrency",
  "--interval",
  "--max-index-bytes",
  "--policy",
  "--profile",
  "--timing-baseline",
  "--max-step-tasks",
  "--max-step-bytes",
  "--max-step-identities",
  "--max-step-identity-bytes",
  "--summary-file",
  "--summary-format",
  "--output",
  "--window",
  "--baseline",
  ...Object.keys(limits),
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
