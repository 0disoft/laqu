import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTestRecording } from "../src/testing-entry.js";
import * as api from "../src/events-entry.js";
const source = (text: string) => Readable.from([text]);
async function sample(ms = 10, runId = "r") {
  const t = createTestRecording({
    recordingManifest: { runId, producerId: "p", producers: ["p"] },
  });
  for (const invocationKey of ["linux", "win"])
    await t.runtime.workflow(
      ["build", "test"].map((id) => ({
        id,
        title: id,
        task() {
          t.clock.advance(id === "build" ? ms : 5);
        },
      })),
      { recordingKey: "ci", invocationKey },
    );
  await t.close();
  return t.stderr.text();
}
function cli(args: string[], input = "", status = 0) {
  const r = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
    { input, encoding: "utf8" },
  );
  assert.equal(r.status, status, r.stderr);
  return r.stdout;
}
test("report details distinguish invocation keys", async () => {
  const report = await api.analyzeRecordingSuite({
    baseline: source(await sample()),
    candidate: source(await sample(20)),
    include: ["comparison"],
  });
  const text = api.formatRecordingSuite(report, "text", "full");
  assert.match(text, /ci \/ linux \/ build/);
  assert.match(text, /ci \/ win \/ test/);
  assert.match(cli(["report", "--help"]), /--include/);
  cli(["report", "a", "b", "--include", "bad"], "", 2);
});
test("combined analysis reads once and matches independent calculations", async () => {
  const text = await sample();
  let reads = 0;
  const r = await api.analyzeRecording(
    {
      async *[Symbol.asyncIterator]() {
        assert.equal(++reads, 1);
        yield text;
      },
    },
    { concurrency: [1, 2] },
  );
  assert.equal(reads, 1);
  assert.deepEqual(r.criticalPath, await api.criticalPaths(source(text)));
  assert.deepEqual(r.retryCost, await api.retryCost(source(text)));
  assert.deepEqual(r.simulation, await api.simulateConcurrency(source(text), [1, 2]));
  assert.equal(r.parallelism?.length, 2);
  const result = JSON.parse(cli(["analyze", "-", "--include", "retry-cost,coverage"], text));
  assert.equal(result.coverage.observed, 4);
  assert.ok(!("criticalPath" in result));
});
