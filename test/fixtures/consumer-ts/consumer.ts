import { spawn } from "node:child_process";
import { Readable } from "node:stream";

import {
  createLaqu,
  type WorkflowOptions,
  type WorkflowTask,
  type WorkflowTaskContext,
  type WorkflowTaskHandle,
  type WorkflowTaskResult,
  type GitHubActionsOptions,
  type TaskLocation,
  LaquProcessError,
  type TrackProcessOptions,
  type ProcessResult,
  type ProcessOutputMode,
  type LaquProcessErrorCode,
  formatBytes,
  type ByteBase,
  type TaskFormatters,
  type CountFormatContext,
  type RateFormatContext,
  LaquOutputError,
  renderSegments,
  text,
  type LaquOutputErrorCode,
  type IterateOptions,
  type MeterOptions,
  type TaskTiming,
  type TimingColumn,
  type ProgressRuntime,
  type RenderableSegment,
} from "@0disoft/laqu/compat/v1";
import {
  LAQU_EVENT_SCHEMA,
  LAQU_EVENT_SCHEMA_VERSION,
  compareRecordings,
  evaluateRecordingComparison,
  evaluateRecordingPolicy,
  explainRecordingPolicy,
  formatRecordingPolicyExplanation,
  createRecordingTimingBaseline,
  validateRecordingTimingBaseline,
  inspectRecording,
  readEventRecords,
  type EventReaderOptions,
  type EventRecord,
  type LaquEvent,
  type LaquWorkflowStepIdentity,
  type LaquWorkflowStepMetrics,
  type RecordingComparisonOptions,
  type RecordingComparisonDecision,
  type RecordingComparisonPolicy,
  type RecordingComparisonReport,
  type RecordingFailedTask,
  type RecordingInspectionOptions,
  type RecordingInspectionReport,
  type RecordingPolicyDecision,
  type RecordingPolicyExplanation,
  type RecordingStepComparison,
  type RecordingStepRetentionOptions,
} from "@0disoft/laqu/compat/v1";
import { compileTheme, type CompiledTheme } from "@0disoft/laqu/theme";
import { displayWidth, tokenizeAnsi, type AnsiToken, type WidthOptions } from "@0disoft/laqu/width";
import {
  assertSummaryEvent,
  assertTaskEvent,
  createTestClock,
  createTestProgress,
  createTestStream,
  parseEvents,
  type TestClock,
  type TestProgress,
  type TestProgressOptions,
  type TestStream,
  type TestStreamOptions,
  type TaskEventExpectation,
} from "@0disoft/laqu/testing";

const testClock: TestClock = createTestClock(10_000);
const testOptions: TestProgressOptions = { clock: testClock, timing: true };
const harness: TestProgress = createTestProgress(testOptions);
harness.runtime.createTask("typed test").succeed();
await harness.close();
const expectation: TaskEventExpectation = {
  title: "typed test",
  status: "succeeded",
  timing: { elapsedMs: 0 },
};
const taskEvent: LaquEvent = assertTaskEvent(harness.events(), expectation);
const summaryEvent: LaquEvent = assertSummaryEvent(parseEvents(harness.stderr.text()), {
  succeeded: 1,
});
const decoderOptions: EventReaderOptions = { maxLineBytes: 1024, maxTaskDepth: 0 };
for await (const record of readEventRecords(
  Readable.from([harness.stderr.text()]),
  decoderOptions,
)) {
  const typedRecord: EventRecord = record;
  const decoded: LaquEvent = typedRecord.event;
  void decoded;
}
const inspectionOptions: RecordingInspectionOptions = {
  maxTasks: 10,
  maxLineBytes: 1024,
  maxRetainedBytes: 2048,
};
const inspectionReport: RecordingInspectionReport = await inspectRecording(
  Readable.from([harness.stderr.text()]),
  inspectionOptions,
);
const recordedFailures: readonly RecordingFailedTask[] = inspectionReport.failedTasks;
void recordedFailures;
const retainSteps: RecordingStepRetentionOptions = { maxTasks: 10, maxBytes: 2048 };
const comparisonOptions: RecordingComparisonOptions = {
  ...inspectionOptions,
  stepMetrics: true,
  retainSteps,
};
const comparisonReport: RecordingComparisonReport = await compareRecordings(
  Readable.from([harness.stderr.text()]),
  Readable.from([harness.stderr.text()]),
  comparisonOptions,
);
const comparisonVersion: 1 = comparisonReport.version;
const stepComparison: RecordingStepComparison | undefined = comparisonReport.steps;
const matchedStep: LaquWorkflowStepIdentity | undefined = stepComparison?.matched[0];
const decision: RecordingComparisonDecision = evaluateRecordingComparison(comparisonReport);
const policy: RecordingComparisonPolicy = {
  version: 1,
  rules: [{ workflowKey: "build", stepId: "compile", maxAdditionalAttempts: 0 }],
};
const policyDecision: RecordingPolicyDecision = evaluateRecordingPolicy(comparisonReport, policy);
const explanation: RecordingPolicyExplanation = explainRecordingPolicy(comparisonReport, policy);
const policySchema: "laqu.compare-decision" = policyDecision.schema;
const recordedMetrics: LaquWorkflowStepMetrics | null | undefined =
  comparisonReport.steps?.matched[0]?.metrics?.baseline;
