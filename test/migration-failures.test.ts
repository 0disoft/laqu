import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { journalCommand } from "../src/journal-cli.js";
import { createTestRecording } from "../src/testing-entry.js";

function io(signal: AbortSignal) {
  const stdout: string[] = [],
    stderr: string[] = [];
  return {
    signal,
    env: {},
    stdin: Readable.from([]),
    stdout: {
      write(s: string) {
        stdout.push(s);
        return true;
      },
    },
    stderr: {
      write(s: string) {
        stderr.push(s);
        return true;
      },
    },
    output: () => stdout.join(""),
    errors: () => stderr.join(""),
  };
}

test("both recording migrations remove partial files when cancelled during a write", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "laqu-convert-"));
  const input = join(dir, "input.ndjson"),
    output = join(dir, "out");
  const open = fs.open;
  let controller = new AbortController();
  const stub = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[0] === output) {
      const write = file.writeFile.bind(file);
      t.mock.method(file, "writeFile", async (...parts: Parameters<typeof write>) => {
        await write(...parts);
        controller.abort();
      });
    }
    return file;
  });
  syncBuiltinESMExports();
  try {
    const recording = createTestRecording();
    recording.runtime.log("item");
    await recording.close();
    const legacy = JSON.stringify({
      schema: "laqu.event",
      version: 1,
      type: "log",
      message: "item",
      createdAt: 0,
    });
    for (const reverse of [false, true]) {
      controller = new AbortController();
      const text = reverse ? recording.stderr.text() : legacy;
      await fs.writeFile(input, text);
      const streams = io(controller.signal);
      const result = await journalCommand(
        ["migrate", "recording", input, "--output", output, ...(reverse ? ["--to-v1"] : [])],
        streams,
      );
      assert.ok(controller.signal.aborted);
      assert.equal(result, 130);
      assert.deepEqual(await fs.readdir(dir), ["input.ndjson"]);
      assert.equal(await fs.readFile(input, "utf8"), text);
    }
  } finally {
    stub.mock.restore();
    syncBuiltinESMExports();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
