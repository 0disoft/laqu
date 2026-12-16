# Snapshot compatibility guide

## Inspect NDJSON Records as JSON

Native inputs use v2 reports. The remaining snapshot and policy examples describe the v1 compatibility commands.

```sh
laqu inspect --json events.ndjson
laqu inspect --json - < events.ndjson
laqu inspect --require-summary events.ndjson
laqu inspect --json --max-line-bytes 2097152 --max-retained-bytes 33554432 events.ndjson
```

`inspect` reads one recording and writes one JSON report to stdout after validating the input.
The default limits are 1 MiB per line and 16 MiB of retained task source records. Set
`--max-line-bytes` and `--max-retained-bytes` independently in bytes. Older terminal records are
evicted when needed. If active records still exceed the retained limit, the command reports the
line and limit on stderr and exits `2`.
The report has `schema: "laqu.inspect"` and `version: 1`. `countsSource` is `final-summary` when
`hasFinalSummary` is true. Otherwise, `countsSource` is `retained-tasks` and `tasks` contains
provisional counts for the retained task records. `failedTasks` lists each retained task whose
latest status is failed, including its recorded diagnostic and source location when present.
`retainedTaskCount`, `retainedTasksTruncated`, and `failedTasksTruncated` describe report coverage.

The inspector retains up to 1,000 tasks by default (`--max-tasks` adjusts this) and 16 MiB of task
record payload. It discards log records after validation. An active-task retention overflow, malformed input,
or delivery error exits `2` with a diagnostic on stderr. By default, valid recordings exit `0`
even if they contain failed tasks or lack a final summary. `--require-summary` makes a missing
final summary an error. The command then exits `2`, writes a diagnostic to stderr, and leaves
stdout empty. A complete recording still exits `0` when it contains failed tasks. `inspect`
produces JSON with or without `--json`.

## Compare Two NDJSON Runs

```sh
laqu compare --json baseline.ndjson candidate.ndjson
laqu compare --json baseline.ndjson - < candidate.ndjson
laqu compare --json --by-step baseline.ndjson candidate.ndjson
laqu compare --step-metrics baseline.ndjson candidate.ndjson
laqu compare --fail-on-new-failure baseline.ndjson candidate.ndjson
laqu compare --retain-steps --fail-on-new-failure baseline.ndjson candidate.ndjson
```

`compare` writes one `laqu.compare` v1 JSON report to stdout after reading both recordings.
`baseline` and `candidate` contain one inspection report each, including the source of their
counts and any truncation of their failure lists. `delta` contains candidate counts minus baseline
counts when both runs have a final summary. If either run is partial, `delta` is `null`.

One input may be stdin. The same inspection limits apply to each input independently.
By default, exit `0` means both inputs were valid, including recordings with failures or missing summaries.
Invalid input exits `2` with diagnostics on stderr. Input diagnostics identify the baseline or
candidate.

With `--by-step`, the report also contains `steps.matched` and `steps.unresolved`. Set
`workflow(steps, { recordingKey: "build" })` and give steps IDs such as `id: "compile"` in both
runs. Matching uses these two values even if titles and generated task IDs differ. Both
recordings need final summaries and each matched key needs a unique terminal task on each
side. If retention evicts a keyed task, the report marks that side as truncated and withholds
matches involving it.

Use `--retain-steps` when completed task rows may be evicted before comparison. It tracks task IDs
and keyed step statuses and measurements independently of the retained rows. It implies `--by-step`.
Each input defaults to 10,000 observed task IDs and 4 MiB of UTF-8 task IDs and encoded workflow keys.
Set `--max-step-tasks` or `--max-step-bytes` to adjust these limits and enable this mode. Step evidence
does not extend the limits for task diagnostics or logs. Duplicate keys remain ambiguous, and an
exceeded evidence limit or a keyed ID reappearing after eviction makes that side truncated.

`--step-metrics` implies `--by-step` and adds `metrics` to each matched step. It shows each
side's recorded attempts and times, plus a `delta` computed as candidate minus baseline.
Missing measurements are `null`, and calculating the delta requires measurements on both sides.
The `--step-metrics` flag alone leaves the exit status rules in place.

