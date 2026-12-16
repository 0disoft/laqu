import type { explainRecordingPolicy } from "./journal-report.js";
import { safeLog, markdown } from "./report-text.js";
export function formatRecordingPolicyExplanation(
  report: ReturnType<typeof explainRecordingPolicy>,
  format: "text" | "markdown" = "text",
) {
  const table = format === "markdown";
  if (!table && format !== "text") throw new Error("invalid format");
  const lines = [(table ? "### " : "") + "Laqu comparison — " + report.decision.status];
  const row = (...fields: unknown[]) => {
    const cells = fields
      .map((v) => safeLog(String(v ?? "—")))
      .map((s) => (table ? markdown(s) : s));
    lines.push(table ? "| " + cells.join(" | ") + " |" : cells.join("  "));
  };
  row("Workflow / invocation", "Step", "Check", "Baseline", "Candidate", "Limit", "Result");
  if (table) lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  function scope(s: {
    workflowKey: string;
    invocationKey?: string | undefined;
    workflowPath?: readonly string[] | undefined;
  }) {
    return [s.workflowKey, ...(s.workflowPath ?? []), s.invocationKey].filter(Boolean).join(" / ");
  }
  for (const c of report.checks)
    row(
      scope(c),
      c.stepId,
      c.check,
      c.baseline,
      c.candidate,
      c.check === "new-failure"
        ? "no new failures"
        : c.check === "additional-attempts"
          ? c.maxAdditionalAttempts
          : c.check === "execution-time"
            ? c.maxIncreaseMs + " ms / " + c.maxIncreasePercent + "%"
            : c.maxIncreaseMs + " ms",
      c.status,
    );
  for (const c of report.decision.attemptChecks)
    row(scope(c), c.stepId, c.check, null, c.value, c.limit, c.status);
  for (const c of report.unresolvedSteps)
    row(scope(c), c.stepId, "evidence", c.baseline.state, c.candidate.state, null, "unresolved");
  for (const issue of report.decision.issues)
    lines.push(
      "- " + safeLog(issue.reason) + ("rule" in issue ? " (rule " + issue.rule + ")" : ""),
    );
  return lines.join("\n") + "\n";
}
