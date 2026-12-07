import { recordingErrorMessage, withRecordingInput, type CliIO } from "./cli-io.js";
import {
  analyzeRecording,
  type RecordingAnalysis,
  type RecordingAnalysisOptions,
  type RecordingInspectionOptions,
} from "./recording-inspection.js";

export async function inspectInput(
  path: string | undefined,
  io: CliIO,
  options: RecordingInspectionOptions,
  analysisOptions?: RecordingAnalysisOptions,
  label?: string,
): Promise<RecordingAnalysis> {
  io.signal?.throwIfAborted();
  try {
    return await withRecordingInput(path, io, async (input) => {
      const onAbort = () => input.destroy();
      io.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await analyzeRecording(input, options, analysisOptions);
      } finally {
        io.signal?.removeEventListener("abort", onAbort);
      }
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const description = recordingErrorMessage(error, true);
    if (label === undefined && description === error.message) throw error;
    throw new Error(label === undefined ? description : `${label}: ${description}`, {
      cause: error,
    });
  }
}
