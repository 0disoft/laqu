import { EventEmitter } from "node:events";
import type { StreamTarget } from "./types.js";

export interface TestStreamOptions {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  /** Maximum retained UTF-8 bytes; overflow throws instead of truncating. Default 1 MiB. */
  readonly maxBytes?: number;
}

export interface TestStream extends StreamTarget {
  readonly isTTY: boolean;
  readonly columns: number;
  readonly rows: number;
  readonly chunks: readonly string[];
  readonly byteLength: number;
  text(): string;
  clear(): void;
  resize(columns: number, rows?: number): void;
  /** Accept subsequent writes but return false until drain(). */
  block(): void;
  drain(): void;
  fail(error: Error): void;
  listenerCount(event: string): number;
}

export function createTestStream(options: TestStreamOptions = {}): TestStream {
  return new CapturedStream(options);
}

class CapturedStream extends EventEmitter implements TestStream {
  readonly isTTY: boolean;
  #columns: number;
  #rows: number;
  readonly #maxBytes: number;
  readonly #chunks: string[] = [];
  #byteLength = 0;
  #blocked = false;

  constructor(options: TestStreamOptions) {
    super();
    if (options === null || typeof options !== "object" || Array.isArray(options))
      throw new TypeError("test stream options must be an object");
    if (options.isTTY !== undefined && typeof options.isTTY !== "boolean")
      throw new TypeError("test stream isTTY must be a boolean");
    this.isTTY = options.isTTY ?? false;
    this.#columns = positiveInteger(options.columns ?? 80, "columns");
    this.#rows = positiveInteger(options.rows ?? 24, "rows");
    this.#maxBytes = positiveInteger(options.maxBytes ?? 1_048_576, "maxBytes");
  }

  get columns(): number {
    return this.#columns;
  }
  get rows(): number {
    return this.#rows;
  }
  get chunks(): readonly string[] {
    return [...this.#chunks];
  }
  get byteLength(): number {
    return this.#byteLength;
  }

  write(chunk: string): boolean {
    if (typeof chunk !== "string") throw new TypeError("test stream writes must be strings");
    const bytes = Buffer.byteLength(chunk);
    if (bytes > this.#maxBytes - this.#byteLength)
      throw new RangeError("test stream capture exceeded maxBytes; clear it or raise the limit");
    // Empty writes must not consume an unbounded number of array entries.
    if (bytes > 0) this.#chunks.push(chunk);
    this.#byteLength += bytes;
    return !this.#blocked;
  }

  text(): string {
    return this.#chunks.join("");
  }

  clear(): void {
    this.#chunks.length = 0;
    this.#byteLength = 0;
  }

  resize(columns: number, rows = this.#rows): void {
    const width = positiveInteger(columns, "columns");
    const height = positiveInteger(rows, "rows");
    this.#columns = width;
    this.#rows = height;
    this.emit("resize");
  }

  block(): void {
    this.#blocked = true;
  }
  drain(): void {
    this.#blocked = false;
    this.emit("drain");
  }
  fail(error: Error): void {
    this.emit("error", error);
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`test stream ${name} must be a positive safe integer`);
  return value;
}
