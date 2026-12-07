import { createReadStream } from "node:fs";
import { message, runRecordingCommand, writeJsonReport, type CliIO } from "./cli-io.js";
import { compileRecordingPolicy, type CompiledPolicy } from "./recording-policy.js";

export const policyUsage = "laqu policy validate FILE";
const usage = `Usage: ${policyUsage}\n\nValidate a local UTF-8 JSON policy before reading any recordings. Exits 0 if valid or 2 on error.`;
const maxPolicyBytes = 1_048_576;

export function runPolicyCommand(args: readonly string[], io: CliIO): Promise<number> {
  return runRecordingCommand(io, "policy validation failed", async () => {
    const command = args[1];
    if (command === undefined || command === "--help" || command === "-h") {
      await message(io.stdout, usage);
      return;
    }
    if (command !== "validate")
      throw new Error("expected the policy validate command; use laqu policy --help");

    const literal = args[2] === "--";
    const [path, ...extra] = args.slice(literal ? 3 : 2);
    if (!literal && (path === "--help" || path === "-h")) {
      await message(io.stdout, usage);
      return;
    }
    if (
      extra.length !== 0 ||
      path === undefined ||
      path === "" ||
      path === "-" ||
      (!literal && path.startsWith("-"))
    )
      throw new Error("policy validate requires one local JSON file path");

    const policy = await readPolicyFile(path, io.signal);
    io.signal?.throwIfAborted();
    await writeJsonReport(io.stdout, {
      schema: "laqu.policy-validation",
      version: 1,
      ruleCount: policy.rules.length,
      requiresMetrics: policy.requiresMetrics,
    });
  });
}

export async function readPolicyFile(path: string, signal?: AbortSignal): Promise<CompiledPolicy> {
  signal?.throwIfAborted();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) {
      size += chunk.length;
      if (size > maxPolicyBytes) throw new Error(`policy file exceeds ${maxPolicyBytes} bytes`);
      chunks.push(chunk);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "read failed";
    throw new Error(`cannot read comparison policy: ${detail}`, { cause: error });
  }
  signal?.throwIfAborted();
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)),
    );
  } catch (error) {
    throw new Error("comparison policy must contain valid UTF-8 JSON", { cause: error });
  }
  return compileRecordingPolicy(value);
}
