import { createHash } from "node:crypto";
import { stat, readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { scanLines, defaultMaxEventLineBytes, parseEvent } from "./event-decoder.js";
import { type JournalEvent, type TaskData, canonical } from "./journal.js";
import { Verifier, readEventRecords, type Source } from "./verify.js";
import { viewerEventLimits } from "./view-parse.js";
type Point = {
  sequence: number;
  elapsedMs: number;
  offset: number;
  prefix: string;
  active: TaskData[];
  hash: string;
};
type Index = { stamp: string; points: Point[] };
async function stamp(path: string) {
  const s = await stat(path, { bigint: true });
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}
const checksum = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export async function buildIndex(path: string) {
  const state = new Verifier();
  const data: Index = { stamp: await stamp(path), points: [] };
  let hash = createHash("sha256");
  for await (const { text, offset } of scanLines(
    createReadStream(path),
    defaultMaxEventLineBytes,
  )) {
    const event: JournalEvent = JSON.parse(text);
    if (state.sequence % 1024 === 0) {
      const prior = data.points.at(-1);
      if (prior) prior.hash = hash.digest("hex");
      hash = createHash("sha256");
      data.points.push({
        sequence: event.sequence,
        elapsedMs: event.elapsedMs,
        offset,
        prefix: state.digest,
        active: state.checkpoint(),
        hash: "",
      });
    }
    hash.update(text).update("\n");
    state.apply(event, viewerEventLimits);
  }
  if (state.integrity !== "verified" || data.stamp !== (await stamp(path)))
    throw new Error("index requires stable verified input");
  data.points.at(-1)!.hash = hash.digest("hex");
  return { data, checksum: checksum(data) };
}
export interface Target {
  field: "sequence" | "elapsedMs";
  value: number;
}
async function cached(path: string, target: Target) {
  try {
    const { data, checksum: expected }: { data: Index; checksum: string } = JSON.parse(
      await readFile(path + ".laqu-index", "utf8"),
    );
    if (data.stamp !== (await stamp(path)) || checksum(data) !== expected) return;
    const i = data.points.findLastIndex((p) =>
      target.field === "sequence" ? p.sequence <= target.value : p.elapsedMs < target.value,
    );
    if (i > 0) return data.points.slice(i);
    return;
  } catch {
    return;
  }
}
async function* seek(path: string | undefined, input: Source, target: Target, limit: number) {
  const points =
    path && path !== "-" && limit === defaultMaxEventLineBytes
      ? await cached(path, target)
      : undefined;
  if (!points) {
    for await (const { event, projection } of readEventRecords(input, { maxLineBytes: limit }))
      if (event[target.field] >= target.value && projection) yield canonical(projection);
    return;
  }
  const first = points[0]!;
  const tasks = new Map(first.active.map((t) => [t.id, t]));
  let sequence = first.sequence;
  let hash = createHash("sha256");
  let i = 0;
  const stream = createReadStream(path!, { start: first.offset });
  for await (const { text } of scanLines(stream, limit)) {
    const e: JournalEvent = JSON.parse(text);
    if (e.sequence !== sequence++) throw new Error("index sequence mismatch");
    hash.update(text).update("\n");
    if (points[i + 1]?.sequence === sequence || e.type === "run.finished") {
      if (hash.digest("hex") !== points[i++]?.hash) throw new Error("index block mismatch");
      hash = createHash("sha256");
    }
    let payload: object | undefined;
    if (e.type === "task.started") {
      tasks.set(e.task.id, e.task);
      payload = { type: "task", task: e.task };
    }
    if (e.type === "task.updated") {
      const task = { ...tasks.get(e.id)!, ...e.changes };
      for (const k of e.removed) Reflect.deleteProperty(task, k);
      tasks.set(e.id, task);
      payload = { type: "task", task };
    }
    if (e.type === "task.finished") {
      tasks.delete(e.task.id);
      payload = { type: "task", task: e.task };
    }
    if (e.type === "log.recorded") payload = { type: "log", message: e.message };
    if (e.type === "run.finished") payload = { type: "summary", tasks: e.tasks };
    if (payload && e[target.field] >= target.value)
      yield canonical(
        parseEvent(
          JSON.stringify({ schema: e.schema, version: 1, createdAt: e.createdAt, ...payload }),
          viewerEventLimits,
        ),
      );
  }
  if (i !== points.length) throw new Error("truncated indexed input");
}
export function seekInput(
  path: string | undefined,
  input: Source,
  target: Target,
  limit = defaultMaxEventLineBytes,
) {
  return Readable.from(seek(path, input, target, limit));
}
