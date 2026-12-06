import { displayWidth } from "./width.js";

export class TerminalScreen {
  #lines: readonly string[] = [];
  #physicalRows = 0;
  #invalidated = false;
  #cursorHidden = false;

  constructor(private readonly managesCursor: boolean) {}

  resize(columns: number): void {
    if (!Number.isSafeInteger(columns) || columns <= 0) return;
    let physicalRows = 0;
    for (const line of this.#lines) {
      physicalRows += Math.max(1, Math.ceil(displayWidth(line) / columns));
    }
    this.#physicalRows = physicalRows;
    this.#invalidated = true;
  }

  render(scrollback: readonly string[], lines: readonly string[]): string | undefined {
    if (
      !this.#invalidated &&
      scrollback.length === 0 &&
      lines.length === this.#lines.length &&
      lines.every((line, index) => line === this.#lines[index])
    ) {
      return undefined;
    }
    const cursor = this.managesCursor && !this.#cursorHidden ? "\u001b[?25l" : "";
    const clear = this.#physicalRows > 0 ? eraseLines(this.#physicalRows) : "";
    const history = scrollback.length > 0 ? `${scrollback.join("\n")}\n` : "";
    return `${cursor}${clear}${history}${lines.join("\n")}\u001b[0m`;
  }

  recordFrame(lines: readonly string[]): void {
    this.#lines = [...lines];
    this.#physicalRows = lines.length;
    this.#invalidated = false;
    this.#cursorHidden = this.managesCursor;
  }

  cleanup(): string {
    const cursor = this.#cursorHidden ? "\u001b[?25h" : "";
    this.#cursorHidden = false;
    if (this.#physicalRows > 0) return `${cursor}\u001b[0m\n`;
    return cursor.length > 0 ? `${cursor}\u001b[0m` : "";
  }

  reset(): void {
    this.#lines = [];
    this.#physicalRows = 0;
    this.#invalidated = false;
    this.#cursorHidden = false;
  }
}

function eraseLines(count: number): string {
  let output = "\r\u001b[2K";
  for (let index = 1; index < count; index += 1) {
    output += "\u001b[1A\r\u001b[2K";
  }
  return output;
}
