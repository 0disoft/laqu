import type { recordingArgs } from "./cli-options.js";
import { writeJsonReport, type CliIO } from "./cli-io.js";
import type { RecordingComparisonPolicy } from "./journal-report.js";
import type { TimingBaseline } from "./timing-samples.js";
import type { Source } from "./verify.js";
import { save } from "./artifacts.js";
import { canonical } from "./journal.js";

const nativeModes = [
  "overview",
  "stability",
  "samples",
  "trend",
  "inspect",
  "compare",
  "merge",
  "update",
] as const;

export function usesNativeBaseline(mode: string | undefined, options: readonly string[]) {
  return (
    options.includes("--v2") ||
    options.includes("--output") ||
    nativeModes.some((name) => name === mode)
  );
}

export async function runNativeBaseline(
  { rest, flag, option, files, done }: ReturnType<typeof recordingArgs>,
  io: CliIO,
  {
    input,
    timingFile,
    rulesFile,
    maxBaselineBytes,
  }: {
    input: (name: string) => Source;
    timingFile: (name: string) => Promise<TimingBaseline>;
    rulesFile: (name: string) => Promise<RecordingComparisonPolicy>;
    maxBaselineBytes: number;
  },
): Promise<void | 1> {
  const report = (value: object) => writeJsonReport(io.stdout, value);
  const mode = rest.shift();
  const { buildTimingBaseline, mergeTimingBaselines, validateRecordingTimingBaseline } =
    await import("./samples.js");
  if (mode === "overview") {
    done();
    if (!rest.length) throw new Error("expected baselines");
    const { inspectTimingBaseline } = await import("./samples.js");
    const rows = [];
    for (const file of rest) rows.push({ file, ...inspectTimingBaseline(await timingFile(file)) });
    await report(rows);
    return;
  }
  if (mode === "stability") {
    const { baselineStability } = await import("./optimization.js");
    await report(baselineStability(await timingFile(files(1)[0])));
    return;
  }
  if (mode === "samples" || mode === "trend") {
    const { baselineSamples, timingTrend } = await import("./samples.js");
    if (mode === "samples") await report(baselineSamples(await timingFile(files(1)[0])));
    else {
      const w = option("--workflow"),
        s = option("--step"),
        n = Number(option("--window"));
      if (!w || !s) throw new Error("expected --workflow and --step");
      await report(timingTrend(await timingFile(files(1)[0]), w, s, n));
    }
    return;
  }
  if (mode === "inspect") {
    flag("--quality");
    const { inspectTimingBaseline } = await import("./samples.js");
    await report(inspectTimingBaseline(await timingFile(files(1)[0])));
    return;
  }
  if (mode === "compare") {
    const policy = option("--policy");
    if (!policy) throw new Error("expected --policy");
    const [a, b] = files(2);
    const { compareTimingBaselines } = await import("./samples.js");
    const result = compareTimingBaselines(
      await timingFile(a),
      await timingFile(b),
      await rulesFile(policy),
    );
    await report(result);
    if (result.status === "indeterminate") throw new Error("indeterminate timing comparison");
    if (result.status === "regression") return 1;
    return;
  }
  const path = option("--output");
  const read = async (name: string) => validateRecordingTimingBaseline(await timingFile(name));
  const emit = async (b: TimingBaseline) => {
    if (!path) return writeJsonReport(io.stdout, b, maxBaselineBytes);
    const text = canonical(b);
    if (Buffer.byteLength(text) > maxBaselineBytes) throw new Error("baseline exceeds byte limit");
    return save(path, [text], io.signal);
  };
  if (mode === "merge") {
    done();
    const parts = [];
    for (const file of rest) parts.push(await read(file));
    await emit(mergeTimingBaselines(parts));
    return;
  }
  const current = mode === "update" ? option("--baseline") : undefined;
  const requested = option("--window");
  const window = mode === "update" || requested !== undefined ? Number(requested) : undefined;
  if (mode === "update" ? !current : mode !== "create")
    throw new Error("expected create or update --baseline FILE --window N");
  const base = current ? await read(current) : undefined;
  const profile = base?.profile ?? option("--profile");
  done();
  if (!profile || !rest.length) throw new Error("profile and recordings required");
  async function* sources() {
    for (const name of rest) yield input(name);
  }
  const result = await buildTimingBaseline(sources(), profile, window, base);
  await emit(result);
  return;
}
