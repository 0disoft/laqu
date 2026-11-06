import { createLaqu } from "../dist/index.js";

const progress = createLaqu({ githubActions: { group: "Example build" }, timing: true });
try {
  await progress.task("Compile", { location: { file: "src/app.ts", line: 12 } }, async () => {
    progress.log("compiled artifacts");
  });
  const lint = progress.createTask("Lint", {
    location: { file: "src/app.ts", line: 16, column: 3 },
  });
  lint.fail(new Error("Example diagnostic"));
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
} finally {
  await progress.close();
}
