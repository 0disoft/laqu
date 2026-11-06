import { spawn } from "node:child_process";
import { createLaqu } from "../dist/index.js";

const progress = createLaqu({ timing: true });
try {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    process.stderr.write("bundling artifacts\\n");
    process.stdout.write(JSON.stringify({ artifact: "dist/app.js", ready: true }) + "\\n");
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const result = await progress.trackProcess(child, { title: "Build", stdout: "capture" });
  process.stdout.write(result.stdout);
} finally {
  await progress.close();
}
