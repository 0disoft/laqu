#!/usr/bin/env node
import { runBaselineCommand } from "./baseline-cli.js";
import { runCompareCommand, runInspectCommand } from "./inspect-cli.js";
import { runPolicyCommand } from "./policy-cli.js";
import { runViewCommand } from "./view-cli.js";

import { nativeFile, journalCommand } from "./journal-cli.js";
const controller = new AbortController();
let interrupted = 0;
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
    args.includes("--integrity") ||
    args[0] === "analyze" ||
    args[0] === "index" ||
    args[0] === "merge" ||
    (args[0] === "baseline" &&
      (args.includes("--v2") ||
        args.includes("--output") ||
        args[1] === "merge" ||
        args[1] === "update")) ||
    args[0] === "migrate" ||
    (["inspect", "compare"].includes(args[0] ?? "") &&
      (args.includes("--v2") || (await nativeFile(args[1]))))
  )
    run = journalCommand;
  const code = await run(args, {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    signal: controller.signal,
  });
  process.exitCode = interrupted || code;
} finally {
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
}
