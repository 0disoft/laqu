#!/usr/bin/env node
import { runBaselineCommand } from "./baseline-cli.js";
import { runCompareCommand, runInspectCommand } from "./inspect-cli.js";
import { runPolicyCommand } from "./policy-cli.js";
import { runViewCommand } from "./view-cli.js";

import { peekStdin, nativeFile, journalCommand } from "./journal-cli.js";
const controller = new AbortController();
let interrupted = 0;
const stopInput = () => {
  process.stdin.destroy();
};

const onInterrupt = () => {
  interrupted = 130;
  controller.abort(new Error("interrupted"));
};
const onTerminate = () => {
  interrupted = 143;
  controller.abort(new Error("terminated"));
};
process.once("SIGINT", onInterrupt);
process.once("SIGTERM", onTerminate);
try {
  const args = process.argv.slice(2);
  let run = runViewCommand;
  let stdin: import("node:stream").Readable = process.stdin;
  let native = false;
  if (
    (args[0] === "inspect" || args[0] === "compare") &&
    !args.includes("--help") &&
    !args.includes("-h")
  ) {
    const values = new Set([
      "--policy",
      "--profile",
      "--timing-baseline",
      "--max-tasks",
      "--max-retained-bytes",
      "--max-line-bytes",
      "--max-step-tasks",
      "--max-step-bytes",
      "--max-step-identities",
      "--max-step-identity-bytes",
    ]);
    const path = args.slice(1).find((x, i) => !x.startsWith("--") && !values.has(args[i]!));
    if (
      (path === "-" || (!path && args[0] === "inspect")) &&
      !process.stdin.isTTY &&
      !args.includes("--v2")
    ) {
      controller.signal.addEventListener("abort", stopInput, { once: true });
      const peek = await peekStdin(process.stdin, controller.signal);
      stdin = peek.stdin;
      native = peek.native;
    } else native = await nativeFile(path);
  }
  switch (args[0]) {
    case "compare":
      run = runCompareCommand;
      break;
    case "inspect":
      run = runInspectCommand;
      break;
    case "policy":
      run = runPolicyCommand;
      break;
    case "compare-timing":
    case "baseline":
      run = runBaselineCommand;
      break;
  }
  if (
    args[0] === "recover" ||
    (args[0] === "inspect" && args.includes("--integrity")) ||
    (args[0] === "policy" && args.includes("--v2")) ||
    args[0] === "analyze" ||
    args[0] === "index" ||
    args[0] === "merge" ||
    (args[0] === "baseline" &&
      (args.includes("--v2") ||
        args.includes("--output") ||
        args[1] === "merge" ||
        args[1] === "update")) ||
    args[0] === "migrate" ||
    (["inspect", "compare"].includes(args[0] ?? "") && (args.includes("--v2") || native))
  )
    run = journalCommand;
  if (run === journalCommand)
    controller.signal.addEventListener("abort", stopInput, { once: true });
  const code =
    interrupted ||
    (await run(args, {
      stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
      signal: controller.signal,
    }));
  process.exitCode = interrupted || code;
} finally {
  controller.signal.removeEventListener("abort", stopInput);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
}
