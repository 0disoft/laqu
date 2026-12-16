import { logEvent, summaryEvent, taskEvent, type LaquEvent } from "./events.js";
import { packageVersion } from "./package-info.js";
import { GitHubActionsRenderer } from "./github-actions.js";
import { formatCount, formatTiming } from "./format.js";
import { renderSegments, text, type CompiledTheme } from "./theme.js";
import type { OutputFormat, ProgressPolicy, StreamCapability, TimingColumn } from "./types.js";
import { displayWidth, sanitizeText, truncateToColumns, wrapToColumns } from "./width.js";
import { isTerminalStatus, type TaskStatus } from "./task-status.js";
import type { LogRecord, OutputRecord, RuntimeSnapshot, TaskSnapshot } from "./task-store.js";

export type Frame =
  | {
      readonly kind: "live";
      readonly scrollbackLines: readonly string[];
      readonly lines: readonly string[];
    }
  | { readonly kind: "plain"; readonly lines: readonly string[] }
  | {
      readonly kind: "json";
      readonly ndjson?: string;
      readonly encoded?: readonly string[];
      readonly events: readonly (LaquEvent | import("./journal.js").JournalEvent)[];
    }
  | { readonly kind: "none" };

export interface Renderer {
  render(snapshot: RuntimeSnapshot): Frame;
  finalize?(snapshot: RuntimeSnapshot): Frame;
  dispose?(): void;
}

export interface RendererDecision {
  readonly githubActions?: GitHubActionsRenderer;
  readonly renderer: Renderer;
  readonly live: boolean;
  readonly jsonSerialization: JsonSerialization;
}

export type JsonSerialization = "none" | "ndjson" | "array";

export interface RendererOptions {
  readonly githubActions?: { readonly group: string | false } | undefined;
  readonly timing?: readonly TimingColumn[];
  readonly format: OutputFormat;
  readonly emitEmptySummary?: boolean;
  readonly recordingEnvironment?: import("./recording-environment.js").RecordingEnvironment;
  readonly policy: ProgressPolicy;
  readonly capability: StreamCapability;
  readonly theme: CompiledTheme;
  readonly columns: number | (() => number);
  readonly maxRows: number | (() => number);
}

export function chooseRenderer(options: RendererOptions): RendererDecision {
  if (options.policy === "silent" || options.policy === "never") {
    return { renderer: new NullRenderer(), live: false, jsonSerialization: "none" };
  }
  if (options.policy === "jsonl" || options.format === "json" || options.format === "ndjson") {
    const ndjson = options.policy === "jsonl" || options.format === "ndjson";
    return {
      renderer: new JsonEventRenderer(
        ndjson && options.emitEmptySummary === true,
        ndjson ? options.recordingEnvironment : undefined,
      ),
      live: false,
      jsonSerialization: ndjson ? "ndjson" : "array",
    };
  }
  if (options.githubActions !== undefined) {
    const renderer = new GitHubActionsRenderer(
      new PlainLogRenderer(options.theme, undefined, undefined, options.timing),
      options.githubActions.group,
    );
    return { renderer, githubActions: renderer, live: false, jsonSerialization: "none" };
  }
  if (options.policy === "plain") {
    return {
      renderer: new PlainLogRenderer(options.theme, undefined, undefined, options.timing),
      live: false,
      jsonSerialization: "none",
    };
  }
  if (
    options.policy === "always" ||
    (options.policy === "auto" && options.capability === "tty" && options.format === "human")
  ) {
    return {
      renderer: new AnsiLiveRenderer(
        options.theme,
        options.columns,
        options.maxRows,
        options.timing,
      ),
      live: true,
      jsonSerialization: "none",
    };
  }
  return {
    renderer: new PlainLogRenderer(options.theme, undefined, undefined, options.timing),
    live: false,
    jsonSerialization: "none",
  };
}

