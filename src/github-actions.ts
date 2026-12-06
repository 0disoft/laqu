import { appendFile } from "node:fs/promises";

import type { Frame, Renderer } from "./renderer.js";
import type { RuntimeSnapshot, TaskSnapshot, TaskSummaryCounts } from "./task-store.js";
import type {
  GitHubActionsOptions,
  RuntimeEnvironment,
  RuntimeOptions,
  TaskLocation,
} from "./types.js";
import { formatDuration } from "./timing.js";
import { sanitizeText } from "./width.js";

export function githubActionsOptions(
  value: RuntimeOptions["githubActions"],
  env: RuntimeEnvironment,
): { group: string | false; summaryFile?: string } | undefined {
  if (value === undefined || value === false) return undefined;
  if (value !== true && (typeof value !== "object" || value === null || Array.isArray(value)))
    throw new TypeError("githubActions must be a boolean or an options object");
  const options: GitHubActionsOptions = value === true ? {} : value;
  if (
    options.group !== undefined &&
    options.group !== false &&
    (typeof options.group !== "string" || options.group.length === 0)
  )
    throw new TypeError("githubActions.group must be a non-empty string or false");
  if (
    options.summary !== undefined &&
    typeof options.summary !== "boolean" &&
    (typeof options.summary !== "string" || options.summary.length === 0)
  )
    throw new TypeError("githubActions.summary must be a boolean or a non-empty path");
  const summaryFile =
    options.summary === false
      ? undefined
      : typeof options.summary === "string"
        ? options.summary
        : env["GITHUB_STEP_SUMMARY"];
  return { group: options.group ?? "Laqu tasks", ...(summaryFile ? { summaryFile } : {}) };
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

interface SummaryRow {
  task: TaskSnapshot;
  startedAt: number;
}

export class GitHubActionsRenderer implements Renderer {
  #opened = false;
  #closed = false;
  readonly #failures = new Map<string, string>();
  readonly #rows = new Map<string, SummaryRow>();
  readonly #startedAt = performance.now();

  constructor(
    private readonly plain: Renderer,
    private readonly group: string | false,
  ) {}

  render(snapshot: RuntimeSnapshot): Frame {
    const rendered = this.plain.render(snapshot);
    const lines = rendered.kind === "plain" ? rendered.lines.map(safeLog) : [];
    const annotations: string[] = [];
    for (const id of snapshot.removedTaskIds ?? []) this.#failures.delete(id);
    const observe = (task: TaskSnapshot, createdAt: number) => {
      const previous = this.#rows.get(task.id);
      this.#rows.delete(task.id);
      this.#rows.set(task.id, {
        task: { ...task, children: [] },
        startedAt: previous?.startedAt ?? createdAt,
      });
      if (this.#rows.size > 200) this.#rows.delete(this.#rows.keys().next().value!);
      if (task.status === "failed") {
        const cause = JSON.stringify([task.title, task.message, task.detail, task.location]);
        if (this.#failures.get(task.id) !== cause) {
          this.#failures.set(task.id, cause);
          const properties = {
            title: task.title,
            ...(task.location === undefined
              ? {}
              : {
                  file: task.location.file,
                  ...(task.location.line === undefined ? {} : { line: String(task.location.line) }),
                  ...(task.location.column === undefined
                    ? {}
                    : { col: String(task.location.column) }),
                }),
          };
          annotations.push(
            command(
              "error",
              [task.message ?? task.title, task.detail]
                .filter((part) => part !== undefined)
                .join("\n"),
              properties,
            ),
          );
        }
      }
    };
    for (const record of snapshot.outputRecords ?? [])
      if (record.kind === "task") observe(record.task, record.createdAt);
    const stack = [...snapshot.tasks];
    while (stack.length > 0) {
      const task = stack.pop()!;
      observe(task, task.updatedAt);
      stack.push(...task.children);
    }
    if (lines.length === 0 && annotations.length === 0) return { kind: "none" };
    if (!this.#opened && this.group !== false) {
      lines.unshift(command("group", this.group));
      this.#opened = true;
    }
    lines.push(...annotations);
    return { kind: "plain", lines };
  }

  finalize(snapshot: RuntimeSnapshot): Frame {
    const rendered = this.render(snapshot);
    const lines = rendered.kind === "plain" ? [...rendered.lines] : [];
    if (this.#opened && !this.#closed) {
      lines.push("::endgroup::");
      this.#closed = true;
    }
    return lines.length === 0 ? { kind: "none" } : { kind: "plain", lines };
  }

  async writeSummary(path: string, counts: TaskSummaryCounts): Promise<void> {
    const lines = [
      "### Laqu task results",
      "",
      `Total: ${counts.total} · Succeeded: ${counts.succeeded} · Failed: ${counts.failed} · Cancelled: ${counts.cancelled} · Skipped: ${counts.skipped} · Running: ${counts.running}`,
      `Elapsed: ${formatDuration(performance.now() - this.#startedAt)}`,
      "",
      "| Task | Status | Elapsed | Details |",
      "| --- | --- | --- | --- |",
    ];
    for (const { task, startedAt } of this.#rows.values()) {
      lines.push(
        `| ${markdown(task.title)} | ${task.status} | ${formatDuration(task.timing?.elapsedMs ?? Math.max(0, task.updatedAt - startedAt))} | ${markdown([task.message, task.detail].filter((part) => part !== undefined).join(" · "))} |`,
      );
    }
    if (counts.total > this.#rows.size)
      lines.push("", `Showing the latest ${this.#rows.size} observed tasks of ${counts.total}.`);
    await appendFile(path, `${lines.join("\n")}\n\n`, "utf8");
  }
}

function safeLog(line: string): string {
  return neutralizeWorkflowCommands(sanitizeText(line));
}

export function neutralizeWorkflowCommands(line: string): string {
  return line.replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#[");
}

function command(name: string, value: string, properties: Record<string, string> = {}): string {
  const attributes = Object.entries(properties)
    .map(
      ([key, data]) => `${key}=${escapeData(data).replaceAll(":", "%3A").replaceAll(",", "%2C")}`,
    )
    .join(",");
  return `::${name}${attributes === "" ? "" : ` ${attributes}`}::${escapeData(value)}`;
}

function escapeData(value: string): string {
  return value
    .split(/(\r|\n)/u)
    .map((part) => (part === "\r" || part === "\n" ? part : sanitizeText(part)))
    .join("")
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function markdown(value: string): string {
  return sanitizeText(value)
    .slice(0, 1024)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\`*_{}()[\]#+.!|~]/gu, "\\$&");
}
