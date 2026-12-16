import { recordingArgs } from "./cli-options.js";
import { createReadStream } from "node:fs";
import { save, publish, exclusive, withSpool } from "./artifacts.js";
import { readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { readCliJsonFile, runRecordingCommand, writeJsonReport, type CliIO } from "./cli-io.js";
import { Journal, canonical } from "./journal.js";
import { readEventRecords as snapshots } from "./snapshot-reader.js";
import { compileRecordingPolicy } from "./recording-policy.js";
import {
  compareRecordings,
  inspectRecording,
  explainRecordingPolicy,
  preflightRecordingPolicy,
  evaluateRecordingComparison,
} from "./journal-report.js";
import { readEventRecords } from "./verify.js";
import type { TimingBaseline } from "./samples.js";
import { policyV1, type RecordingComparisonPolicy } from "./journal-report.js";
import { Readable } from "node:stream";
function nativeLine(line: string) {
  try {
    return JSON.parse(line.startsWith("\uFEFF") ? line.slice(1) : line)?.version === 2;
  } catch {
    return false;
  }
}
export async function peekStdin(input: Readable, signal: AbortSignal) {
  const iterator = input[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let size = 0;
  while (size <= 1048576) {
    const next = await iterator.next().catch((error: unknown) => {
      if (signal.aborted) return { done: true as const };
      throw error;
    });
    if (next.done) break;
    const b: Buffer = next.value;
    chunks.push(b);
    size += b.length;
    if (
      b.includes(10) &&
      Buffer.concat(chunks)
        .toString()
        .split("\n")
        .slice(0, -1)
        .some((l) => l.trim())
    )
      break;
  }
  const line = Buffer.concat(chunks)
    .toString()
    .split("\n")
    .find((l) => l.trim());
  async function* replay() {
    yield* chunks;
    yield* iterator;
  }
  return { native: !!line && nativeLine(line), stdin: Readable.from(replay()) };
}

function recordingWriter(file: FileHandle, signal?: AbortSignal) {
  let batch = "";
  async function flush() {
    signal?.throwIfAborted();
    if (batch.length > 0) {
      await file.writeFile(batch);
      batch = "";
    }
  }
  return {
    async append(line: string) {
      signal?.throwIfAborted();
      batch += line;
      if (batch.length >= 65536) await flush();
    },
    flush,
  };
}

async function* migrate(input: string, reverse: boolean, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const openInput = () => createReadStream(input, signal ? { signal } : {});
  if (reverse) {
    for await (const { projection } of readEventRecords(openInput())) {
      signal?.throwIfAborted();
      if (projection) yield canonical(projection);
    }
  } else {
    const writer = new Journal(() => 0, Date.now, undefined, undefined, undefined, true);
    function* drain() {
      const frame = writer.render();
      if (frame.kind === "json") yield* frame.encoded ?? [];
    }
    yield* drain();
    for await (const { event } of snapshots(openInput())) {
      signal?.throwIfAborted();
      writer.emit({ type: "legacy.snapshot", event });
      yield* drain();
    }
  }
  signal?.throwIfAborted();
}
async function detectNativeFile(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let prefix = "";
  for await (const chunk of createReadStream(path, {
    encoding: "utf8",
    end: 1048575,
    ...(signal && { signal }),
  })) {
    prefix += chunk;
    const lines = prefix.split("\n");
    prefix = lines.pop()!;
    const first = lines.find((l) => l.trim());
    if (first) return nativeLine(first);
  }
  return nativeLine(prefix);
}
export async function nativeFile(path: string | undefined) {
  if (!path || path === "-") return false;
  try {
    return await detectNativeFile(path);
  } catch {
    return false;
  }
}
export async function journalCommand(args: readonly string[], io: CliIO) {
  return runRecordingCommand(io, "recording failed", async () => {
    const { command, rest, flag, option, files, done, literalCount } = recordingArgs(args);
    const output = () => {
      const path = option("--output");
      if (!path) throw new Error("--output required");
      return path;
    };
    const policyFile = async (name: string) => {
      const raw = await readCliJsonFile(
        name,
        { label: "comparison policy", fileLabel: "policy file", maxBytes: 1048576 },
        io.signal,
      );
      if (!raw || typeof raw !== "object" || !("version" in raw)) throw new Error("invalid policy");
      if (raw.version === 2) policyV1(raw as RecordingComparisonPolicy);
      else compileRecordingPolicy(raw);
      return raw;
    };
    const rulesFile = async (name: string) => {
      const raw = await policyFile(name);
      if (raw.version !== 2) throw new Error("expected policy version 2");
      return raw as RecordingComparisonPolicy;
    };
    const maxBaselineBytes = Number(option("--max-baseline-bytes") ?? 16777216);
    if (!Number.isSafeInteger(maxBaselineBytes) || maxBaselineBytes < 1)
      throw new Error("invalid baseline byte limit");
    const artifacts = new Map<string, TimingBaseline>();
    async function timingFile(name: string) {
      const known = artifacts.get(name);
      if (known) return known;
      const { prepareBaseline } = await import("./samples.js");
      const b = prepareBaseline(
        (await readCliJsonFile(
          name,
          { label: "timing baseline", fileLabel: "baseline file", maxBytes: maxBaselineBytes },
          io.signal,
        )) as TimingBaseline,
      );
      artifacts.set(name, b);
      return b;
    }
    const report = (value: object) => writeJsonReport(io.stdout, value);
    async function* input(name: string): AsyncGenerator<Uint8Array> {
      yield* name === "-"
        ? io.stdin
        : createReadStream(name, io.signal ? { signal: io.signal } : {});
    }
    flag("--v2");
    flag("--json");
    if (command === "policy") {
      const strictCoverage = flag("--require-complete-coverage");
      const recording = option("--recording"),
        base = option("--baseline"),
        profile = option("--profile");
      if (((base || profile || strictCoverage) && !recording) || (profile && !base))
        throw new Error("expected --recording and --baseline");
      const [mode, path] = files(2);
      if (mode !== "validate") throw new Error("expected policy validate");
      const value = await rulesFile(path);
      const compiled = compileRecordingPolicy(policyV1(value, false), true);
      if (recording) {
        const timingBaseline = base ? await timingFile(base) : undefined;
        const result = await preflightRecordingPolicy(input(recording), value, {
          requireCompleteCoverage: strictCoverage,
          ...(timingBaseline && { timingBaseline, profile: profile ?? timingBaseline.profile }),
        });
        await report(result);
        if (!result.ready) throw new Error("insufficient evidence");
        return;
      }
      await report({
        schema: "laqu.policy-validation",
        version: 2,
        ruleCount: compiled.rules.length,
        requiresMetrics: compiled.requiresMetrics || !!value.attemptPolicy,
      });
      return;
    }
    if (command === "recover" || (command === "inspect" && flag("--integrity"))) {
      const { inspectIntegrity } = await import("./verify.js");
      if (command === "recover") {
        const path = output();
        const [name] = files(1);
        await exclusive(
          path,
          async (file) => {
            const writer = recordingWriter(file, io.signal);
            const result = await inspectIntegrity(input(name), (e) => writer.append(canonical(e)));
            if (!result.sequence) throw new Error("no recoverable prefix");
            await writer.flush();
            io.signal?.throwIfAborted();
            await report(result);
          },
          io.signal,
        );
      } else {
        const result = await inspectIntegrity(input(files(rest.length ? 1 : 0)[0] ?? "-"));
        await report(result);
        if (result.integrity !== "verified") return 1;
      }
      return;
    }
    const top = command === "compare" ? option("--top-regressions") : undefined;
    if (command === "analyze" || top !== undefined) {
      const { criticalPaths, workflowProfiles, compareCriticalPaths } =
        await import("./critical-path.js");
      if (top !== undefined || flag("--critical-path-diff")) {
        const [a, b] = files(2);
        if (a === "-" && b === "-") throw new Error("expected distinct inputs");
        await report(
          await compareCriticalPaths(input(a), input(b), top === undefined ? 5 : Number(top)),
        );
        return;
      }
      const levels = option("--simulate-concurrency");
      if (levels || flag("--retry-cost")) {
        const { simulateConcurrency, retryCost } = await import("./optimization.js");
        const file = input(files(1)[0]);
        await report(
          levels
            ? await simulateConcurrency(file, levels.split(",").map(Number))
            : await retryCost(file),
        );
        return;
      }
      const parallel = flag("--parallelism");
      if (!parallel && !flag("--critical-path"))
        throw new Error("expected --critical-path or --parallelism");
      const [path] = files(1);
      await report({ workflows: await (parallel ? workflowProfiles : criticalPaths)(input(path)) });
      return;
    }
    if (command === "index") {
      const interval = Number(option("--interval") ?? 1024),
        budget = Number(option("--max-index-bytes") ?? Number.MAX_SAFE_INTEGER);
      const mode = rest.length === 2 ? rest.shift() : "create";
      const [path] = files(1);
      const { inspectIndex, writeIndex } = await import("./seek.js");
      if (mode === "inspect") await report(await inspectIndex(path));
      else if (mode === "create" || mode === "rebuild")
        await report(await writeIndex(path, interval, budget, mode === "rebuild", io.signal));
      else throw new Error("invalid index command");
      return;
    }
    if (command === "merge") {
      const path = output(),
        spool = flag("--spool"),
        budget = option("--max-spool-bytes"),
        copy = flag("--copy-output");
      done();
      if (
        !rest.length ||
        rest.filter((x) => x === "-").length !== (spool ? 1 : 0) ||
        !!budget !== spool ||
        rest.slice(0, rest.length - literalCount).some((x) => x.startsWith("-") && x !== "-")
      )
        throw new Error("producer files required");
      const { mergeRecordingStreams } = await import("./merge.js");
      async function write(spooled?: string) {
        const events = mergeRecordingStreams(
          rest.map((name) => () => input(name === "-" ? spooled! : name)),
        );
        async function* lines() {
          let batch = "";
          for await (const e of events) {
            batch += canonical(e);
            if (batch.length >= 65536) {
              yield batch;
              batch = "";
            }
          }
          if (batch) yield batch;
        }
        await publish(path, lines(), copy, io.signal);
      }
      if (spool) await withSpool(input("-"), Number(budget), write, io.signal);
      else await write();
      return;
    }
    if (command === "export") {
      const path = output(),
        copy = flag("--copy-output");
      if (option("--format") !== "otlp-json") throw new Error("expected --format otlp-json");
      const options = {
        logs: flag("--include-logs"),
        messages: flag("--include-messages"),
        titles: flag("--include-titles"),
        locations: flag("--include-locations"),
        environment: flag("--include-environment"),
      };
      const [name] = files(1);
      const { traceJson } = await import("./export-entry.js");
      await publish(path, traceJson(input(name), options), copy, io.signal);
      return;
    }
    if (command === "baseline") {
      const mode = rest.shift();
      const {
        createRecordingTimingBaseline,
        mergeTimingBaselines,
        validateRecordingTimingBaseline,
      } = await import("./samples.js");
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
      const emit = async (b: Awaited<ReturnType<typeof read>>) => {
        if (!path) return writeJsonReport(io.stdout, b, maxBaselineBytes);
        const text = canonical(b);
        if (Buffer.byteLength(text) > maxBaselineBytes)
          throw new Error("baseline exceeds byte limit");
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
      const window = mode === "update" ? Number(option("--window")) : undefined;
      if (mode === "update" ? !current : mode !== "create")
        throw new Error("expected create or update --baseline FILE --window N");
      const base = current ? await read(current) : undefined;
      const profile = base?.profile ?? option("--profile");
      done();
      if (!profile || !rest.length) throw new Error("profile and recordings required");
      async function* sources() {
        for (const name of rest) yield input(name);
      }
      const next = await createRecordingTimingBaseline(sources(), { profile });
      await emit(base ? mergeTimingBaselines([base, next], window) : next);
      return;
    }
    if (command === "migrate") {
      const mode = rest.shift();
      if (mode === "check") {
        const [dir] = files(1);
        io.signal?.throwIfAborted();
        const results = [];
        for (const name of await readdir(dir))
          if (name.endsWith(".ndjson")) {
            const path = join(dir, name);
            try {
              if (await detectNativeFile(path, io.signal))
                results.push({ name, integrity: (await inspectRecording(input(path))).integrity });
              else {
                let count = 0;
                for await (const record of snapshots(input(path))) count = record.line;
                results.push({ name, integrity: count ? "legacy" : "empty" });
              }
            } catch (error) {
              io.signal?.throwIfAborted();
              if (error instanceof Error && "code" in error && typeof error.code === "string")
                throw new Error("cannot read " + path + ": " + error.message, { cause: error });
              results.push({ name, integrity: "inconsistent" });
            }
          }
        io.signal?.throwIfAborted();
        await report(results);
        return;
      }
      const path = output();
      const reverse = flag("--to-v1");
      const [source] = files(1);
      if (mode === "policy") {
        const policy = await policyFile(source);
        if (policy.version !== (reverse ? 2 : 1)) throw new Error("wrong policy version");
        compileRecordingPolicy({ ...policy, version: 1 });
        await save(path, [canonical({ ...policy, version: reverse ? 1 : 2 })], io.signal);
      } else if (mode === "recording") {
        if ((await detectNativeFile(source, io.signal)) !== reverse)
          throw new Error("wrong input recording version");
        await exclusive(
          path,
          async (file) => {
            const writer = recordingWriter(file, io.signal);
            for await (const line of migrate(source, reverse, io.signal)) await writer.append(line);
            await writer.flush();
          },
          io.signal,
        );
      } else throw new Error("expected recording, policy or check");
      return;
    }
    const limits = {
      coverage: flag("--coverage"),
      ...(io.signal && { signal: io.signal }),
      ...Object.fromEntries(
        [
          "max-tasks",
          "max-line-bytes",
          "max-retained-bytes",
          "max-step-tasks",
          "max-step-bytes",
        ].flatMap((k) => {
          const v = option("--" + k);
          return v ? [[k.replace(/-([a-z])/gu, (_, c: string) => c.toUpperCase()), Number(v)]] : [];
        }),
      ),
    };
    if (command === "report") {
      const path = option("--output"),
        format = option("--format") ?? "json",
        policy = option("--policy"),
        timing = option("--timing-baseline"),
        profile = option("--profile");
      const [a, b] = files(2);
      if (
        (a === "-" && b === "-") ||
        (format !== "json" && format !== "text" && format !== "markdown")
      )
        throw new Error("invalid report inputs");
      const { analyzeRecordingSuite, formatRecordingSuite } = await import("./suite.js");
      const result = await analyzeRecordingSuite({
        baseline: input(a),
        candidate: input(b),
        limits,
        ...(policy && { policy: await rulesFile(policy) }),
        ...(timing && { timingBaseline: await timingFile(timing) }),
        ...(profile && { profile }),
      });
      if (format === "json" && !path) await report(result);
      else {
        const body = format === "json" ? canonical(result) : formatRecordingSuite(result, format);
        if (path) await publish(path, [body], true, io.signal);
        else {
          const { writeLines } = await import("./cli-io.js");
          await writeLines(io.stdout, body.trimEnd().split("\n"));
        }
      }
      if (result.explanation?.decision.status === "regression") return 1;
      if (result.explanation?.decision.status === "indeterminate")
        throw new Error("indeterminate comparison");
      return;
    }
    if (command === "inspect") {
      const strict = flag("--require-summary");
      const r = await inspectRecording(input(files(rest.length ? 1 : 0)[0] ?? "-"), limits);
      await report(r);
      if (strict && r.integrity !== "verified") throw new Error("verified completion required");
      return;
    }
    const explain = flag("--explain-json"),
      summary = option("--summary-file"),
      github = flag("--github-summary"),
      format = option("--summary-format");
    const incremental = flag("--incremental-decisions");
    const timing = option("--timing-baseline"),
      profile = option("--profile");
    const policy = option("--policy"),
      gate = flag("--fail-on-new-failure"),
      decision = flag("--decision-json");
    flag("--step-metrics");
    flag("--by-step");
    const [a, b] = files(2);
    if (
      ((explain || summary || github || format) && (!policy || incremental)) ||
      (explain && decision) ||
      (github && summary) ||
      (format && ((!summary && !github) || !["text", "markdown"].includes(format)))
    )
      throw new Error("incompatible report arguments");
    if ((a === "-" && b === "-") || (gate && policy) || (decision && !policy))
      throw new Error("incompatible comparison arguments");
    if ((timing || profile) && !(timing && profile && policy))
      throw new Error("timing requires policy and profile");
    if (incremental) {
      if (!policy || decision)
        throw new Error("incremental decisions require --policy without --decision-json");
      const { incrementalDecisions } = await import("./journal-report.js");
      const rules = await rulesFile(policy);
      const stats =
        timing && profile ? { timingBaseline: await timingFile(timing), profile } : undefined;
      const d = await incrementalDecisions(input(a), input(b), rules, report, limits, stats);
      if (d.status === "indeterminate") throw new Error("indeterminate comparison");
      if (d.status === "regression") return 1;
      return;
    }
    const r = await compareRecordings(input(a), input(b), {
      ...limits,
      coverage: limits.coverage || explain || !!summary || github,
    });
    const explanation = policy
      ? explainRecordingPolicy(
          r,
          await rulesFile(policy),
          timing && profile ? { timingBaseline: await timingFile(timing), profile } : undefined,
        )
      : undefined;
    const result = explanation?.decision ?? (gate ? evaluateRecordingComparison(r) : undefined);
    if (explanation && (summary || github)) {
      const { formatRecordingPolicyExplanation } = await import("./native-format.js");
      const body = formatRecordingPolicyExplanation(
        explanation,
        format === "text" ? "text" : format === "markdown" || github ? "markdown" : "text",
      );
      if (github) {
        const path = io.env["GITHUB_STEP_SUMMARY"];
        if (!path) throw new Error("GITHUB_STEP_SUMMARY required");
        await import("node:fs/promises").then((fs) => fs.appendFile(path, "\n" + body + "\n"));
      } else await save(summary!, [body], io.signal);
    }
    await report(explain && explanation ? explanation : decision && result ? result : r);
    if (result?.status === "indeterminate") throw new Error("indeterminate comparison");
    if (result?.status === "regression") return 1;
    return;
  });
}
