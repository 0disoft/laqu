import { setTimeout } from "node:timers/promises";
import { createLaqu } from "../dist/index.js";

const progress = createLaqu({ timing: true });
try {
  let processed = 0;
  const items = Array.from({ length: 20 }, (_, index) => index);
  for await (const _item of progress.iterate(items, { title: "Process batches" })) {
    await setTimeout(50);
    processed += 1;
  }
  process.stdout.write(`${JSON.stringify({ processed })}\n`);
} finally {
  await progress.close();
}
