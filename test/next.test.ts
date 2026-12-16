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
