import { randomUUID } from "node:crypto";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
export type Chunks = AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>;
export class ArtifactCleanupError extends AggregateError {
  constructor(primary: unknown, cleanup: unknown) {
    const describe = (error: unknown) =>
      error instanceof Error ? error.message : "unknown failure";
    super([primary, cleanup], describe(primary) + "; cleanup failed: " + describe(cleanup), {
      cause: primary,
    });
  }
}
async function failAfterCleanup(error: unknown, cleanup: () => Promise<void>): Promise<never> {
  try {
    await cleanup();
  } catch (secondary) {
    throw new ArtifactCleanupError(error, secondary);
  }
  throw error;
}
export function rollbackFile(path: string, error: unknown) {
  return failAfterCleanup(error, () => unlink(path));
}
async function withCleanup<T>(run: () => Promise<T>, cleanup: () => Promise<void>) {
  let result: T;
  try {
    result = await run();
  } catch (error) {
    return failAfterCleanup(error, cleanup);
  }
  await cleanup();
  return result;
}

export async function exclusive<T>(
  path: string,
  run: (file: FileHandle) => Promise<T>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = await open(path, "wx", 0o600);
  try {
    const result = await withCleanup(
      () => {
        signal?.throwIfAborted();
        return run(file);
      },
      () => file.close(),
    );
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    return rollbackFile(path, error);
  }
}
export function save(path: string, lines: Chunks, signal?: AbortSignal) {
  return exclusive(
    path,
    async (file) => {
      for await (const line of lines) {
        signal?.throwIfAborted();
        await file.writeFile(line);
      }
    },
    signal,
  );
}
export async function publish(path: string, lines: Chunks, copy = false, signal?: AbortSignal) {
  const temp = path + "." + randomUUID() + ".tmp";
  await save(temp, lines, signal);
  await withCleanup(
    async () => {
      signal?.throwIfAborted();
      if (copy)
        await exclusive(
          path,
          (file) => file.writeFile(createReadStream(temp, signal ? { signal } : {})),
          signal,
        );
      else await link(temp, path);
    },
    () => unlink(temp),
  );
}
export async function withSpool(
  source: Chunks,
  maxBytes: number,
  run: (path: string) => Promise<void>,
  signal?: AbortSignal,
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("invalid spool budget");
  const path = join(tmpdir(), "laqu-" + randomUUID() + ".ndjson");
  await exclusive(
    path,
    async (file) => {
      let size = 0;
      for await (const chunk of source) {
        signal?.throwIfAborted();
        size += Buffer.byteLength(chunk);
        if (size > maxBytes) throw new Error("spool limit exceeded");
        await file.writeFile(chunk);
      }
    },
    signal,
  );
  await withCleanup(
    async () => {
      signal?.throwIfAborted();
      await run(path);
    },
    () => unlink(path),
  );
}
