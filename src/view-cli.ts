import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { OutputCoordinator } from "./output-coordinator.js";
import { AnsiLiveRenderer, PlainLogRenderer, type Frame, type Renderer } from "./renderer.js";
import type { RuntimeSnapshot } from "./task-store.js";
import { compileTheme } from "./theme.js";
import type { RuntimeEnvironment, StreamTarget } from "./types.js";
import { sanitizeText, wrapToColumns } from "./width.js";
import { readEventRecords } from "./view-parse.js";
import { ViewState } from "./view-state.js";

const usage =
  "Usage: laqu view [file|-] [--plain] [--max-rows N] [--max-tasks N]\n       laqu --help\n\nRead schema-v1 NDJSON from a file or stdin. Status stays on stderr.\nExit 0: valid input viewed (including recorded task failures). Exit 2: argument/input/output error.\n";

interface ViewIO {
  stdin: Readable & { isTTY?: boolean };
  stdout: StreamTarget;
  stderr: StreamTarget;
  env: RuntimeEnvironment;
  signal?: AbortSignal;
}

export async function runViewCommand(args: readonly string[], io: ViewIO): Promise<number> {
  try {
    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
      await message(io.stdout, usage.trimEnd());
      return 0;
    }
    if (args[0] !== "view") throw new Error("expected the view command; use laqu --help");
    let path: string | undefined;
    let plain = false;
    let maxRows = 12;
    let maxTasks = 1000;
    let literal = false;
    for (let index = 1; index < args.length; index++) {
      const arg = args[index]!;
      if (!literal && arg === "--") {
        literal = true;
        continue;
      }
      if (!literal && (arg === "--help" || arg === "-h")) {
        await message(io.stdout, usage.trimEnd());
        return 0;
      }
      if (!literal && arg === "--plain") {
        plain = true;
        continue;
      }
      if (!literal && (arg === "--max-rows" || arg === "--max-tasks")) {
        const value = args[++index];
        const number = Number(value);
        if (
          value === undefined ||
          !/^\d+$/u.test(value) ||
          !Number.isSafeInteger(number) ||
          number < 1 ||
          number > 100_000
        )
          throw new Error(`${arg} requires an integer between 1 and 100000`);
        if (arg === "--max-rows") maxRows = number;
        else maxTasks = number;
        continue;
      }
      if (!literal && arg.startsWith("-") && arg !== "-") throw new Error(`unknown option ${arg}`);
      if (path !== undefined) throw new Error("view accepts one input file");
      path = arg;
    }
    if ((path === undefined || path === "-") && io.stdin.isTTY === true)
      throw new Error("provide an input file or pipe NDJSON to stdin");
    const input = path === undefined || path === "-" ? io.stdin : createReadStream(path);
    try {
      await view(input, io, plain, maxRows, maxTasks);
    } finally {
      input.destroy();
    }
    return 0;
  } catch (error) {
    if (io.signal?.aborted === true) return 130;
    try {
      await message(io.stderr, `laqu: ${error instanceof Error ? error.message : "viewer failed"}`);
    } catch {
      /* Output failure already determines exit status. */
    }
    return 2;
  }
}

async function view(
  input: Readable,
  io: ViewIO,
  plain: boolean,
  maxRows: number,
  maxTasks: number,
): Promise<void> {
  const live =
    !plain && io.stderr.isTTY === true && io.env["CI"] === undefined && io.env["TERM"] !== "dumb";
  const columns = () => Math.max(1, Math.min(1000, io.stderr.columns ?? 80));
  const rows = () => Math.max(1, Math.min(io.stderr.rows ?? maxRows, maxRows));
  const state = new ViewState(maxTasks);
  const theme = compileTheme({ useColor: live && io.env["NO_COLOR"] === undefined });
  const base = live
    ? new AnsiLiveRenderer(theme, columns, rows, ["eta", "rate", "elapsed"])
    : new PlainLogRenderer(theme, undefined, undefined, ["eta", "rate", "elapsed"]);
  const clean = (frame: Frame): Frame => {
    const text = (value: string) =>
      value.replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#[");
    if (frame.kind === "plain") return { kind: "plain", lines: frame.lines.map(text) };
    if (frame.kind === "live")
      return {
        ...frame,
        lines: frame.lines.map(text),
        scrollbackLines: frame.scrollbackLines.map(text),
      };
    return frame;
  };
  const renderer: Renderer = {
    render: (snapshot) => clean(base.render(snapshot)),
    finalize: (snapshot) => {
      const frame = base.render(snapshot);
      const summary = state.summaryText(snapshot);
      return clean(
        frame.kind === "live"
          ? {
              ...frame,
              scrollbackLines: [
                ...frame.scrollbackLines,
                ...summary.flatMap((line) => wrapToColumns(line, columns())),
              ],
            }
          : { kind: "plain", lines: [...(frame.kind === "plain" ? frame.lines : []), ...summary] },
      );
    },
  };
  const coordinator = new OutputCoordinator(io.stderr, renderer, live);
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deliveryFailure: { error: unknown } | undefined;
  const flush = async () => {
    clearTimeout(timer);
    timer = undefined;
    if (dirty) {
      dirty = false;
      coordinator.render(state.snapshot());
    }
    await coordinator.flush();
  };
  const backgroundFlush = () => {
    void flush().catch((error: unknown) => {
      deliveryFailure ??= { error };
      input.destroy();
    });
  };
  const onAbort = () => input.destroy();
  const target = io.stderr as unknown as {
    on?(event: string, listener: () => void): unknown;
    off?(event: string, listener: () => void): unknown;
  };
  const onResize = () => {
    coordinator.invalidateLiveLayout(columns());
    dirty = true;
    backgroundFlush();
  };
  let original: { error: unknown } | undefined;
  try {
    io.signal?.addEventListener("abort", onAbort, { once: true });
    io.signal?.throwIfAborted();
    if (live && target.on !== undefined && target.off !== undefined) target.on("resize", onResize);
    let count = 0;
    for await (const record of readEventRecords(input)) {
      io.signal?.throwIfAborted();
      try {
        state.apply(record.event, record.bytes);
      } catch (error) {
        throw new Error(
          `line ${record.line}: ${error instanceof Error ? error.message : "invalid event state"}`,
        );
      }
      dirty = true;
      if (++count % 32 === 0) await flush();
      else timer ??= setTimeout(backgroundFlush, 67);
    }
    io.signal?.throwIfAborted();
    if (deliveryFailure !== undefined) throw deliveryFailure.error;
    await flush();
  } catch (error) {
    original = { error };
  } finally {
    clearTimeout(timer);
    io.signal?.removeEventListener("abort", onAbort);
    if (live) target.off?.("resize", onResize);
    try {
      coordinator.finalize(state.snapshot());
      await coordinator.close();
    } catch (error) {
      original ??= { error };
    }
  }
  if (deliveryFailure !== undefined) throw deliveryFailure.error;
  if (original !== undefined) throw original.error;
}

async function message(target: StreamTarget, text: string): Promise<void> {
  const renderer: Renderer = { render: (_snapshot: RuntimeSnapshot) => ({ kind: "none" }) };
  const output = new OutputCoordinator(target, renderer, false);
  output.writeFrame({
    kind: "plain",
    lines: text
      .split("\n")
      .map((line) =>
        sanitizeText(line).replaceAll("::", ":\u200b:").replaceAll("##[", "#\u200b#["),
      ),
  });
  await output.close();
}