void comparisonVersion;
void (decision.status === "indeterminate" ? decision.reason : decision.status);
void policySchema;
void explanation.checks[0]?.status;
void matchedStep;
void recordedMetrics;
const streamOptions: TestStreamOptions = { isTTY: true, maxBytes: 1024 };
const testStream: TestStream = createTestStream(streamOptions);
testStream.resize(120, 30);
testStream.block();
testStream.drain();
void taskEvent;
void summaryEvent;

const timing: readonly TimingColumn[] = ["eta", "rate", "elapsed"];
const runtime: ProgressRuntime = createLaqu({
  timing,
  maxPendingOutputBytes: 256 * 1024,
  format: "json",
  progressPolicy: "silent",
  manageProcessLifecycle: false,
  checkForUpdates: false,
  emitEmptySummary: true,
});
const task = runtime.createTask("consumer types", { ratio: 0.25 });
const workflowOptions: WorkflowOptions<{ count: number }> = {
  context: { count: 0 },
  concurrency: 2,
  recordingKey: "typed workflow",
  recordStepMetrics: true,
  cancelRunningOnError: true,
};
const identity: LaquWorkflowStepIdentity = { workflowKey: "typed workflow", stepId: "prepare" };
void identity;
const definitions: readonly WorkflowTask<{ count: number }>[] = [
  {
    id: "prepare",
    title: "typed workflow",
    retry: 1,
    retryDelayMs: 10,
    skip: async (context) => context.count > 10,
    task: ({ task, context, signal, attempt }: WorkflowTaskContext<{ count: number }>) => {
      const handle: WorkflowTaskHandle = task;
      handle.advance(1);
      signal.throwIfAborted();
      return context.count + attempt;
    },
  },
  {
    title: "typed dependent",
    dependsOn: ["prepare"] as const,
    task: ({ context }) => context.count,
  },
];
const workflowResults: readonly WorkflowTaskResult[] = await runtime.workflow(
  definitions,
  workflowOptions,
);
void workflowResults;
// @ts-expect-error Context-bearing steps must supply their context.
void runtime.workflow(definitions);
const githubOptions: GitHubActionsOptions = { group: "Types", summary: false };
const location: TaskLocation = { file: "src/types.ts", line: 1, column: 1 };
runtime.createTask("typed location", { location }).succeed();
void githubOptions;
const outputMode: ProcessOutputMode = "capture";
const tracking: TrackProcessOptions = {
  title: "typed process",
  stdout: outputMode,
  maxBuffer: 1024,
};
const subprocess = spawn(process.execPath, ["-e", "process.stdout.write('typed result')"], {
  stdio: ["ignore", "pipe", "pipe"],
});
const processResult: ProcessResult = await runtime.trackProcess(subprocess, tracking);
const captured: Buffer | undefined = processResult.stdout;
const processErrorCode: LaquProcessErrorCode = "LAQU_PROCESS_EXIT";
const processError = new LaquProcessError(processErrorCode, "type probe", processResult);
void captured;
void processError;
const byteBase: ByteBase = 1024;
const formattedBytes: string = formatBytes(1024, byteBase);
const formatters: TaskFormatters = {
  count: (context: CountFormatContext) => `${context.current}/${context.total}`,
  rate: (context: RateFormatContext) => `${context.ratePerSecond}/s`,
};
runtime.createTask("typed bytes", { unit: "bytes", byteBase, total: 1024, formatters }).succeed();
void formattedBytes;
task.setPercent(50);
const iterateOptions: IterateOptions = { title: "typed items", total: 2 };
for await (const value of runtime.iterate(
  [Promise.resolve("a"), Promise.resolve("b")],
  iterateOptions,
)) {
  const textValue: string = value;
  void textValue;
}
const meterOptions: MeterOptions = { objectMode: true, size: () => 1 };
const meter = runtime.meter(runtime.createTask("typed meter"), meterOptions);
meter.resume();
meter.end("item");

