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
