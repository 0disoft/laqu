#!/usr/bin/env node
import { runCompareCommand, runInspectCommand } from "./inspect-cli.js";
import { runViewCommand } from "./view-cli.js";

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
  const run =
    args[0] === "compare"
      ? runCompareCommand
      : args[0] === "inspect"
        ? runInspectCommand
        : runViewCommand;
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
