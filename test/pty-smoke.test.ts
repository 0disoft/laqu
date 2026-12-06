import { match, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("real PTY resize redraws against the new terminal width", () => {
  const child = resolve("test/fixtures/pty-child.mjs");
  if (process.platform === "win32") {
    checkConpty(child);
  } else {
    const harness = resolve("test/fixtures/pty-harness.py");
    const result = spawnSync("python3", [harness, process.execPath, child], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 15_000,
    });

    strictEqual(result.error, undefined, result.error?.message);
    strictEqual(result.status, 0, result.stderr);
    const encoded = JSON.parse(result.stdout) as {
      readonly initial: string;
      readonly resized: string;
    };
    const output = {
      initial: Buffer.from(encoded.initial, "base64").toString("utf8"),
      resized: Buffer.from(encoded.resized, "base64").toString("utf8"),
    };

    strictEqual(
      output.resized.includes("pty-res"),
      true,
      `resized PTY output did not include the task title prefix: ${JSON.stringify(output)}`,
    );
    strictEqual(output.resized.includes("message-after-terminal-resize"), false);
    strictEqual(output.initial.includes("\u001b[?25l"), true);
    strictEqual(output.resized.includes("\u001b[2K"), true);
  }
});

function checkConpty(child: string): void {
  const phases = mkdtempSync(join(tmpdir(), "laqu-conpty-"));
  try {
    const result = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        resolve("test/fixtures/conpty-harness.ps1"),
        process.execPath,
        child,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, LAQU_PHASE_DIRECTORY: phases },
        timeout: 30_000,
        windowsHide: true,
      },
    );
    strictEqual(result.error, undefined, result.error?.message);
    strictEqual(result.status, 0, result.stderr);
    const output = Buffer.from(result.stdout.trim(), "base64").toString("utf8");
    strictEqual(readFileSync(join(phases, "initial"), "utf8"), "40x4");
    strictEqual(readFileSync(join(phases, "resized"), "utf8"), "12x2");
    match(output, /pty-resize-task/u);
    match(output, /narrow/u);
    const hidden = output.lastIndexOf("\u001b[?25l");
    strictEqual(hidden >= 0, true, JSON.stringify(output));
    strictEqual(output.lastIndexOf("\u001b[?25h") > hidden, true, JSON.stringify(output));
  } finally {
    rmSync(phases, { recursive: true, force: true });
  }
}
