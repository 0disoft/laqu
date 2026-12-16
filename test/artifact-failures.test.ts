import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestRecording } from "../src/testing-entry.js";
import { writeIndex } from "../src/seek.js";
import { publish } from "../src/artifacts.js";

test("cancellation during file close rolls back unpublished copies, links and index replacements", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "laqu-cancel-"));
  const input = join(dir, "run"),
    output = join(dir, "out"),
    side = input + ".laqu-index";
  const open = fs.open;
  let controller = new AbortController();
  let stage: "temp" | "copy" = "temp";
  const stub = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (
      args[1] === "wx" &&
      (stage === "temp" ? String(args[0]).endsWith(".tmp") : args[0] === output)
    ) {
      const close = file.close.bind(file);
      t.mock.method(file, "close", async () => {
        await close();
        controller.abort();
      });
    }
    return file;
  });
  try {
    const record = createTestRecording();
    record.runtime.log("item");
    await record.close();
    await fs.writeFile(input, record.stderr.text());
    await writeIndex(input, 1, 1000000);
    const before = await fs.readFile(side);
    syncBuiltinESMExports();
    await assert.rejects(writeIndex(input, 2, 1000000, true, controller.signal), {
      name: "AbortError",
    });
    assert.deepEqual(await fs.readFile(side), before);
    for (const copy of [false, true]) {
      for (stage of copy ? (["temp", "copy"] as const) : (["temp"] as const)) {
        controller = new AbortController();
        await assert.rejects(publish(output, ["data"], copy, controller.signal), {
          name: "AbortError",
        });
        assert.deepEqual((await fs.readdir(dir)).sort(), ["run", "run.laqu-index"]);
      }
    }
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
