const terminalByStatus = {
  pending: false,
  running: false,
  succeeded: true,
  failed: true,
  skipped: true,
  cancelled: true,
} as const;

export type TaskStatus = keyof typeof terminalByStatus;
export type TerminalTaskStatus = {
  [Status in TaskStatus]: (typeof terminalByStatus)[Status] extends true ? Status : never;
}[TaskStatus];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && Object.hasOwn(terminalByStatus, value);
}

export function isTerminalStatus(status: TaskStatus): status is TerminalTaskStatus {
  return terminalByStatus[status] === true;
}
