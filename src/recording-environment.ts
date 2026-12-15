export interface RecordingEnvironment {
  readonly platform?: string;
  readonly architecture?: string;
  readonly nodeMajor?: number;
  readonly workload?: string;
  readonly concurrency?: number;
}
export function environment(value: unknown): RecordingEnvironment {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected recording environment");
  const result: Record<string, string | number> = {};
  for (const [name, item] of Object.entries(value)) {
    if (name === "nodeMajor" || name === "concurrency") {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1)
        throw new Error("invalid numeric recording environment field");
    } else if (
      !["platform", "architecture", "workload"].includes(name) ||
      typeof item !== "string" ||
      !item.trim() ||
      Buffer.byteLength(item) > 256
    )
      throw new Error("invalid recording environment field");
    result[name] = item;
  }
  if (!Object.keys(result).length) throw new Error("empty recording environment");
  return result;
}
export function environmentDifferences(
  expected?: RecordingEnvironment,
  actual?: RecordingEnvironment,
) {
  if (!expected) return [];
  return Object.keys(expected).filter(
    (key) => Reflect.get(expected, key) !== Reflect.get(actual ?? {}, key),
  );
}