`--fail-on-new-failure` implies `--by-step` and uses matched workflow steps for the exit status.

- `0` when no matched step newly failed. An existing failure that stays failed passes.
- `1` when a matched step changed from succeeded, skipped, or cancelled to failed.
- `2` when the inputs are invalid or a verdict is unavailable. A verdict requires both final
  summaries, at least one match, no unresolved keyed steps, and no keyed task eviction.

Unkeyed tasks do not affect the verdict. Valid recordings still produce a JSON report even when
the verdict is unavailable. In that case stderr explains why.

### Gate CI on step regressions

Save a JSON policy using the workflow keys and step IDs recorded in both runs.

```json
{
  "version": 1,
  "rules": [
    { "workflowKey": "build", "failOnNewFailure": true },
    {
      "workflowKey": "build",
      "stepId": "compile",
      "failOnNewFailure": true,
      "maxAdditionalAttempts": 1,
      "executionTime": { "maxIncreaseMs": 100, "maxIncreasePercent": 20 }
    }
  ]
}
```

```sh
laqu policy validate laqu-policy.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --decision-json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --explain-json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --explain-json --scoped-evidence
```

A step-specific rule replaces its workflow rule for that step. The compile rule above flags an
increase in execution time only when it exceeds both 100 ms and 20%. A zero-millisecond baseline
uses the millisecond limit alone. Record both runs with `recordStepMetrics: true` for the timing and
attempt checks. Missing metrics, missing scopes, or incomplete evidence produce an indeterminate
decision. Use `--retain-steps` alongside `--policy` to keep step evidence after task-row eviction.

With large recordings and a policy that checks only a subset of steps, use `--scoped-evidence`
with `--decision-json` or `--explain-json`. It keeps step status and measurements only for the
policy's exact steps and whole-workflow rules. The step limits apply to those selected tasks
and their step keys. A separate per-input history covers all task IDs and defaults to 100,000 IDs
and 16 MiB of UTF-8 ID bytes. Adjust it with `--max-step-identities` and
`--max-step-identity-bytes`. If either budget is exhausted or a selected task ID cannot be
disambiguated after eviction, the decision remains indeterminate.

Policy mode exits `0` on pass, `1` on regression or `2` on an indeterminate decision or invalid input.
It normally writes the `laqu.compare` report. `--decision-json` writes a single `laqu.compare-decision`
v1 object with `status`, `issues` and `violations`. Choose `--explain-json` to see that same decision
alongside the check values, thresholds and evidence from each input. For JavaScript or TypeScript,
pass an existing `compareRecordings()` report and the policy object to `evaluateRecordingPolicy()`
or `explainRecordingPolicy()` from `@0disoft/laqu/compat/v1`.

`policy validate` reads the policy file alone. It exits `0` with a `laqu.policy-validation` v1
report containing the rule count and whether the policy needs recorded metrics. Invalid policies
exit `2` with a diagnostic on stderr.

### Reuse timing measurements from repeated runs

Record at least five runs with `recordStepMetrics: true` under the same environment and workload.
Choose a profile name that describes those conditions and pass the same name when comparing a
candidate captured under those conditions.

```sh
laqu baseline create --profile linux-x64/node22 --policy laqu-policy.json \
  run-1.ndjson run-2.ndjson run-3.ndjson run-4.ndjson run-5.ndjson > timing.json
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json \
  --timing-baseline timing.json --profile linux-x64/node22 --explain-json
```

The timing artifact stores the sample count, median execution time, and median absolute
deviation per workflow step. Each complete recording contributes at most one measurement per
unambiguous, successfully executed step. Copies of the same decoded event sequence count once.
`--policy` is optional when creating the artifact. It restricts collection to steps covered by
execution-time rules, including rule overrides.

Comparison still matches steps across both positional recordings. Execution-time rules use the
artifact's median, with the existing millisecond and percentage thresholds. New-failure and
additional-attempt checks use the positional baseline. The comparison is indeterminate when
a matched timing step has fewer than five samples, is absent from the artifact, or the profile
names differ. Use `--explain-json` to see which measurements and profiles informed the decision.

