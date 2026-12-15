import type { PolicyExplanationWithTiming } from "./recording-policy.js";
import { markdown, safeLog } from "./report-text.js";

export function formatRecordingPolicyExplanation(
  report: PolicyExplanationWithTiming,
  format: "text" | "markdown" = "text",
): string {
  if (format !== "text" && format !== "markdown") throw new TypeError("expected text or markdown");
  const table = format === "markdown";
  const cell = (value: string) => (table ? markdown(safeLog(value)) : safeLog(value));
  const lines = [(table ? "### " : "") + "Laqu comparison — " + report.decision.status];
  if (report.timingBaseline)
    lines.push(
      "Timing profile " +
        cell(report.timingBaseline.profile) +
        " / " +
        cell(report.timingBaseline.candidateProfile),
    );
  for (const issue of report.decision.issues) {
    const location =
      "rule" in issue
        ? " (rule " +
          issue.rule +
          ", " +
          cell(issue.workflowKey) +
          (issue.stepId === undefined ? "" : " / " + cell(issue.stepId)) +
          ")"
        : "";
    lines.push("- " + issue.reason + location);
  }
  const row = (fields: string[]) => (table ? "| " + fields.join(" | ") + " |" : fields.join("  "));
  if (report.checks.length) {
    lines.push("", row(["Workflow", "Step", "Check", "Baseline", "Candidate", "Change", "Result"]));
    if (table) lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  }
  for (const check of report.checks) {
    const unit =
      check.check === "new-failure" || check.check === "additional-attempts" ? "" : " ms";
    const show = (n: number | string | null) => (n === null ? "—" : String(n) + unit);
    const delta =
      check.check === "new-failure"
        ? null
        : check.check === "additional-attempts"
          ? check.increase
          : check.increaseMs;
    lines.push(
      row([
        cell(check.workflowKey),
        cell(check.stepId),
        check.check,
        show(check.baseline),
        show(check.candidate),
        show(delta),
        check.status,
      ]),
    );
  }
  return lines.join("\n") + "\n";
}
