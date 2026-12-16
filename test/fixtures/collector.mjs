import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { createTestRecording, createTestClock } from "../../dist/testing-entry.js";
import { exportTraceBatches } from "../../dist/export-entry.js";
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 60000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const config = JSON.stringify({
  receivers: { otlp: { protocols: { http: { endpoint: "0.0.0.0:4318" } } } },
  exporters: { debug: { verbosity: "detailed" } },
  service: {
    pipelines: { traces: { receivers: ["otlp"], exporters: ["debug"] } },
    telemetry: { logs: { output_paths: ["stdout"] } },
  },
});
const id = docker(
  "run",
  "--rm",
  "-d",
  "-p",
  "127.0.0.1::4318",
  "-e",
  "CFG=" + config,
  "otel/opentelemetry-collector:0.130.0",
  "--config=env:CFG",
);
try {
  const address = docker("port", id, "4318/tcp");
  assert.match(address, /^127\.0\.0\.1:\d+$/u);
  const t = createTestRecording({ clock: createTestClock(Date.now()) });
  await t.runtime.workflow(
    ["a", "b"].map((id, i) => ({
      id,
      title: "hidden-title",
      dependsOn: i ? ["a"] : [],
      task() {
        t.clock.advance(10);
      },
    })),
    { recordingKey: "demo" },
  );
  await t.close();
  const spans = [];
  for await (const batch of exportTraceBatches(Readable.from([t.stderr.text()]), { maxSpans: 2 })) {
    spans.push(...batch.resourceSpans[0].scopeSpans[0].spans);
    let response;
    for (let retry = 0; retry < 20 && !response; retry++) {
      try {
        response = await fetch("http://" + address + "/v1/traces", {
          method: "POST",
          body: JSON.stringify(batch),
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(3000),
        });
      } catch (error) {
        if (retry === 19) throw error;
        await delay(200);
      }
    }
    assert.equal(response.status, 200);
    assert.equal(Number((await response.json()).partialSuccess?.rejectedSpans ?? 0), 0);
  }
  assert.equal(spans.length, 6);
  assert.equal(spans.filter((s) => s.links?.length).length, 1);
  assert.ok(spans.every((s) => !s.parentSpanId || spans.some((p) => p.spanId === s.parentSpanId)));
  assert.ok(
    spans.every(
      (s) => BigInt(s.endTimeUnixNano) >= BigInt(s.startTimeUnixNano) && s.status.code === 1,
    ),
  );
  await delay(500);
  const logs = docker("logs", id);
  for (const span of spans) assert.ok(logs.includes(span.spanId));
  assert.doesNotMatch(logs, /hidden-title/u);
  console.log("Collector accepted and emitted all 6 spans");
} finally {
  docker("stop", "-t", "2", id);
}
