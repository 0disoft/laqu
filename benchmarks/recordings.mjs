import { createLaqu } from "../dist/index.js";
import { createLaqu as legacy } from "../dist/compat.js";
import { Writable } from "node:stream";
async function measure(factory, mode, n) {
  global.gc?.();
  let bytes = 0;
  const stderr =
    mode === "slow"
      ? new Writable({
          highWaterMark: 1,
          write(b, _, done) {
            bytes += b.length;
            setTimeout(done, 2);
          },
        })
      : {
          write(s) {
            bytes += Buffer.byteLength(s);
            return true;
          },
        };
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const runtime = factory({ format: "ndjson", stderr, env: {} });
  const task =
    mode === "progress" || mode === "nested"
      ? runtime.createTask("parent", { total: n })
      : undefined;
  let maxFlushMs = 0;
  for (let i = 0; i < n; i++) {
    if (mode === "progress") task.advance(1);
    else if (mode === "nested") task.child("child").succeed();
    else runtime.log("event " + i);
    if (i % 512 === 511) {
      const now = performance.now();
      await runtime.flush();
      maxFlushMs = Math.max(maxFlushMs, performance.now() - now);
    }
  }
  task?.succeed();
  await runtime.close();
  const ms = performance.now() - start;
  return {
    ms: Math.round(ms),
    opsPerSecond: Math.round((n * 1000) / ms),
    heapDelta: process.memoryUsage().heapUsed - before,
    bytes,
    maxFlushMs,
  };
}
for (const mode of ["logs", "progress", "nested", "slow"]) {
  for (const fn of [legacy, createLaqu]) {
    await measure(fn, mode, 1000);
    const runs = [];
    for (let i = 0; i < 3; i++)
      runs.push(await measure(fn, mode, mode === "nested" ? 2000 : 30000));
    console.log(JSON.stringify({ mode, schema: fn === legacy ? 1 : 2, runs }));
  }
}