export class AnsiLiveRenderer implements Renderer {
  #seenLogSequence = 0;
  readonly #seenFailures = new Map<string, string>();
  #taskRows: LiveTaskRows | undefined;
  #pendingRows: { rows: readonly TaskSnapshot[]; waiting: number } | undefined;
  #screen:
    | {
        readonly key: string;
        readonly visible: readonly TaskSnapshot[];
        readonly lines: readonly string[];
      }
    | undefined;

  constructor(
    private readonly theme: CompiledTheme,
    private readonly columns: number | (() => number),
    private readonly maxRows: number | (() => number),
    private readonly timing: readonly TimingColumn[] = [],
  ) {}

  render(snapshot: RuntimeSnapshot): Frame {
    const columns = resolveLayoutValue(this.columns);
    const maxRows = resolveLayoutValue(this.maxRows);
    const newLogs = logsAfterSequence(snapshot.logs, this.#seenLogSequence);
    const scrollbackLines = renderLogLines(newLogs, this.theme, columns);
    this.#seenLogSequence = lastLogSequence(snapshot.logs, this.#seenLogSequence);

    let total: number;
    let waiting: number;
    let visible: readonly TaskSnapshot[];
    let failures: readonly TaskSnapshot[];
    const structuralDelta = snapshot.liveTasks === "structure";
    if (structuralDelta || snapshot.liveTasks === "changed") {
      if (this.#pendingRows !== undefined) {
        const { rows, waiting } = this.#pendingRows;
        this.#taskRows = new LiveTaskRows(rows, waiting);
        this.#pendingRows = undefined;
      }
      if (this.#taskRows === undefined)
        throw new Error("Live task updates require an initial snapshot");
      if (structuralDelta) this.#taskRows.remove(snapshot.removedTaskIds ?? [], this.#seenFailures);
      failures = this.#taskRows.update(snapshot.tasks, this.#seenFailures, structuralDelta);
      total = this.#taskRows.size;
      waiting = this.#taskRows.pending;
      visible = this.#taskRows.visible(liveTaskBudget(columns, maxRows, total));
    } else {
      const rows = flattenTasks(snapshot.tasks);
      total = rows.length;
      waiting = rows.filter((task) => task.status === "pending").length;
      failures = rows.filter((task) => task.status === "failed");
      pruneSeenTaskStates(this.#seenFailures, failures);
      const budget = liveTaskBudget(columns, maxRows, total);
      this.#taskRows = undefined;
      // A sequence of full snapshots never needs the incremental row index.
      this.#pendingRows = snapshot.liveTasks === "full" ? { rows, waiting } : undefined;
      visible = prioritizeTasks(rows).slice(0, budget);
    }
    for (const task of failures) {
      const state = JSON.stringify([task.title, task.message, task.detail]);
      if (this.#seenFailures.get(task.id) === state) continue;
      this.#seenFailures.set(task.id, state);
      for (const line of wrapToColumns(
        renderTaskRow(task, this.theme),
        columns,
        this.theme.tokens,
      )) {
        scrollbackLines.push(line);
      }
    }

    return {
      kind: "live",
      scrollbackLines,
      lines: this.#screenLines(snapshot, columns, maxRows, visible, total, waiting),
    };
  }

  #screenLines(
    snapshot: RuntimeSnapshot,
    columns: number,
    maxRows: number,
    visible: readonly TaskSnapshot[],
    total: number,
    waiting: number,
  ): readonly string[] {
    if (this.#taskRows === undefined && this.#pendingRows === undefined) {
      this.#screen = undefined;
      return renderLiveRows(
        snapshot,
        this.theme,
        columns,
        maxRows,
        visible,
        total,
        waiting,
        this.timing,
      );
    }
    const { running, succeeded, failed, cancelled, skipped } = snapshot.summary;
    const key = `${columns},${maxRows},${total},${waiting},${running},${succeeded},${failed},${cancelled},${skipped}`;
    const screen = this.#screen;
    if (
      screen?.key === key &&
      visible.length === screen.visible.length &&
      visible.every((task, index) => task === screen.visible[index])
    )
      return screen.lines;

    const lines = renderLiveRows(
      snapshot,
      this.theme,
      columns,
      maxRows,
      visible,
      total,
      waiting,
      this.timing,
    );
    this.#screen = { key, visible, lines };
    return lines;
  }

  dispose(): void {
    this.#seenLogSequence = 0;
    this.#seenFailures.clear();
    this.#taskRows = undefined;
    this.#pendingRows = undefined;
    this.#screen = undefined;
  }
}

interface LiveRow {
  readonly order: number;
  task: TaskSnapshot;
}

class LiveTaskRows {
  readonly #rows = new Map<string, LiveRow>();
  readonly #groups: [LiveRow[], LiveRow[], LiveRow[]] = [[], [], []];
  #pending: number;
  #nextOrder: number;

  constructor(rows: readonly TaskSnapshot[], pending: number) {
    this.#pending = pending;
    this.#nextOrder = rows.length;
    for (const [order, task] of rows.entries()) {
      const row = { order, task };
      this.#rows.set(task.id, row);
      this.#groups[taskPriority(task)].push(row);
    }
  }

  get size(): number {
    return this.#rows.size;
  }
  get pending(): number {
    return this.#pending;
  }

  remove(ids: readonly string[], seenFailures: Map<string, string>): void {
    // Evictions follow retained insertion order. Coalesce adjacent rows in each priority group.
    const ranges = new Map<LiveRow[], { start: number; count: number }>();
    for (const id of ids) {
      const row = this.#rows.get(id);
      if (row === undefined) throw new Error(`Live task removal is missing its row: ${id}`);
      this.#rows.delete(id);
      const group = this.#groups[taskPriority(row.task)];
      const range = ranges.get(group);
      if (range && group[range.start + range.count] === row) range.count++;
      else {
        if (range) group.splice(range.start, range.count);
        ranges.set(group, { start: rowIndex(group, row.order), count: 1 });
      }
      if (row.task.status === "pending") this.#pending--;
      seenFailures.delete(id);
    }
    for (const [group, { start, count }] of ranges) group.splice(start, count);
  }

  update(
    tasks: readonly TaskSnapshot[],
    seenFailures: Map<string, string>,
    allowAdditions: boolean,
  ): TaskSnapshot[] {
    const failures: LiveRow[] = [];
    const batch = tasks.length > 64;
    let rebuildGroups = false;
    for (const task of tasks) {
      const row = this.#rows.get(task.id);
      if (row === undefined) {
        if (!allowAdditions) throw new Error(`Live task update is missing its row: ${task.id}`);
        const added = { order: this.#nextOrder++, task };
        this.#rows.set(task.id, added);
        this.#groups[taskPriority(task)].push(added);
        if (task.status === "pending") this.#pending++;
        if (task.status === "failed") failures.push(added);
        continue;
      }
      const previous = row.task;
      const before = taskPriority(previous);
      const after = taskPriority(task);
      row.task = task;
      if (before !== after) {
        if (batch) rebuildGroups = true;
        else {
          this.#groups[before].splice(rowIndex(this.#groups[before], row.order), 1);
          this.#groups[after].splice(rowIndex(this.#groups[after], row.order), 0, row);
        }
      }
      this.#pending += Number(task.status === "pending") - Number(previous.status === "pending");
      if (task.status === "failed") failures.push(row);
      else if (previous.status === "failed") seenFailures.delete(task.id);
    }
    if (rebuildGroups) {
      for (const group of this.#groups) group.length = 0;
      for (const row of this.#rows.values()) this.#groups[taskPriority(row.task)].push(row);
    }
    return failures.sort((a, b) => a.order - b.order).map((row) => row.task);
  }

  visible(limit: number): TaskSnapshot[] {
    const rows: TaskSnapshot[] = [];
    for (const group of this.#groups) {
      for (const row of group) {
        if (rows.length === limit) return rows;
        rows.push(row.task);
      }
    }
    return rows;
  }
}

function rowIndex(group: readonly LiveRow[], order: number): number {
  let start = 0;
  let end = group.length;
  while (start < end) {
    const index = Math.floor((start + end) / 2);
    if (group[index]!.order < order) start = index + 1;
    else end = index;
  }
  return start;
}

export class PlainLogRenderer implements Renderer {
  #seenTaskStates = new Map<string, string>();
  #seenLogSequence = 0;

  constructor(
    private readonly theme: CompiledTheme,
    _columns?: number,
    _maxRows?: number,
    private readonly timing: readonly TimingColumn[] = [],
  ) {}

  render(snapshot: RuntimeSnapshot): Frame {
    const lines: string[] = [];
    if (snapshot.outputRecords === undefined) {
      const newLogs = logsAfterSequence(snapshot.logs, this.#seenLogSequence);
      lines.push(...newLogs.map((log) => sanitizeText(log.message)));
    } else {
      this.#appendRecords(lines, snapshot.outputRecords);
    }
    this.#seenLogSequence = lastLogSequence(snapshot.logs, this.#seenLogSequence);

    const rows = flattenTasks(snapshot.tasks);
    pruneSeenTaskStates(this.#seenTaskStates, rows, snapshot.removedTaskIds);

    for (const row of rows) {
      const state = humanTaskStateKey(row);
      if (this.#seenTaskStates.get(row.id) === state) {
        continue;
      }
      this.#seenTaskStates.set(row.id, state);
      lines.push(renderTaskRow(row, this.theme, undefined, this.timing));
    }

    return lines.length === 0 ? { kind: "none" } : { kind: "plain", lines };
  }

  renderRecords(records: readonly OutputRecord[]): Frame {
    const lines: string[] = [];
    this.#appendRecords(lines, records);
    return lines.length === 0 ? { kind: "none" } : { kind: "plain", lines };
  }

  #appendRecords(lines: string[], records: readonly OutputRecord[]): void {
    for (const record of records) {
      if (record.kind === "log") {
        lines.push(sanitizeText(record.log.message));
      } else {
        lines.push(renderTaskRow(record.task, this.theme, undefined, this.timing));
        this.#seenTaskStates.set(record.task.id, humanTaskStateKey(record.task));
      }
    }
  }
}

export class JsonEventRenderer implements Renderer {
  #seenTaskStates = new Map<string, string>();
  #seenLogSequence = 0;
  #summaryEmitted = false;

  constructor(
    private readonly emitEmptySummary = false,
    private readonly environment?: import("./recording-environment.js").RecordingEnvironment,
  ) {}

  render(snapshot: RuntimeSnapshot): Frame {
    const events: LaquEvent[] = [];
    const tasks = flattenTasks(snapshot.tasks);
    if (snapshot.outputRecords === undefined) {
      for (const log of logsAfterSequence(snapshot.logs, this.#seenLogSequence)) {
        events.push(logEvent(log.message, log.createdAt));
      }
    } else {
      for (const record of snapshot.outputRecords) {
        if (record.kind === "log") {
          events.push(logEvent(record.log.message, record.log.createdAt));
        } else {
          events.push(taskEvent(record.task, record.createdAt));
          this.#seenTaskStates.set(record.task.id, taskStateKey(record.task));
        }
      }
    }
    this.#seenLogSequence = lastLogSequence(snapshot.logs, this.#seenLogSequence);
    pruneSeenTaskStates(this.#seenTaskStates, tasks, snapshot.removedTaskIds);

    for (const task of tasks) {
      const state = taskStateKey(task);
      if (this.#seenTaskStates.get(task.id) === state) {
        continue;
      }
      this.#seenTaskStates.set(task.id, state);
      events.push(taskEvent(task, snapshot.createdAt));
    }

    return events.length === 0 ? { kind: "none" } : { kind: "json", events };
  }

  finalize(snapshot: RuntimeSnapshot): Frame {
    const rendered = this.render(snapshot);
    const events = rendered.kind === "json" ? [...rendered.events] : [];
    if (!this.#summaryEmitted && (this.emitEmptySummary || snapshot.summary.total > 0)) {
      const summary = summaryEvent(snapshot.summary, snapshot.createdAt);
      events.push(
        this.environment ? { ...summary, recordingEnvironment: this.environment } : summary,
      );
      this.#summaryEmitted = true;
    }
    return events.length === 0 ? { kind: "none" } : { kind: "json", events };
  }
}

function renderLogLines(
  logs: readonly LogRecord[],
  theme: CompiledTheme,
  columns: number,
): string[] {
  return logs.flatMap((log) => wrapToColumns(sanitizeText(log.message), columns, theme.tokens));
}

function logsAfterSequence(logs: readonly LogRecord[], seenSequence: number): readonly LogRecord[] {
  return logs.filter((log) => log.sequence > seenSequence);
}

function lastLogSequence(logs: readonly LogRecord[], fallback: number): number {
  return logs.at(-1)?.sequence ?? fallback;
}

export class NullRenderer implements Renderer {
  render(): Frame {
    return { kind: "none" };
  }
}

function liveTaskBudget(columns: number, maxRows: number, total: number): number {
  const available = liveRowCapacity(columns, maxRows);
  return total > available && available > 1 ? available - 1 : available;
}

function liveRowCapacity(columns: number, maxRows: number): number {
  // Only spend rows on decoration when at least two task/overflow rows remain.
  return columns >= 64 && maxRows >= 7 ? maxRows - 5 : maxRows;
}

function renderLiveRows(
  snapshot: RuntimeSnapshot,
  theme: CompiledTheme,
  columns: number,
  maxRows: number,
  visible: readonly TaskSnapshot[],
  total: number,
  waiting: number,
  timing: readonly TimingColumn[],
): string[] {
  if (total === 0) {
    return [];
  }
  const ledger = columns >= 64;
  const available = liveRowCapacity(columns, maxRows);
  const decorated = available < maxRows;
  let layout: LedgerLayout | undefined;
  let output: string[];
  if (ledger) {
    const rateEnabled = timing.includes("rate");
    const rows = visible.map((task) => ({
      task,
      count: formatCount(task),
      rate: rateEnabled ? formatTiming(task, "rate") : "",
    }));
    const fitted = ledgerLayout(rows, columns, timing);
    layout = fitted;
    output = rows.map((row) => renderLedgerRow(row, theme, fitted));
  } else {
    const compactTiming: readonly TimingColumn[] = timing.includes("eta") ? ["eta"] : [];
    output = visible.map((task) => renderTaskRow(task, theme, columns, compactTiming));
  }
  const hidden = total - visible.length;
  if (hidden > 0 && output.length < available) {
    output.push(truncateToColumns(`${hidden} more tasks...`, columns, theme.tokens));
  }
  if (decorated && layout !== undefined) {
    const rule = theme.format(text("─".repeat(columns), "muted"));
    const heading = `laqu ${packageVersion}`;
    output.unshift(
      `${theme.format(text("laqu", "accent"))} ${theme.format(text(packageVersion, "muted"))}  ${theme.format(text("─".repeat(Math.max(0, columns - displayWidth(heading) - 2)), "muted"))}`,
      theme.format(
        text(
          ledgerCells(
            [
              "TASK",
              "PROGRESS",
              "COUNT",
              "%",
              ...layout.timing.map((column) => column.toUpperCase()),
              "STATE",
            ],
            layout,
            theme,
          ),
          "muted",
        ),
      ),
      rule,
    );
    output.push(
      rule,
      truncateToColumns(ledgerSummary(snapshot, waiting, theme), columns, theme.tokens),
    );
  }
  return output;
}

interface LedgerLayout {
  readonly widths: readonly number[];
  readonly timing: readonly TimingColumn[];
}

interface LedgerRowValues {
  readonly task: TaskSnapshot;
  readonly count: string;
  readonly rate: string;
}

function ledgerLayout(
  rows: readonly LedgerRowValues[],
  columns: number,
  timing: readonly TimingColumn[],
): LedgerLayout {
  const selected: TimingColumn[] = [];
  let count = 5;
  let rateWidth = 10;
  for (const row of rows) {
    const countLimit =
      row.task.unit !== undefined || row.task.formatters?.count !== undefined ? 24 : 12;
    count = Math.max(count, Math.min(countLimit, displayWidth(row.count)));
    if (row.rate !== "") rateWidth = Math.max(rateWidth, Math.min(18, displayWidth(row.rate)));
  }
  const minimumBase = Math.max(68, 14 + 22 + count + 5 + 8 + 8);
  let available = columns;
  for (const column of ["eta", "rate", "elapsed"] as const) {
    const cost = column === "rate" ? rateWidth + 2 : 11;
    if (timing.includes(column) && available - cost >= minimumBase) {
      selected.push(column);
      available -= cost;
    }
  }
  const title = Math.max(
    14,
    Math.min(32, Math.floor(available * 0.28), available - 22 - count - 5 - 8 - 8),
  );
  // Five cells, separated by two spaces each; keep the bar at exactly 20 cells.
  const countWidth = Math.min(count, available - title - 22 - 5 - 8 - 8);
  return {
    widths: [
      title,
      22,
      countWidth,
      5,
      ...selected.map((column) => (column === "rate" ? rateWidth : 9)),
      available - title - 22 - countWidth - 5 - 8,
    ],
    timing: selected,
  };
}

function ledgerCell(value: string, width: number, theme: CompiledTheme, right = false): string {
  const clipped = truncateToColumns(value, width, theme.tokens);
  const padding = " ".repeat(Math.max(0, width - displayWidth(clipped)));
  return right ? `${padding}${clipped}` : `${clipped}${padding}`;
}

function ledgerCells(
  values: readonly string[],
  layout: LedgerLayout,
  theme: CompiledTheme,
): string {
  return values
    .map((value, index) =>
      ledgerCell(value, layout.widths[index] ?? 0, theme, index >= 2 && index < values.length - 1),
    )
    .join("  ");
}

function renderLedgerRow(
  { task, count, rate }: LedgerRowValues,
  theme: CompiledTheme,
  layout: LedgerLayout,
): string {
  const [bar, percent] = ledgerProgress(task, theme);
  const title = renderSegments(theme, [
    text(theme.tokens.indent.repeat(Math.min(task.depth, layout.widths[0] ?? 0))),
    text(statusSymbol(task, theme), statusStyle(task.status)),
    text(theme.tokens.gap),
    text(
      sanitizeText(task.title),
      task.status === "running" ? undefined : statusStyle(task.status),
    ),
  ]);
  const state =
    task.message === undefined
      ? task.status === "pending"
        ? "waiting"
        : task.status
      : sanitizeText(task.message);
  const detail = task.detail === undefined ? "" : `${theme.tokens.gap}${sanitizeText(task.detail)}`;
  const cells = [
    title,
    bar,
    count,
    percent,
    ...layout.timing.map((column) => (column === "rate" ? rate : formatTiming(task, column))),
    `${state}${detail}`,
  ];
  return cells
    .map((value, index) => {
      if (index === 0 || index === 1) {
        return ledgerCell(value, layout.widths[index] ?? 0, theme);
      }
      const style = statusStyle(task.status);
      return theme.format(
        text(ledgerCell(value, layout.widths[index] ?? 0, theme, index < cells.length - 1), style),
      );
    })
    .join("  ");
}

function ledgerProgress(task: TaskSnapshot, theme: CompiledTheme): readonly [string, string] {
  if (task.aggregate.kind === "ratio") {
    const complete = Math.max(0, Math.min(20, Math.round(task.aggregate.ratio * 20)));
    const bar = `[${theme.format(text(progressCells(theme.tokens.progressComplete, complete), statusStyle(task.status)))}${theme.format(text(progressCells(theme.tokens.progressIncomplete, 20 - complete), "muted"))}]`;
    return [bar, `${Math.round(task.aggregate.ratio * 100)}${task.aggregate.overrun ? "+" : ""}%`];
  }
  const bar =
    !task.aggregateFromChildren && task.progress.kind === "indeterminate"
      ? theme.tokens.progressIndeterminate
      : task.aggregate.kind === "mixed"
        ? "mixed"
        : "";
  return [theme.format(text(bar, "muted")), ""];
}

function progressCells(token: string, width: number): string {
  const glyph = truncateToColumns(token, width);
  const glyphWidth = displayWidth(glyph);
  const repeated = glyphWidth === 0 ? "" : glyph.repeat(Math.floor(width / glyphWidth));
  return `${repeated}${" ".repeat(width - displayWidth(repeated))}`;
}

function ledgerSummary(snapshot: RuntimeSnapshot, waiting: number, theme: CompiledTheme): string {
  const counts = [
    [snapshot.summary.running, "running", "accent"],
    [waiting, "waiting", "muted"],
    [snapshot.summary.succeeded, "succeeded", "success"],
    [snapshot.summary.failed, "failed", "error"],
    [snapshot.summary.cancelled, "cancelled", "warning"],
    [snapshot.summary.skipped, "skipped", "warning"],
  ] as const;
  return counts
    .filter(([count]) => count > 0)
    .map(([count, label, style]) => theme.format(text(`${count} ${label}`, style)))
    .join(" · ");
}

function prioritizeTasks(tasks: readonly TaskSnapshot[]): TaskSnapshot[] {
  const groups: [TaskSnapshot[], TaskSnapshot[], TaskSnapshot[]] = [[], [], []];
  for (const task of tasks) groups[taskPriority(task)].push(task);
  return [...groups[0], ...groups[1], ...groups[2]];
}

function taskPriority(task: TaskSnapshot): 0 | 1 | 2 {
  if (task.status === "failed") return 0;
  return isTerminalStatus(task.status) ? 2 : 1;
}

function resolveLayoutValue(value: number | (() => number)): number {
  return typeof value === "function" ? value() : value;
}

function flattenTasks(tasks: readonly TaskSnapshot[]): TaskSnapshot[] {
  const rows: TaskSnapshot[] = [];
  const stack = [...tasks].reverse();
  while (stack.length > 0) {
    const task = stack.pop();
    if (task === undefined) {
      continue;
    }
    rows.push(task);
    for (let index = task.children.length - 1; index >= 0; index -= 1) {
      const child = task.children[index];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return rows;
}

function pruneSeenTaskStates(
  seenTaskStates: Map<string, string>,
  currentTasks: readonly TaskSnapshot[],
  removedTaskIds?: readonly string[],
): void {
  if (removedTaskIds !== undefined) {
    for (const id of removedTaskIds) seenTaskStates.delete(id);
    return;
  }
  const currentIds = new Set(currentTasks.map((task) => task.id));
  for (const id of seenTaskStates.keys()) {
    if (!currentIds.has(id)) {
      seenTaskStates.delete(id);
    }
  }
}

function renderTaskRow(
  task: TaskSnapshot,
  theme: CompiledTheme,
  columns?: number,
  timing: readonly TimingColumn[] = [],
): string {
  const symbol = statusSymbol(task, theme);
  const indent = theme.tokens.indent.repeat(task.depth);
  const progress = progressText(task, theme);
  const safeTitle = sanitizeText(task.title);
  const safeMessage = task.message === undefined ? undefined : sanitizeText(task.message);
  const safeDetail = task.detail === undefined ? undefined : sanitizeText(task.detail);
  const message = safeMessage === undefined ? "" : `${theme.tokens.gap}${safeMessage}`;
  const detail =
    safeDetail === undefined ? "" : `${theme.tokens.gap}${theme.format(text(safeDetail, "muted"))}`;
  const row = renderSegments(theme, [
    text(indent),
    text(symbol, statusStyle(task.status)),
    text(theme.tokens.gap),
    text(safeTitle),
    text(progress === "" ? "" : `${theme.tokens.gap}${progress}`, "accent"),
    text(message),
  ]);
  const timingText =
    task.timing === undefined
      ? ""
      : timing.map((column) => `${column.toUpperCase()} ${formatTiming(task, column)}`).join(" · ");
  const suffix = timingText === "" ? "" : `${theme.tokens.gap}${timingText}`;
  const rendered = `${row}${detail}`;
  if (columns !== undefined && columns >= 32 && suffix !== "") {
    const clippedSuffix = truncateToColumns(suffix, columns - 1, theme.tokens);
    return `${truncateToColumns(rendered, columns - displayWidth(clippedSuffix), theme.tokens)}${clippedSuffix}`;
  }
  return columns === undefined
    ? `${rendered}${suffix}`
    : truncateToColumns(rendered, columns, { overflowMarker: theme.tokens.overflowMarker });
}

function taskStateKey(task: TaskSnapshot): string {
  return JSON.stringify([
    task.status,
    task.message,
    task.detail,
    task.progress,
    task.aggregate,
    task.timing,
  ]);
}

function humanTaskStateKey(task: TaskSnapshot): string {
  return `${taskStateKey(task)}:${task.aggregateFromChildren}`;
}

function statusSymbol(task: TaskSnapshot, theme: CompiledTheme): string {
  switch (task.status) {
    case "succeeded":
      return theme.tokens.successSymbol;
    case "failed":
      return theme.tokens.failSymbol;
    case "cancelled":
    case "skipped":
      return theme.tokens.cancelSymbol;
    case "pending":
      return theme.tokens.pendingSymbol;
    case "running":
      return theme.tokens.runningSymbol;
  }
}

function statusStyle(status: TaskStatus): "muted" | "success" | "error" | "warning" | "accent" {
  switch (status) {
    case "succeeded":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
    case "skipped":
      return "warning";
    case "pending":
      return "muted";
    case "running":
      return "accent";
  }
}

function progressText(task: TaskSnapshot, theme: CompiledTheme): string {
  if (!task.aggregateFromChildren && task.progress.kind === "indeterminate") {
    return theme.tokens.progressIndeterminate;
  }
  if (!task.aggregateFromChildren && task.progress.kind === "counter") {
    return formatCount(task);
  }
  if (task.aggregate.kind === "ratio") {
    const percent = Math.round(task.aggregate.ratio * 100);
    const suffix = task.aggregate.overrun ? "+" : "";
    const count =
      !task.aggregateFromChildren && task.progress.kind === "determinate"
        ? `${formatCount(task)} `
        : "";
    return `${progressBar(task.aggregate.ratio, task.aggregate.overrun, theme)} ${count}${percent}${suffix}%`;
  }
  if (task.aggregate.kind === "mixed") {
    return "mixed";
  }
  return "";
}

function progressBar(ratio: number, overrun: boolean, theme: CompiledTheme): string {
  const width = 20;
  const completed = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const incomplete = width - completed;
  const tail = overrun ? "+" : "";
  return `[${theme.tokens.progressComplete.repeat(
    completed,
  )}${theme.tokens.progressIncomplete.repeat(incomplete)}${tail}]`;
}
