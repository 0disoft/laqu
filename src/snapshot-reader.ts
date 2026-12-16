import {
  defaultMaxEventLineBytes,
  decodeEvent,
  scanLines,
  type EventFieldLimits,
  type EventReaderOptions,
  type EventRecord,
} from "./event-decoder.js";
import { Verifier } from "./verify.js";

export async function* readEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  options: EventReaderOptions = {},
): AsyncGenerator<EventRecord> {
  if (options === null || typeof options !== "object" || Array.isArray(options))
    throw new TypeError("event reader options must be an object");
  const { maxLineBytes = defaultMaxEventLineBytes, maxFieldChars, maxTaskDepth } = options;
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1)
    throw new RangeError("maxLineBytes must be a positive safe integer");
  if (maxFieldChars !== undefined && (!Number.isSafeInteger(maxFieldChars) || maxFieldChars < 0))
    throw new RangeError("maxFieldChars must be a non-negative safe integer");
  if (maxTaskDepth !== undefined && (!Number.isSafeInteger(maxTaskDepth) || maxTaskDepth < 0))
    throw new RangeError("maxTaskDepth must be a non-negative safe integer");
  yield* scanEventRecords(source, maxLineBytes, { text: maxFieldChars, depth: maxTaskDepth });
}

export async function* scanEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes: number,
  limits: EventFieldLimits,
  byteMode: "source" | "retained" = "source",
): AsyncGenerator<EventRecord> {
  let verifier: Verifier | undefined;
  let legacy = false;
  for await (const record of scanLines(source, maxLineBytes)) {
    try {
      const raw = JSON.parse(record.text);
      if (raw?.version === 2 && !legacy) {
        verifier ??= new Verifier();
        const event = verifier.apply(raw, limits);
        if (event) {
          const bytes =
            byteMode === "retained" && event.type === "task"
              ? Buffer.byteLength(JSON.stringify(event))
              : record.bytes;
          yield { event, line: record.line, bytes };
        }
      } else {
        if (verifier) throw new Error("mixed event versions");
        legacy = true;
        yield { event: decodeEvent(raw, limits), line: record.line, bytes: record.bytes };
      }
    } catch (error) {
      throw new Error(
        "line " +
          record.line +
          ": " +
          (error instanceof SyntaxError
            ? "invalid JSON"
            : error instanceof Error
              ? error.message
              : "invalid event"),
      );
    }
  }
}
