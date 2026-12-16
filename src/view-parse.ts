import { defaultMaxEventLineBytes, type EventFieldLimits } from "./event-decoder.js";
import { scanEventRecords } from "./snapshot-reader.js";

export const viewerEventLimits: EventFieldLimits = {
  text: 65_536,
  log: 1_048_576,
  id: 1024,
  unit: 256,
  file: 4096,
  depth: 256,
};

export function readViewEventRecords(
  source: AsyncIterable<Uint8Array | string>,
  maxLineBytes = defaultMaxEventLineBytes,
) {
  return scanEventRecords(source, maxLineBytes, viewerEventLimits, "retained");
}
