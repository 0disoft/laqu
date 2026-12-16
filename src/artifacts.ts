import { randomUUID } from "node:crypto";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
export type Chunks = AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>;
export async function exclusive<T>(path: string, run: (file: FileHandle) => Promise<T>) {
  const file = await open(path, "wx", 0o600);
  try {
    try {
      return await run(file);
    } finally {
      await file.close();
    }
  } catch (error) {
    await unlink(path);
    throw error;
  }
}
export function save(path: string, lines: Chunks) {
  return exclusive(path, async (file) => {
    for await (const line of lines) await file.writeFile(line);
  });
}
export async function publish(path: string, lines: Chunks, copy = false) {
  const temp = path + "." + randomUUID() + ".tmp";
  await save(temp, lines);
  try {
    if (copy) await exclusive(path, (file) => file.writeFile(createReadStream(temp)));
    else await link(temp, path);
  } finally {
    await unlink(temp);
  }
}
export async function withSpool(
  source: Chunks,
  maxBytes: number,
  run: (path: string) => Promise<void>,
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("invalid spool budget");
  const path = join(tmpdir(), "laqu-" + randomUUID() + ".ndjson");
  await exclusive(path, async (file) => {
    let size = 0;
    for await (const chunk of source) {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) throw new Error("spool limit exceeded");
      await file.writeFile(chunk);
    }
  });
  try {
    await run(path);
  } finally {
    await unlink(path);
  }
}
