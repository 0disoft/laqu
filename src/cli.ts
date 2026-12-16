#!/usr/bin/env node
import { defaultMaxEventLineBytes } from "./event-decoder.js";
import { recordingArgs } from "./cli-options.js";
import { usesNativeBaseline } from "./native-baseline-cli.js";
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
  const separator = args.indexOf("--");
  const options = separator < 0 ? args : args.slice(0, separator);
  let run = runViewCommand;
  let stdin: import("node:stream").Readable = process.stdin;
  let native = false;
  if (
    (args[0] === "inspect" || args[0] === "compare") &&
    !options.includes("--help") &&
    !options.includes("-h")
  ) {
    const { rest, literalCount, option } = recordingArgs(args, true);
    const requested = Number(option("--max-line-bytes"));
    const probeBytes =
      Number.isSafeInteger(requested) && requested > 0 ? requested : defaultMaxEventLineBytes;
    const path = rest[0];
    if (
      (path === "-" || (!path && args[0] === "inspect")) &&
      !process.stdin.isTTY &&
      !options.includes("--v2")
    ) {
      controller.signal.addEventListener("abort", stopInput, { once: true });
      const peek = await peekStdin(process.stdin, controller.signal, probeBytes);
      stdin = peek.stdin;
      native = peek.native;
    } else if (path && (!path.startsWith("-") || literalCount === rest.length))
      native = await nativeFile(path, probeBytes);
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
    args[0] === "report" ||
    args[0] === "export" ||
    args[0] === "recover" ||
    (args[0] === "inspect" && options.includes("--integrity")) ||
    (args[0] === "policy" &&
      (args[1] === "diff" ||
        args[1] === "coverage" ||
        options.includes("--v2") ||
        options.includes("--recording"))) ||
    args[0] === "analyze" ||
    args[0] === "index" ||
    args[0] === "merge" ||
    (args[0] === "baseline" && usesNativeBaseline(args[1], options)) ||
    args[0] === "migrate" ||
    (["inspect", "compare"].includes(args[0] ?? "") && (options.includes("--v2") || native))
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