### Validate and compare repeated runs

Use the same recording key, step IDs and workload for all inputs. Set
`recordingEnvironment: { platform: "linux", nodeMajor: 22, workload: "build" }` in the
runtime options to include those conditions in NDJSON summaries. Set
`recordWaitMetrics: true` on the workflow to distinguish dependency waits, ready queue
time and retry delays. A step can also provide synchronous `shouldRetry` and
`retryDelayMs` callbacks that receive the failed attempt number, error and signal.

```sh
laqu baseline validate timing.json --profile linux-x64/node22 --policy laqu-policy.json --require-ready
laqu compare-timing --baseline timing.json --profile linux-x64/node22 --policy laqu-policy.json candidate-*.ndjson
laqu compare baseline.ndjson candidate.ndjson --policy laqu-policy.json --diagnostics-json --summary-file report.md
```

The repeated comparison evaluates execution-time rules only. It deduplicates inputs and
requires at least five distinct measurements on both sides. A failed, absent or otherwise
excluded candidate observation blocks the affected check. Use ordinary `compare` for status,
attempt count and wait-time checks. `--diagnostics-json` reports evidence limits and the first
loss on each input. Choose a new file name for `--summary-file` or use `--github-summary` to
append Markdown to the current GitHub Actions step summary.

```ts
import {
  createRecordingTimingBaseline,
  validateRecordingTimingBaseline,
  explainRecordingPolicy,
  formatRecordingPolicyExplanation,
} from "@0disoft/laqu/compat/v1";

const timingBaseline = await createRecordingTimingBaseline(recordings, { profile, policy });
const validation = validateRecordingTimingBaseline(timingBaseline, { profile });
const explanation = explainRecordingPolicy(report, policy, { timingBaseline, profile });
const markdown = formatRecordingPolicyExplanation(explanation, "markdown");
```

## Decode Event Streams in JavaScript or TypeScript

```ts
import { createReadStream } from "node:fs";
import { readEventRecords } from "@0disoft/laqu/compat/v1";

for await (const { event, line, bytes } of readEventRecords(createReadStream("events.ndjson"))) {
  if (event.type === "summary") console.log({ line, bytes, tasks: event.tasks });
}
```

`readEventRecords()` decodes schema-v1 NDJSON from an async iterable of UTF-8 bytes or strings.
The default line limit is 1 MiB. Set `maxLineBytes` for a different input limit, or use
`maxFieldChars` and `maxTaskDepth` to apply additional field and depth limits. The decoder reports
invalid records by line number and can read a sequence of independently valid events. Use `view`
or `inspect` to validate hierarchy and final summary placement across one recording.

Use `inspectRecording()` when your code needs the same report as the CLI.

```ts
import { createReadStream } from "node:fs";
import { inspectRecording } from "@0disoft/laqu/compat/v1";

const report = await inspectRecording(createReadStream("events.ndjson"));
console.log(report.countsSource, report.tasks.failed);
```

Use `compareRecordings()` for the same comparison report in code.

```ts
import { createReadStream } from "node:fs";
import { compareRecordings, evaluateRecordingComparison } from "@0disoft/laqu/compat/v1";

async function* readRecording(path: string) {
  yield* createReadStream(path);
}

const report = await compareRecordings(
  readRecording("baseline.ndjson"),
  readRecording("candidate.ndjson"),
  { stepMetrics: true },
);
const decision = evaluateRecordingComparison(report);
console.log(decision, report.delta, report.steps?.matched);
```

`evaluateRecordingComparison()` implements the same new-failure check as
`compare --fail-on-new-failure`. Use `byStep: true` or `stepMetrics: true` to include the matching
data. The result has status `pass`, `regression`, or `indeterminate`. An indeterminate result
includes a `reason` code. The evaluator accepts an existing report and leaves its contents intact.
Set `retainSteps: true` or `retainSteps: { maxTasks, maxBytes }` in `compareRecordings()` to use
the same independent step evidence as `compare --retain-steps`.
