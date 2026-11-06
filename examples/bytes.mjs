import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createLaqu } from "../dist/index.js";

const progress = createLaqu({ timing: true });
try {
  let bytes = 0;
  const chunks = Array.from({ length: 4 }, () => Buffer.alloc(1_000_000));
  await pipeline(
    Readable.from(chunks),
    progress.meter(progress.createTask("Copy bytes", { unit: "bytes", total: 4_000_000 })),
    new Writable({
      write(chunk, _encoding, callback) {
        bytes += chunk.length;
        callback();
      },
    }),
  );
  process.stdout.write(`${JSON.stringify({ bytes })}\n`);
} finally {
  await progress.close();
}
