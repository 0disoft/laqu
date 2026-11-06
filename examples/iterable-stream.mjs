import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createLaqu } from "../dist/index.js";

const progress = createLaqu();
try {
  const results = [];
  for await (const item of progress.iterate(["one", "two", "three"], { title: "Process items" })) {
    results.push(item.toUpperCase());
  }

  const chunks = [Buffer.from("hello "), Buffer.from("world")];
  const received = [];
  await pipeline(
    Readable.from(chunks),
    progress.meter(progress.createTask("Copy bytes", { total: 11 })),
    new Writable({
      write(chunk, _encoding, callback) {
        received.push(chunk);
        callback();
      },
    }),
  );
  process.stdout.write(
    `${JSON.stringify({ results, copied: Buffer.concat(received).toString() })}\n`,
  );
} finally {
  await progress.close();
}
