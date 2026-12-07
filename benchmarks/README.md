# Local performance baseline

Run `bun run bench:quick` after installing the project's development dependencies. In the shared
workspace, use the configured `laqu_bench_quick` mustflow intent. The command builds the current
source and prints one JSON report; it is not part of CI or a release gate.

The report records three raw samples for 10, 1,000, and 10,000 running tasks, with an 80-column,
10-row live renderer after one small warmup. It also measures a 1,000-level tree and 50 short tasks
on a status stream whose write callbacks are delayed by 2 ms. Timings use a monotonic clock in
milliseconds. Heap numbers are raw `heapUsed` readings after forced garbage collection; they vary
between samples and must not be treated as exact bytes retained by tasks. `frameBytes` counts
only rendered live lines; `peakWritableBytes` is Node's stream buffer, not laqu's internal queue.

Compare runs only on the same Node version, machine, and workload. Keep the raw samples: a single
local run cannot establish a regression or a release budget. The script emits no environment values,
repository paths, or task source text.

## Live updates to an existing task tree

Run `bun run build` and `node benchmarks/live-updates.mjs`. The benchmark compares the full-snapshot
renderer path with the runtime's incremental path at 80 columns and 10 rows. Each sample changes
one task and times the change, snapshot, and frame rendering. It reports p50 and p95 after a warmup
and checks that both paths produce identical frame text. It covers one small list, visible and
hidden updates in a large flat list, and visible updates with narrow and wide parent groups.
Initial rendering, tree membership changes, timing ticks, and terminal writes are outside this
measurement.

On Windows / Node.js 26.13.1, the following p95 values are medians across three runs of 240
samples per path. Every workload produced identical frame text on both paths.

| Workload                                               | Full snapshot p95 (ms) | Incremental p95 (ms) |
| ------------------------------------------------------ | ---------------------: | -------------------: |
| 10 root tasks, one visible update                      |                   6.09 |                 5.74 |
| 10,000 root tasks, one visible update                  |                  14.49 |                 3.64 |
| 10,000 root tasks, one hidden update                   |                   7.85 |                0.011 |
| 100 parents with 100 children each, one visible update |                   9.60 |                 3.63 |
| One parent with 9,999 children, one visible update     |                   7.18 |                 4.72 |

## Live replay of NDJSON recordings

Run `bun run build` and `node benchmarks/live-replay.mjs`. Pass the path to a baseline build's
`dist` directory to compare against the original full-snapshot replay. Without it, the benchmark
uses the current full-snapshot path as a reference. Each path runs in a separate Node process.
Use builds with the same package version when comparing their on-screen version headings.

The benchmark measures 32-record frames for 1,000 and 10,000 retained tasks, including visible and
hidden updates and 1,000-row task-tree changes. Predecoded samples time record application,
snapshot construction, and rendering. NDJSON samples also include decoding of UTF-8 input.
The report includes p95 frame time, sampled CPU time, and whole-process peak RSS, and verifies
identical screen text, scrollback, and summary counts. Task setup and warmup are outside the sampled
times but contribute to peak RSS. Disk and terminal writes are outside the benchmark.

## NDJSON task retention

Run `bun run build` and `node benchmarks/recording-retention.mjs`. To compare with the
previous implementation, pass the path to a pre-v2.7 compiled `view-state.js` from a copy of
the checkout that includes `ViewState.inspect()`. The script applies 100,000 predecoded
task records with a 10,000-task cap and reports three p95 samples after filling the cap.
It verifies byte-identical inspection reports when a baseline is supplied. The timings cover
record application and eviction. Decoding, report serialization, terminal rendering and
file I/O are outside the timed interval.

On Windows with Node.js 26.13.1, the median p95 across three runs went from 1.4357 ms
to 0.0011 ms per record after the cap was filled. Baseline samples were
`[1.4357, 1.2660, 2.3116]` ms, and indexed samples were `[0.0011, 0.0009, 0.0018]` ms.
All three comparisons produced identical report bytes.

## Long diagnostic wrapping

Run `bun run build` followed by `node benchmarks/wrap-width.mjs`. Each of three fresh Node
processes warms up, creates 150,000 repetitions of `👩‍💻e\u0301` (300,000 graphemes), forces GC,
and wraps the text to 80 columns. The script records elapsed time and process peak RSS before
validating every line's width, complete text preservation, and the SHA-256 of the wrapped output.
Peak RSS includes the runtime, input, output, and temporary allocations; it is not the size of
the grapheme array alone. The benchmark is local and is not a CI timing gate.

On Windows / Node.js 24.18.0, measured on 2026-10-25:

| Implementation                   | Median time (ms) | Median process peak RSS (bytes) |
| -------------------------------- | ---------------: | ------------------------------: |
| Eager grapheme array (`f9725b5`) |         651.8792 |                       131444736 |
| Incremental grapheme iterator    |         478.5590 |                       113463296 |

Raw eager samples: time `[754.6397, 651.8792, 580.6122]` ms; peak RSS
`[133369856, 119824384, 131444736]` bytes. Raw incremental samples: time
`[478.5590, 574.1463, 376.1135]` ms; peak RSS `[113364992, 114642944, 113463296]` bytes.
All six outputs contained 5,661 lines with SHA-256
`ca2fc41ac0db6ae69cc996f03901c42a1c2078d398c5005037cdfd7c50e731d5`.

The removed intermediate array stored one entry for every grapheme: O(G) temporary entries
become zero. Input and returned lines still require O(N) space, and wrapping still takes O(N)
time for this corpus. Local medians are workload evidence rather than cross-platform guarantees.

## Silent scoped tasks

Run `bun run build` followed by `node benchmarks/silent-tasks.mjs`. Each policy gets three fresh
processes, a 20-task warmup, and 3,000 sequential scoped callbacks with the default 1,000-terminal-task
retention limit. The script verifies return-value sum `4498500` and zero writes. Its constant-time
snapshot instrumentation counts snapshot calls and returned root task objects in this flat workload;
it does not traverse the task tree or change retention.

On Windows / Node.js 24.18.0, measured on 2026-10-25:

| Policy   | Baseline median (ms) | Optimized median (ms) | Snapshot calls before → after | Task snapshot objects before → after |
| -------- | -------------------: | --------------------: | ----------------------------: | -----------------------------------: |
| `silent` |             794.0011 |               34.7989 |                      3002 → 1 |                       2502500 → 1000 |
| `never`  |            1275.7118 |               33.8337 |                      3002 → 1 |                       2502500 → 1000 |

Baseline commit: `39514df`. Raw times for `silent`: baseline `[794.0011, 792.4640, 879.4341]`,
optimized `[38.4925, 34.7989, 30.8823]` ms. Raw times for `never`: baseline
`[1159.1764, 1275.7118, 1321.7527]`, optimized `[33.8337, 43.7033, 33.1653]` ms.
Every sample had the same counts and return-value sum. The remaining snapshot is taken once at
finalization. Routine quiet flushes perform retention work and propagate sticky stream errors.
For N sequential tasks and retention limit R, removed snapshot work was O(N × min(N, R));
only O(min(N, R)) final snapshot work remains. Timings are local observations, not CI budgets.
