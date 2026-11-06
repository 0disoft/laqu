#!/usr/bin/env node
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
  const code = await runViewCommand(process.argv.slice(2), {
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
