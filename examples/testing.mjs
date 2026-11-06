import assert from "node:assert/strict";
import { assertSummaryEvent, assertTaskEvent, createTestProgress } from "../dist/testing-entry.js";

const harness = createTestProgress({ timing: true });
try {
  const task = harness.runtime.createTask("Download", { total: 10 });
  harness.clock.advance(1_000);
  task.advance(2);
  await harness.flush();
  const event = assertTaskEvent(harness.events(), {
    title: "Download",
    status: "running",
    ownProgress: { current: 2 },
    timing: { elapsedMs: 1_000, ratePerSecond: 2, etaMs: 4_000 },
  });
  task.succeed();
  await harness.close();
  assertSummaryEvent(harness.events(), { total: 1, succeeded: 1, failed: 0 });
  assert.equal(harness.stdout.text(), "");
  process.stdout.write(
    `${JSON.stringify({ tested: true, rate: event.task.timing.ratePerSecond })}\n`,
  );
} finally {
  await harness.close();
}
