import { createLaqu } from "../dist/index.js";

const progress = createLaqu({ checkForUpdates: false });
const context = { artifacts: [] };
try {
  const results = await progress.workflow(
    [
      {
        id: "compile",
        title: "Compile",
        options: { total: 2 },
        task: ({ context, task }) => {
          task.advance(1);
          context.artifacts.push("dist/app.js");
          task.advance(1);
          return context.artifacts[0];
        },
      },
      { title: "Warm cache", skip: "cache hit", task: () => {} },
      {
        title: "Check artifact",
        dependsOn: ["compile"],
        task: ({ context }) => {
          if (context.artifacts.length !== 1) throw new Error("missing artifact");
          return true;
        },
      },
    ],
    { title: "Build", context, concurrency: 2 },
  );
  process.stdout.write(
    `${JSON.stringify({ artifacts: context.artifacts, states: results.map((result) => result.status) })}\n`,
  );
} finally {
  await progress.close();
}
