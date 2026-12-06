import { openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { ReadStream, WriteStream } from "node:tty";

import { createLaqu } from "../../dist-test/src/index.js";

const phaseFd = Number(process.env.LAQU_PHASE_FD);
const phaseDirectory = process.env.LAQU_PHASE_DIRECTORY;
if (phaseDirectory === undefined && !Number.isSafeInteger(phaseFd)) {
  throw new Error("a PTY phase pipe or directory is required");
}
// Windows test runners may redirect inherited stdio. Use the attached console explicitly.
const status =
  phaseDirectory === undefined ? process.stderr : new WriteStream(openSync("\\\\.\\CONOUT$", "r+"));
const source =
  phaseDirectory === undefined ? process.stdin : new ReadStream(openSync("\\\\.\\CONIN$", "r+"));
if (phaseDirectory !== undefined) source.setRawMode(true);
function phase(name) {
  if (phaseDirectory === undefined) writeSync(phaseFd, `${name}\n`);
  else writeFileSync(join(phaseDirectory, name), `${status.columns}x${status.rows}`);
}

const runtime = createLaqu({
  stderr: status,
  env: {},
  streamCapability: "tty",
  maxRows: 4,
});
const task = runtime.createTask("pty-resize-task", { ratio: 0.5 });
await runtime.flush();
if (phaseDirectory === undefined) {
  status.once("resize", () => phase("terminal-resized"));
  status.write("\n__LAQU_INITIAL__\n");
}
const input = createInterface({ input: source, terminal: false });
phase("initial");
let resized = false;
for await (const line of input) {
  if (line === "close" && resized) {
    break;
  }
  if (line !== "resize" || resized) {
    continue;
  }
  resized = true;
  if (phaseDirectory !== undefined) {
    // Resize was requested by the host. Read the real console size for this custom TTY stream.
    const deadline = performance.now() + 2_000;
    status._refreshSize();
    while ((status.columns !== 12 || status.rows !== 2) && performance.now() < deadline) {
      await wait(10);
      status._refreshSize();
    }
    if (status.columns !== 12 || status.rows !== 2)
      throw new Error(`unexpected ConPTY size ${status.columns}x${status.rows}`);
  }
  task.setMessage("message-after-terminal-resize");
  if (phaseDirectory !== undefined) runtime.createTask("narrow").succeed();
  await runtime.flush();
  if (phaseDirectory === undefined) status.write("\n__LAQU_RESIZED__\n");
  phase("resized");
}
input.close();

task.succeed();
await runtime.close();
phase("closed");
if (phaseDirectory !== undefined) {
  source.setRawMode(false);
  source.destroy();
  status.destroy();
}
