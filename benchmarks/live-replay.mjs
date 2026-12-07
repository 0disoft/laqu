import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(import.meta.url);
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const warmup = 30;
const samples = 100;
const recordsPerFrame = 32;
const workloads = [
  { tasks: 1_000, change: "visible" },
  { tasks: 10_000, change: "visible" },
  { tasks: 10_000, change: "hidden" },
  { tasks: 1_000, change: "topology" },
];

function taskRecord(id, status, advance, line) {
  const event = {
    schema: "laqu.event",
    version: 1,
    type: "task",
    createdAt: line,
    task: {
      id: `task-${id}`,
      status,
      title: `recorded task ${id}`,
      depth: 0,
      progress: { kind: "ratio", ratio: advance / 100, overrun: false },
      ownProgress: {
        kind: "determinate",
        current: advance,
        total: 100,
        ratio: advance / 100,
        overrun: false,
      },
    },
  };
  const text = JSON.stringify(event);
  return { event, line, bytes: Buffer.byteLength(text), text: `${text}\n` };
}

async function measure(directory, live, source, { tasks, change }) {
  const load = (name) => import(pathToFileURL(join(directory, name)).href);
  const { ViewState } = await load("view-state.js");
  const { readViewEventRecords } = await load("view-parse.js");
  const { AnsiLiveRenderer } = await load("renderer.js");
  const { compileTheme } = await load("theme.js");
  const state = new ViewState({ maxTasks: tasks, live });
  const renderer = new AnsiLiveRenderer(compileTheme({ useColor: false }), 90, 12);
  const fingerprint = createHash("sha256");
  const timing = [];
  const topology = change === "topology";
  for (let index = 0; index < tasks; index++) {
    state.applyRecord(taskRecord(index, topology ? "succeeded" : "running", 0, index + 1));
  }
  renderer.render(state.snapshot(live ? "live" : undefined));

  const input = Array.from({ length: warmup + samples }, (_, batch) => {
    return Array.from({ length: recordsPerFrame }, (_, index) => {
      const update = batch * recordsPerFrame + index;
      const id = topology ? tasks + update : change === "hidden" ? tasks - 1 : 0;
      return taskRecord(id, topology ? "succeeded" : "running", update % 101, tasks + update + 1);
    });
  });
  const batches =
    source === "ndjson"
      ? input.map((batch) => Buffer.from(batch.map(({ text }) => text).join("")))
      : input;
  let cpuMicros = 0;
  for (const [index, batch] of batches.entries()) {
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    if (source === "ndjson") {
      async function* bytes() {
        yield batch;
      }
      for await (const record of readViewEventRecords(bytes())) state.applyRecord(record);
    } else {
      for (const record of batch) state.applyRecord(record);
    }
    const snapshot = state.snapshot(live ? "live" : undefined);
    const frame = renderer.render(snapshot);
    const elapsed = performance.now() - start;
    const cpu = process.cpuUsage(cpuStart);
    if (index >= warmup) {
      timing.push(elapsed);
      cpuMicros += cpu.user + cpu.system;
    }
    fingerprint.update(JSON.stringify([frame, snapshot.summary]));
  }
  timing.sort((a, b) => a - b);
  return {
    p95Ms: timing[Math.ceil(samples * 0.95) - 1],
    measuredCpuMs: cpuMicros / 1000,
    peakRssKiB: process.resourceUsage().maxRSS,
    sha256: fingerprint.digest("hex"),
  };
}

if (process.argv[2] === "--worker") {
  const [, , , directory, mode, source, workload] = process.argv;
  process.stdout.write(
    JSON.stringify(await measure(directory, mode === "live", source, JSON.parse(workload))),
  );
} else {
  const baseline = process.argv[2] === undefined ? dist : resolve(process.argv[2]);
  function run(directory, mode, source, workload) {
    const result = spawnSync(
      process.execPath,
      [script, "--worker", directory, mode, source, JSON.stringify(workload)],
      { encoding: "utf8" },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const results = workloads.flatMap((workload) =>
    ["predecoded", "ndjson"].map((source) => {
      const full = run(baseline, "full", source, workload);
      const live = run(dist, "live", source, workload);
      assert.equal(full.sha256, live.sha256, JSON.stringify({ source, ...workload }));
      return { ...workload, source, full, live };
    }),
  );
  process.stdout.write(
    `${JSON.stringify({ node: process.version, platform: process.platform, warmup, samples, recordsPerFrame, results }, null, 2)}\n`,
  );
}
