import { recordedMetrics } from "./event-decoder.js";
import { locationFields } from "./task-location.js";
import { causeFields } from "./journal.js";
import { createHash } from "node:crypto";
import { readEventRecords, Verifier, type Source } from "./verify.js";
export interface TraceOptions {
  logs?: boolean;
  messages?: boolean;
  titles?: boolean;
  environment?: boolean;
  locations?: boolean;
}
function hex(data: string[], size: number) {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, size);
  return /^0+$/u.test(hash) ? hash.slice(1) + "1" : hash;
}
function ns(ms: number) {
  return BigInt(Math.trunc(ms)) * 1000000n + BigInt(Math.round((ms % 1) * 1e6));
}
function attr(key: string, value: string | number) {
  return {
    key,
    value: typeof value === "string" ? { stringValue: value } : { doubleValue: value },
  };
}
type Attribute = ReturnType<typeof attr>;
export interface TraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attribute[];
  status: { code: number };
  links?: { traceId: string; spanId: string }[];
  events?: { timeUnixNano: string; name: string; attributes: Attribute[] }[];
}
export async function* exportTraceRecords(
  source: Source,
  options: TraceOptions = {},
): AsyncGenerator<TraceSpan> {
  const state = new Verifier();
  const starts = new Map<string, string>();
  const steps = new Map<string, string>();
  const deps = new Map<string, readonly string[]>();
  let synthetic = false;
  let anchor = 0n,
    traceId = "";
  for await (const { event: e } of readEventRecords(source, {}, state, "native")) {
    if (e.type === "run.started") {
      if (e.legacy) throw new Error("native recording required");
      anchor = ns(e.createdAt) - ns(e.elapsedMs);
      traceId = hex([e.runId], 32);
    }
    if (e.origin) synthetic = true;
    const time = anchor + ns(e.elapsedMs);
    if (time < 0n || time > 18446744073709551615n) throw new Error("timestamp outside OTLP range");
    const now = time.toString();
    const id = (key: string) => hex([e.runId, e.producerId, key], 16);
    function span(
      key: string,
      name: string,
      parent: string | undefined,
      status: string,
      attributes: Attribute[],
    ): TraceSpan {
      const start = starts.get(key);
      if (start === undefined) throw new Error("missing span start");
      starts.delete(key);
      attributes.push(
        attr("laqu.status", status),
        attr("laqu.producer", e.origin?.producerId ?? e.producerId),
      );
      if (synthetic) attributes.push(attr("laqu.timeline", "synthetic"));
      if (e.origin) {
        attributes.push(
          attr("laqu.origin.sequence", e.origin.sequence),
          attr("laqu.origin.elapsed_ms", e.origin.elapsedMs),
        );
        if (e.origin.causes?.length)
          attributes.push(attr("laqu.origin.causes", JSON.stringify(causeFields(e.origin.causes))));
      }
      return {
        traceId,
        spanId: id(key),
        ...(parent && { parentSpanId: id(parent) }),
        name,
        kind: 1,
        startTimeUnixNano: start,
        endTimeUnixNano: now,
        attributes,
        status: { code: status === "failed" ? 2 : status === "succeeded" ? 1 : 0 },
      };
    }
    switch (e.type) {
      case "run.started":
        starts.set("run", now);
        break;
      case "workflow.declared":
        for (const s of e.steps) deps.set(JSON.stringify([e.sequence, s.id]), s.dependsOn);
        break;
      case "task.started": {
        starts.set(e.task.id, now);
        if (e.task.workflowStep)
          steps.set(JSON.stringify([e.planSequence, e.task.workflowStep.stepId]), id(e.task.id));
        break;
      }
      case "attempt.started":
        starts.set(e.id + "/" + e.attempt, now);
        break;
      case "attempt.finished":
        yield span(e.id + "/" + e.attempt, "laqu.attempt", e.id, e.outcome, [
          attr("laqu.attempt", e.attempt),
        ]);
        break;
      case "task.finished": {
        const t = e.task,
          s = t.workflowStep,
          attributes = [attr("laqu.task.id", t.id)];
        if (options.messages === true) {
          if (t.message !== undefined) attributes.push(attr("laqu.message", t.message));
          if (t.detail !== undefined) attributes.push(attr("laqu.detail", t.detail));
        }
        if (options.locations === true && t.location)
          attributes.push(attr("laqu.location", JSON.stringify(locationFields(t.location))));
        const record = span(
          t.id,
          options.titles === true && t.title ? t.title : "laqu.task",
          t.parentId ?? "run",
          t.status,
          attributes,
        );
        if (s) {
          const plan = state.plans.get(s.planSequence!)!;
          attributes.push(
            attr("laqu.workflow", s.workflowKey),
            attr("laqu.step", s.stepId),
            attr("laqu.invocation", plan.invocationKey),
            attr("laqu.workflow.path", JSON.stringify(plan.workflowPath)),
          );
          for (const [k, v] of Object.entries(recordedMetrics(t)))
            if (typeof v === "number") attributes.push(attr("laqu." + k, v));
          record.links = (deps.get(JSON.stringify([s.planSequence, s.stepId])) ?? []).flatMap(
            (k) => {
              const spanId = steps.get(JSON.stringify([s.planSequence, k]));
              return spanId ? [{ traceId, spanId }] : [];
            },
          );
        }
        yield record;
        break;
      }
      case "log.recorded":
        if (options.logs === true) {
          const key = "log/" + e.sequence;
          starts.set(key, now);
          yield {
            ...span(key, "laqu.log", "run", "recorded", []),
            events: [
              { timeUnixNano: now, name: "log", attributes: [attr("log.message", e.message)] },
            ],
          };
        }
        break;
      case "run.finished": {
        const attrs =
          options.environment === true
            ? Object.entries(state.env ?? {}).map(([k, v]) => attr("laqu.environment." + k, v))
            : [];
        yield span("run", "laqu.run", undefined, e.outcome, attrs);
        break;
      }
    }
  }
  if (state.integrity !== "verified") throw new Error("complete verified recording required");
}
export async function* traceJson(source: Source, options: TraceOptions) {
  let buffer =
    '{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"laqu"}}]},"scopeSpans":[{"scope":{"name":"@0disoft/laqu"},"spans":[';
  let first = true;
  for await (const span of exportTraceRecords(source, options)) {
    buffer += (first ? "" : ",") + JSON.stringify(span);
    first = false;
    if (buffer.length > 65536) {
      yield buffer;
      buffer = "";
    }
  }
  yield buffer + "] }]}]}\n";
}

export interface TraceBatchOptions extends TraceOptions {
  maxSpans?: number;
  maxBytes?: number;
}
function request(spans: TraceSpan[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [attr("service.name", "laqu")] },
        scopeSpans: [{ scope: { name: "@0disoft/laqu" }, spans }],
      },
    ],
  };
}
export async function* exportTraceBatches(source: Source, options: TraceBatchOptions = {}) {
  const { maxSpans = 1000, maxBytes = 1048576 } = options;
  if (
    !Number.isSafeInteger(maxSpans) ||
    maxSpans < 1 ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  )
    throw new Error("invalid batch limits");
  const overhead = Buffer.byteLength(JSON.stringify(request([])));
  let spans: TraceSpan[] = [],
    bytes = overhead;
  for await (const span of exportTraceRecords(source, options)) {
    const size = Buffer.byteLength(JSON.stringify(span));
    if (size + overhead > maxBytes) throw new Error("single span exceeds byte limit");
    if (spans.length && (spans.length === maxSpans || bytes + 1 + size > maxBytes)) {
      yield request(spans);
      spans = [];
      bytes = overhead;
    }
    bytes += size + Number(spans.length > 0);
    spans.push(span);
  }
  if (spans.length) yield request(spans);
}
