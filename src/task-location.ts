import type { TaskLocation } from "./types.js";

export function locationFields({ file, line, column }: TaskLocation): TaskLocation {
  return { file, ...(line !== undefined && { line }), ...(column !== undefined && { column }) };
}

export function assertTaskLocation(location: TaskLocation | undefined): void {
  if (location === undefined) return;
  if (
    typeof location !== "object" ||
    location === null ||
    typeof location.file !== "string" ||
    location.file.length === 0
  )
    throw new TypeError("location.file must be a non-empty string");
  for (const key of ["line", "column"] as const) {
    const value = location[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
      throw new TypeError(`location.${key} must be a positive safe integer`);
  }
  if (location.column !== undefined && location.line === undefined)
    throw new TypeError("location.column requires location.line");
}
