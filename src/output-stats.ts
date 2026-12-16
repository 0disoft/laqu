import type { ProgressRuntime } from "./types.js";
export interface OutputStats {
  pendingFrames: number;
  pendingBytes: number;
  peakPendingBytes: number;
  drainCount: number;
  drainWaitMs: number;
  coalescedFrames: number;
  progressUpdates: number;
  skippedProgress: number;
  peakPendingRecords: number;
  recordedEvents: number;
  eventBytes: Record<string, number>;
}
export function createStats(): OutputStats {
  return {
    pendingFrames: 0,
    pendingBytes: 0,
    peakPendingBytes: 0,
    drainCount: 0,
    drainWaitMs: 0,
    coalescedFrames: 0,
    progressUpdates: 0,
    skippedProgress: 0,
    peakPendingRecords: 0,
    recordedEvents: 0,
    eventBytes: {},
  };
}
export const counters = new WeakMap<ProgressRuntime, OutputStats>();
export function getOutputStats(runtime: ProgressRuntime): Readonly<OutputStats> | undefined {
  const stats = counters.get(runtime);
  return stats && Object.freeze({ ...stats, eventBytes: Object.freeze({ ...stats.eventBytes }) });
}