const event: LaquEvent = {
  schema: LAQU_EVENT_SCHEMA,
  version: LAQU_EVENT_SCHEMA_VERSION,
  type: "log",
  createdAt: 0,
  message: "ready",
};

const theme: CompiledTheme = compileTheme({ useColor: false });
const segments: readonly RenderableSegment[] = [text("ready", "success")];
const rendered: string = renderSegments(theme, segments);

const widthOptions: WidthOptions = { ambiguousWidth: 2, tabSize: 4 };
const width: number = displayWidth("¡", widthOptions);
const tokenKinds: readonly AnsiToken["kind"][] = tokenizeAnsi("\u001b[32mok\u001b[0m").map(
  (token) => token.kind,
);
const outputErrorCode: LaquOutputErrorCode = "LAQU_OUTPUT_BACKPRESSURE_TIMEOUT";
const outputError = new LaquOutputError(outputErrorCode, "consumer probe");
const timingMetrics: TaskTiming = { elapsedMs: 1_000, ratePerSecond: 5, etaMs: 2_000 };
void timingMetrics;

await runtime.close();

void event;
void rendered;
void width;
void tokenKinds;
void outputError;

const textReport: string = formatRecordingPolicyExplanation(explanation, "text");
void textReport;
void createRecordingTimingBaseline;
void validateRecordingTimingBaseline;

import {
  createTestRecording,
  assertRunFinished,
  assertAttemptSequence,
} from "@0disoft/laqu/testing";
const nativeCapture = createTestRecording();
const nativeEvents = nativeCapture.events();
void (() => [assertRunFinished(nativeEvents), assertAttemptSequence(nativeEvents, "task-1", [])]);

import { exportTraceRecords, type TraceSpan } from "@0disoft/laqu/export";
const traceSpans: AsyncIterable<TraceSpan> = exportTraceRecords(Readable.from([]));
void traceSpans;

import { analyzeRecordingSuite as runSuite, type SuiteOptions } from "@0disoft/laqu/events";
import { exportTraceBatches } from "@0disoft/laqu/export";
const suiteOpts: SuiteOptions = { baseline: Readable.from([]), candidate: Readable.from([]) };
void (() => runSuite(suiteOpts));
void exportTraceBatches(Readable.from([]), { maxBytes: 10000 });

import { getOutputStats, type OutputStats } from "@0disoft/laqu";
import {
  analyzeRecording,
  type AnalysisOptions,
  simulateStepReduction,
  recommendConcurrency,
  baselineOverview,
  recordingPolicyCoverage,
  diffRecordingPolicies,
} from "@0disoft/laqu/events";
const outputStats: Readonly<OutputStats> | undefined = getOutputStats(runtime);
const combined: AnalysisOptions = {
  include: ["criticalPath", "retryCost"],
  limits: { maxPlans: 3 },
  resourceUsage: true,
};
void [
  combined,
  outputStats,
  analyzeRecording,
  simulateStepReduction,
  recommendConcurrency,
  baselineOverview,
  recordingPolicyCoverage,
  diffRecordingPolicies,
];
