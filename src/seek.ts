import { createHash } from "node:crypto";
import { open, stat, readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { scanLines, defaultMaxEventLineBytes, decodeEvent } from "./event-decoder.js";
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
const checksumText = (text: string) => createHash("sha256").update(text).digest("hex");
const checksum = (value: unknown) => checksumText(canonical(value));
export async function buildIndex(
  path: string,
  interval = 1024,
  maxBytes = Number.MAX_SAFE_INTEGER,
) {
  if (
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    throw new Error("invalid index limits");
  let used = 0;
  const state = new Verifier();
  const data: Index = { stamp: await stamp(path), points: [] };
  let hash = createHash("sha256");
  for await (const { text, offset } of scanLines(
    createReadStream(path),
    defaultMaxEventLineBytes,
  )) {
    const event: JournalEvent = JSON.parse(text);
    if (state.sequence % interval === 0) {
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
      used += Buffer.byteLength(canonical(data.points.at(-1)));
      if (used > maxBytes) throw new Error("index exceeds budget");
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
  end?: number;
  workflow?: string;
  step?: string;
  field: "sequence" | "elapsedMs";
  value: number;
}
type Directory = Omit<Point, "active"> & { start: number; size: number; digest: string };
export function indexLines(index: Awaited<ReturnType<typeof buildIndex>>, maxBytes: number) {
  let start = 0;
  const blocks: string[] = [];
  const points = index.data.points.map(({ active, ...p }) => {
    const block = canonical(active),
      size = Buffer.byteLength(block);
    blocks.push(block);
    const entry = { ...p, start, size, digest: checksum(active) };
    start += size;
    return entry;
  });
  const data = { stamp: index.data.stamp, points };
  const header = canonical({ data, checksum: checksum(data) });
  const length = Buffer.byteLength(header);
  if (start + length + 16 > maxBytes) throw new Error("index exceeds budget");
  return ["LQ2:" + String(length).padStart(12, "0"), header, ...blocks];
}
function locate(points: readonly Pick<Point, "sequence" | "elapsedMs">[], target: Target) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const p = points[mid]!;
    if (target.field === "sequence" ? p.sequence <= target.value : p.elapsedMs < target.value)
      lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
export interface SeekInfo {
  format: string;
  pages: number;
  offset: number;
  restored: number;
  reason: string | null;
}
async function cached(path: string, target: Target, info?: SeekInfo) {
  const name = path + ".laqu-index";
  try {
    const file = await open(name, "r");
    try {
      const size = (await file.stat()).size;
      async function read(pos: number, n: number) {
        if (!Number.isSafeInteger(n) || n < 0 || pos + n > size || n > 67108864)
          throw new Error("invalid cache range");
        const b = Buffer.alloc(n);
        if ((await file.read(b, 0, n, pos)).bytesRead !== n) throw new Error("short index");
        return b.toString();
      }
      const prefix = await read(0, 16);
      if (prefix.startsWith("LQ3:")) {
        const root = await directory(size, read);
        if (root.stamp !== (await stamp(path))) {
          if (info) info.reason = "stale";
          return;
        }
        const page = locate(root.pages, target);
        if (page < 0) {
          if (info) info.reason = "before-first-checkpoint";
          return;
        }
        const initial = root.pages[page]!;
        const points: Directory[] = JSON.parse(await read(initial.start, initial.size));
        if (checksum(points) !== initial.digest) return;
        if (info) info.pages++;
        const i = locate(points, target);
        if (i < 0) return;
        const first = points[i]!;
        const active: TaskData[] = JSON.parse(await read(first.start, first.size));
        if (checksum(active) !== first.digest) return;
        const remaining = root.pages.slice(page + 1);
        return { format: "LQ3", points: points.slice(i), active, remaining };
      }
      if (prefix.startsWith("LQ2:")) {
        const n = Number(prefix.slice(4));
        const {
          data,
          checksum: expected,
        }: { data: { stamp: string; points: Directory[] }; checksum: string } = JSON.parse(
          await read(16, n),
        );
        if (data.stamp !== (await stamp(path)) || checksum(data) !== expected) return;
        const i = locate(data.points, target);
        if (i < 0) return;
        const first = data.points[i]!;
        const active: TaskData[] = JSON.parse(await read(16 + n + first.start, first.size));
        if (checksum(active) !== first.digest) return;
        return { format: "LQ2", points: data.points.slice(i), active };
      }
      if (size > 67108864) return;
      const { data, checksum: expected }: { data: Index; checksum: string } = JSON.parse(
        await readFile(name, "utf8"),
      );
      if (data.stamp !== (await stamp(path)) || checksum(data) !== expected) return;
      const i = locate(data.points, target);
      return i >= 0
        ? { format: "legacy", points: data.points.slice(i), active: data.points[i]!.active }
        : undefined;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (info && error instanceof Error && "code" in error && error.code === "ENOENT")
      info.reason = "missing";
    return;
  }
}
async function loadPage(path: string, page: Page) {
  const file = await open(path + ".laqu-index", "r");
  try {
    if (!Number.isSafeInteger(page.size) || page.size < 1 || page.size > 67108864)
      throw new Error("invalid page size");
    const buffer = Buffer.alloc(page.size);
    if ((await file.read(buffer, 0, page.size, page.start)).bytesRead !== page.size)
      throw new Error("short index");
    const entries: Directory[] = JSON.parse(buffer.toString());
    if (checksum(entries) !== page.digest || entries[0]?.sequence !== page.sequence)
      throw new Error("invalid directory page");
    return entries;
  } finally {
    await file.close();
  }
}
async function* seek(
  path: string | undefined,
  input: Source,
  target: Target,
  limit: number,
  info?: SeekInfo,
) {
  if (info)
    info.reason =
      !path || path === "-"
        ? "stdin"
        : limit !== defaultMaxEventLineBytes
          ? "custom-limit"
          : "invalid-cache";
  const cache =
    path && path !== "-" && limit === defaultMaxEventLineBytes
      ? await cached(path, target, info)
      : undefined;
  const shown = new Set<string>();
  const parents = new Map<string, TaskData>();
  const partial =
    target.end !== undefined || target.workflow !== undefined || target.step !== undefined;
  function* select(event: JournalEvent, projection: import("./events.js").LaquEvent | undefined) {
    if (!projection) return;
    if (!partial) {
      if (event[target.field] >= target.value) yield canonical(projection);
      return;
    }
    if (projection.type === "summary") return;
    const filtered = target.workflow !== undefined || target.step !== undefined;
    if (projection.type === "task") {
      const t = projection.task;
      if (event.type === "task.finished") {
        parents.delete(t.id);
        shown.delete(t.id);
      } else parents.set(t.id, t);
      if (event[target.field] < target.value) return;
      if (
        filtered &&
        (!t.workflowStep ||
          (target.workflow !== undefined && t.workflowStep.workflowKey !== target.workflow) ||
          (target.step !== undefined && t.workflowStep.stepId !== target.step))
      )
        return;
      const ancestors = [];
      let parent = t.parentId;
      const visited = new Set<string>();
      while (parent && !shown.has(parent) && !visited.has(parent)) {
        visited.add(parent);
        const ancestor = parents.get(parent);
        if (!ancestor) break;
        ancestors.push(ancestor);
        parent = ancestor.parentId;
      }
      for (const task of ancestors.reverse()) {
        shown.add(task.id);
        yield canonical({ ...projection, task });
      }
      if (event.type !== "task.finished") shown.add(t.id);
      yield canonical(projection);
    } else if (!filtered && event[target.field] >= target.value) yield canonical(projection);
  }
  if (!cache) {
    for await (const { event, projection } of readEventRecords(input, { maxLineBytes: limit })) {
      if (target.end !== undefined && event[target.field] > target.end) return;
      yield* select(event, projection);
    }
    return;
  }
  const { active } = cache;
  let points = cache.points;
  const pages = "remaining" in cache ? cache.remaining : undefined;
  let pageIndex = 0;
  if (info)
    Object.assign(info, {
      format: cache.format,
      offset: points[0]!.offset,
      restored: active.length,
      reason: null,
    });
  const first = points[0]!;
  for (const t of active) parents.set(t.id, t);
  const tasks = new Map(active.map((t) => [t.id, t]));
  let sequence = first.sequence;
  let hash = createHash("sha256");
  let i = 0;
  const stream = createReadStream(path!, { start: first.offset });
  for await (const { text } of scanLines(stream, limit)) {
    const e: JournalEvent = JSON.parse(text);
    if (e.sequence !== sequence++) throw new Error("index sequence mismatch");
    hash.update(text).update("\n");
    const boundary =
      (points[i + 1]?.sequence ?? pages?.[pageIndex]?.sequence) === sequence ||
      e.type === "run.finished";
    if (boundary) {
      if (hash.digest("hex") !== points[i++]?.hash) throw new Error("index block mismatch");
      hash = createHash("sha256");
    }
    if (target.end !== undefined && e[target.field] > target.end && boundary) return;
    if (target.end !== undefined && e[target.field] > target.end) continue;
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
    if (payload)
      yield* select(
        e,
        decodeEvent(
          { schema: e.schema, version: 1, createdAt: e.createdAt, ...payload },
          viewerEventLimits,
        ),
      );
    const nextPage = pages?.[pageIndex];
    if (i === points.length && nextPage) {
      if (target.end !== undefined && nextPage[target.field] > target.end) return;
      points.length = 0;
      points = await loadPage(path!, nextPage);
      pageIndex++;
      i = 0;
      if (info) info.pages++;
    }
  }
  if (i !== points.length || pageIndex !== (pages?.length ?? 0))
    throw new Error("truncated indexed input");
}
export function seekInput(
  path: string | undefined,
  input: Source,
  target: Target,
  limit = defaultMaxEventLineBytes,
  info?: SeekInfo,
) {
  return Readable.from(seek(path, input, target, limit, info));
}

import { publish, save, rollbackFile } from "./artifacts.js";
import { rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
type Page = { sequence: number; elapsedMs: number; start: number; size: number; digest: string };
type Root = { stamp: string; interval: number; checkpoints: number; pages: Page[] };
async function directory(size: number, read: (offset: number, n: number) => Promise<string>) {
  const n = Number(await read(size - 12, 12));
  const { data, hash }: { data: Root; hash: string } = JSON.parse(await read(size - 12 - n, n));
  if (checksum(data) !== hash) throw new Error("invalid index directory");
  return data;
}
export async function inspectIndex(path: string) {
  const name = path + ".laqu-index";
  const file = await open(name, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (!file) return { status: "missing" };
  try {
    const size = (await file.stat()).size;
    const readBytes = async (start: number, n: number) => {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(n) ||
        n < 0 ||
        n > 67108864 ||
        start < 0 ||
        start + n > size
      )
        throw new Error("invalid index range");
      const b = Buffer.alloc(n);
      if ((await file.read(b, 0, n, start)).bytesRead !== n) throw new Error("short read");
      return b;
    };
    const read = async (start: number, n: number) => (await readBytes(start, n)).toString();
    const magic = await read(0, 4);
    if (magic !== "LQ3:") {
      if (magic === "LQ2:" || magic.startsWith("{")) {
        const valid = await cached(path, { field: "sequence", value: Number.MAX_SAFE_INTEGER });
        return { status: valid ? "valid" : "legacy-or-stale", format: "legacy", size };
      }
      return { status: "unknown" };
    }
    const root = await directory(size, read);
    const meta = {
      size,
      format: "LQ3",
      checkpoints: root.checkpoints,
      interval: root.interval,
      pages: root.pages.length,
      sourceBytes: (await stat(path)).size,
    };
    if (root.stamp !== (await stamp(path))) return { ...meta, status: "stale" };
    for (const page of root.pages) {
      const entries: Directory[] = JSON.parse(await read(page.start, page.size));
      if (checksum(entries) !== page.digest) throw new Error("invalid directory page");
      for (let i = 0; i < entries.length;) {
        const first = entries[i]!;
        let end = i + 1;
        let length = first.size;
        while (end < entries.length) {
          const next = entries[end]!;
          if (
            next.start !== first.start + length ||
            !Number.isSafeInteger(next.size) ||
            next.size < 0 ||
            length + next.size > 262144
          )
            break;
          length += next.size;
          end++;
        }
        const bytes = await readBytes(first.start, length);
        for (; i < end; i++) {
          const entry = entries[i]!;
          const offset = entry.start - first.start;
          const text = bytes.toString("utf8", offset, offset + entry.size);
          if (checksum(JSON.parse(text)) !== entry.digest) throw new Error("invalid checkpoint");
        }
      }
    }
    return { ...meta, status: "valid" };
  } catch {
    return { status: "invalid" };
  } finally {
    await file.close();
  }
}
export async function writeIndex(
  path: string,
  interval: number,
  budget: number,
  rebuild = false,
  signal?: AbortSignal,
) {
  if (
    !Number.isSafeInteger(interval) ||
    interval < 1 ||
    !Number.isSafeInteger(budget) ||
    budget < 1
  )
    throw new Error("invalid index limits");
  const root: Root = { stamp: await stamp(path), interval, checkpoints: 0, pages: [] };
  const name = path + ".laqu-index";
  async function* lines() {
    const state = new Verifier();
    let offsetBytes = 0;
    function block(data: string) {
      offsetBytes += Buffer.byteLength(data);
      if (offsetBytes > budget) throw new Error("index exceeds budget");
      return data;
    }
    let batch = block("LQ3:000000000000");
    let pending: Directory | undefined,
      hash = createHash("sha256");
    const entries: Directory[] = [];
    function page() {
      const first = entries[0]!,
        text = canonical(entries);
      root.pages.push({
        sequence: first.sequence,
        elapsedMs: first.elapsedMs,
        start: offsetBytes,
        size: Buffer.byteLength(text),
        digest: checksumText(text),
      });
      entries.length = 0;
      return block(text);
    }
    for await (const { text, offset } of scanLines(
      createReadStream(path, signal ? { signal } : {}),
      defaultMaxEventLineBytes,
    )) {
      const event: JournalEvent = JSON.parse(text);
      if (state.sequence % interval === 0) {
        if (pending) {
          pending.hash = hash.digest("hex");
          entries.push(pending);
          if (entries.length === 128) {
            yield batch + page();
            batch = "";
          }
          hash = createHash("sha256");
        }
        const active = state.checkpoint(),
          data = canonical(active);
        pending = {
          sequence: event.sequence,
          elapsedMs: event.elapsedMs,
          offset,
          prefix: state.digest,
          hash: "",
          start: offsetBytes,
          size: Buffer.byteLength(data),
          digest: checksumText(data),
        };
        if (pending.size > 67108864) throw new Error("checkpoint too large");
        root.checkpoints++;
        batch += block(data);
        if (batch.length >= 65536) {
          yield batch;
          batch = "";
        }
      }
      hash.update(text).update("\n");
      state.apply(event, viewerEventLimits, "native");
    }
    if (!pending || state.integrity !== "verified" || root.stamp !== (await stamp(path)))
      throw new Error("index requires stable verified input");
    pending.hash = hash.digest("hex");
    entries.push(pending);
    yield batch + page();
    const footer = canonical({ data: root, hash: checksum(root) });
    yield block(footer + String(Buffer.byteLength(footer)).padStart(12, "0"));
  }
  if (!rebuild) await publish(name, lines(), true, signal);
  else {
    const current = await inspectIndex(path);
    if (current.status === "missing") await publish(name, lines(), true, signal);
    else {
      if (!("format" in current) || current.status === "legacy-or-stale")
        throw new Error("unrecognized index, refusing replacement");
      const temp = name + "." + randomUUID() + ".tmp";
      await save(temp, lines(), signal);
      try {
        signal?.throwIfAborted();
        await rename(temp, name);
      } catch (error) {
        return rollbackFile(temp, error);
      }
    }
  }
  return { checkpoints: root.checkpoints };
}
