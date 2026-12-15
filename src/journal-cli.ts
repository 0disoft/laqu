import { createReadStream } from "node:fs";
import { open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { runRecordingCommand, writeJsonReport, type CliIO } from "./cli-io.js";
import { Journal, canonical } from "./journal.js";
import { readEventRecords as snapshots } from "./event-decoder.js";
import { compileRecordingPolicy } from "./recording-policy.js";
import {
  compareRecordings,
  inspectRecording,
  evaluateRecordingPolicy,
  evaluateRecordingComparison,
} from "./journal-report.js";
import { readEventRecords } from "./verify.js";
export async function save(path: string, lines: AsyncIterable<string> | Iterable<string>) {
  const file = await open(path, "wx", 0o600);
  try {
    for await (const line of lines) await file.writeFile(line);
  } catch (error) {
    await file.close();
    await import("node:fs/promises").then((fs) => fs.unlink(path));
    throw error;
  } finally {
    await file.close();
  }
}
async function* migrate(input: string, reverse: boolean) {
  if (reverse) {
    for await (const { projection } of readEventRecords(createReadStream(input)))
      if (projection) yield canonical(projection);
  } else {
    const writer = new Journal(() => 0, Date.now, undefined, undefined, undefined, true);
    function* drain() {
      const frame = writer.render();
      if (frame.kind === "json") for (const e of frame.events) yield canonical(e);
    }
    yield* drain();
    for await (const { event } of snapshots(createReadStream(input))) {
      writer.emit({ type: "legacy.snapshot", event });
      yield* drain();
    }
  }
}
export async function nativeFile(path: string | undefined) {
  if (!path || path.startsWith("-")) return false;
  try {
    for await (const chunk of createReadStream(path, { encoding: "utf8", end: 1048575 })) {
      if (chunk.trim())
        return /"version"\s*:\s*2\b/u.test(chunk.split("\n").find((l: string) => l.trim()) ?? "");
    }
  } catch {
    return false;
  }
  return false;
}
export async function journalCommand(args: readonly string[], io: CliIO) {
  return runRecordingCommand(io, "recording failed", async () => {
    const [command, ...rest] = args;
    const flag = (name: string) => {
      const i = rest.indexOf(name);
      if (i < 0) return false;
      rest.splice(i, 1);
      return true;
    };
    const option = (name: string) => {
      const i = rest.indexOf(name);
      if (i < 0) return;
      const value = rest.splice(i, 2)[1];
      if (!value || value.startsWith("--")) throw new Error("missing value for " + name);
      return value;
    };
    const output = () => {
      const path = option("--output");
      if (!path) throw new Error("--output required");
      return path;
    };
    const files = (count: number) => {
      if (rest.length !== count || rest.some((x) => x.startsWith("--")))
        throw new Error("invalid recording arguments");
      return rest as [string, string];
    };
    const report = (value: object) => writeJsonReport(io.stdout, value);
    const input = (name: string) =>
      name === "-" ? io.stdin : createReadStream(name, io.signal ? { signal: io.signal } : {});
    flag("--v2");
    flag("--json");
    if (command === "recover" || (command === "inspect" && flag("--integrity"))) {
      const { inspectIntegrity } = await import("./verify.js");
      if (command === "recover") {
        const path = output();
        const [name] = files(1);
        const file = await open(path, "wx", 0o600);
        try {
          const result = await inspectIntegrity(input(name), async (e) => {
            await file.writeFile(canonical(e));
          });
          if (!result.sequence) throw new Error("no recoverable prefix");
          await report(result);
        } catch (error) {
          await file.close();
          await import("node:fs/promises").then((fs) => fs.unlink(path));
          throw error;
        } finally {
          await file.close();
        }
      } else {
        const result = await inspectIntegrity(input(rest.length ? files(1)[0] : "-"));
        await report(result);
        if (result.integrity !== "verified") return 1;
      }
      return;
    }
    if (command === "analyze") {
      if (!flag("--critical-path")) throw new Error("expected --critical-path");
      const { criticalPaths } = await import("./critical-path.js");
      await report({ workflows: await criticalPaths(input(files(1)[0])) });
      return;
    }
    if (command === "index") {
      const [path] = files(1);
      const { buildIndex } = await import("./seek.js");
      const index = await buildIndex(path);
      await save(path + ".laqu-index", [canonical(index)]);
      await report({ checkpoints: index.data.points.length });
      return;
    }
    if (command === "merge") {
      const path = output();
      if (!rest.length || rest.some((x) => x.startsWith("-")))
        throw new Error("producer files required");
      const { mergeRecordings } = await import("./merge.js");
      const events = await mergeRecordings(rest.map((name) => () => input(name)));
      await save(path, events.map(canonical));
      return;
    }
    if (command === "baseline") {
      const mode = rest.shift();
      const {
        createRecordingTimingBaseline,
        mergeTimingBaselines,
        validateRecordingTimingBaseline,
      } = await import("./samples.js");
      const path = option("--output");
      const read = async (name: string) =>
        validateRecordingTimingBaseline(JSON.parse(await readFile(name, "utf8")));
      const emit = async (b: Awaited<ReturnType<typeof read>>) =>
        path ? save(path, [canonical(b)]) : report(b);
      if (mode === "merge") {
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
      if (!profile || !rest.length || rest.some((x) => x.startsWith("--")))
        throw new Error("profile and recordings required");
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
        const results = [];
        for (const name of await readdir(dir))
          if (name.endsWith(".ndjson")) {
            const path = join(dir, name);
            try {
              if (await nativeFile(path))
                results.push({ name, integrity: (await inspectRecording(input(path))).integrity });
              else {
                let count = 0;
                for await (const record of snapshots(input(path))) count = record.line;
                results.push({ name, integrity: count ? "legacy" : "empty" });
              }
            } catch {
              results.push({ name, integrity: "inconsistent" });
            }
          }
        await report(results);
        return;
      }
      const path = output();
      const reverse = flag("--to-v1");
      const [source] = files(1);
      if (mode === "policy") {
        const policy = JSON.parse(await readFile(source, "utf8"));
        if (policy.version !== (reverse ? 2 : 1)) throw new Error("wrong policy version");
        compileRecordingPolicy({ ...policy, version: 1 });
        await save(path, [canonical({ ...policy, version: reverse ? 1 : 2 })]);
      } else if (mode === "recording") {
        if ((await nativeFile(source)) !== reverse)
          throw new Error("wrong input recording version");
        await save(path, migrate(source, reverse));
      } else throw new Error("expected recording, policy or check");
      return;
    }
    const limits = {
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
    if (command === "inspect") {
      const strict = flag("--require-summary");
      const r = await inspectRecording(input(rest.length ? files(1)[0] : "-"), limits);
      await report(r);
      if (strict && r.integrity !== "verified") throw new Error("verified completion required");
      return;
    }
    const incremental = flag("--incremental-decisions");
    const timing = option("--timing-baseline"),
      profile = option("--profile");
    const policy = option("--policy"),
      gate = flag("--fail-on-new-failure"),
      decision = flag("--decision-json");
    flag("--step-metrics");
    flag("--by-step");
    const [a, b] = files(2);
    if ((a === "-" && b === "-") || (gate && policy) || (decision && !policy))
      throw new Error("incompatible comparison arguments");
    if ((timing || profile) && !(timing && profile && policy))
      throw new Error("timing requires policy and profile");
    if (incremental) {
      if (!policy || decision)
        throw new Error("incremental decisions require --policy without --decision-json");
      const { incrementalDecisions } = await import("./journal-report.js");
      const rules = JSON.parse(await readFile(policy, "utf8"));
      const stats =
        timing && profile
          ? { timingBaseline: JSON.parse(await readFile(timing, "utf8")), profile }
          : undefined;
      const d = await incrementalDecisions(input(a), input(b), rules, report, limits, stats);
      if (d.status === "indeterminate") throw new Error("indeterminate comparison");
      if (d.status === "regression") return 1;
      return;
    }
    const r = await compareRecordings(input(a), input(b), limits);
    const result = policy
      ? evaluateRecordingPolicy(
          r,
          JSON.parse(await readFile(policy, "utf8")),
          timing && profile
            ? { timingBaseline: JSON.parse(await readFile(timing, "utf8")), profile }
            : undefined,
        )
      : gate
        ? evaluateRecordingComparison(r)
        : undefined;
    await report(decision && result ? result : r);
    if (result?.status === "indeterminate") throw new Error("indeterminate comparison");
    if (result?.status === "regression") return 1;
    return;
  });
}
