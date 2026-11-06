import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLaqu } from "../dist/index.js";

const directory = await mkdtemp(join(tmpdir(), "laqu-view-example-"));
try {
  const chunks = [];
  const progress = createLaqu({
    format: "ndjson",
    env: {},
    stderr: {
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
    },
  });
  try {
    const parent = progress.createTask("Publish");
    const upload = parent.child("Upload", { unit: "bytes", total: 1_048_576, byteBase: 1024 });
    upload.advance(1_048_576);
    upload.succeed();
    parent.succeed();
    progress.log("Recorded upload complete");
  } finally {
    await progress.close();
  }
  const path = join(directory, "events.ndjson");
  await writeFile(path, chunks.join(""), "utf8");
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "view", path],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  if (result.status !== 0) throw result.error ?? new Error(`viewer exited with ${result.status}`);
  process.stdout.write(`${JSON.stringify({ viewed: true })}\n`);
} finally {
  await rm(directory, { recursive: true, force: true });
}
