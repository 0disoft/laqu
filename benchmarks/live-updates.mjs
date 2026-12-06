import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { setCompletedProgress } from "../dist/progress.js";
import { AnsiLiveRenderer } from "../dist/renderer.js";
import { TaskStore } from "../dist/task-store.js";
import { compileTheme } from "../dist/theme.js";

const warmup = 80;
const samples = 240;
const columns = 80;
const maxRows = 10;
const theme = compileTheme({ useColor: false });
const workloads = [
  { roots: 10, children: 0, changed: 0 },
  { roots: 10_000, children: 0, changed: 0 },
  { roots: 10_000, children: 0, changed: 9_999 },
  { roots: 100, children: 100, changed: 1 },
  { roots: 1, children: 9_999, changed: 1 },
];

function measure(workload, mode) {
  const store = new TaskStore();
  const taskIds = [];
  for (let index = 0; index < workload.roots; index++) {
    const root = store.createTask(`root ${index}`, { total: 100 });
    taskIds.push(root);
    for (let child = 0; child < workload.children; child++) {
      taskIds.push(store.createTask(`child ${index}/${child}`, { total: 100 }, root));
    }
  }
  const renderer = new AnsiLiveRenderer(theme, columns, maxRows);
  const fingerprint = createHash("sha256");
  const measured = [];
  renderer.render(store.snapshot(mode));
  for (let index = 0; index < warmup + samples; index++) {
    const id = taskIds[workload.changed];
    const start = performance.now();
    store.update(id, { progress: setCompletedProgress(index % 101, store.getProgress(id)) });
    const frame = renderer.render(store.snapshot(mode));
    const duration = performance.now() - start;
    if (frame.kind !== "live") throw new Error("Expected a live frame");
    if (index >= warmup) measured.push(duration);
    fingerprint.update(JSON.stringify(frame.lines));
  }
  measured.sort((left, right) => left - right);
  return {
    p50Ms: measured[Math.ceil(samples * 0.5) - 1],
    p95Ms: measured[Math.ceil(samples * 0.95) - 1],
    sha256: fingerprint.digest("hex"),
  };
}

const results = workloads.map((workload) => {
  const full = measure(workload, false);
  const incremental = measure(workload, "live");
  if (full.sha256 !== incremental.sha256) throw new Error("Live frames differ from full snapshots");
  return { ...workload, full, incremental };
});
process.stdout.write(
  `${JSON.stringify({ node: process.version, platform: process.platform, warmup, samples, columns, maxRows, results }, null, 2)}\n`,
);
