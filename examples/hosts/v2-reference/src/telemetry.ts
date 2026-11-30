/**
 * telemetry.md (RFC 0262) — OTLP trace export, the `telemetry` family.
 *
 *   - Every run exports a span named `openwop.run` carrying `openwop.run_id` and
 *     `openwop.workflow_id`, ended when the run reaches a terminal event.
 *   - Every node execution exports a span named `openwop.node.<typeId>` carrying
 *     `openwop.run_id`, `openwop.node_id`, `openwop.node_type` and the zero-based
 *     `openwop.node_attempt`, as a child of the run's span.
 *   - A run created with a valid W3C `traceparent` exports its spans in that
 *     trace: the run span's parent is the caller's span.
 *   - No span name, attribute or resource attribute carries credential material.
 *     Every value is an id, a type or a count the run log already holds. Inputs,
 *     outputs and resolved secrets are never read.
 *
 * Built from the event bus, so the executor is untouched and the spans say what
 * the log says. Span ids are DERIVED (sha-256 of run, node and attempt), so a run
 * that crosses a restart still exports one tree. The exporter is OTLP/HTTP-JSON
 * over `fetch`, with no SDK, matching this host's node:http + node:crypto
 * footprint.
 *
 * RFC 0207 §D.12, under `OPENWOP_OTEL_MCP_SEMCONV`: each outbound MCP request a run
 * makes (mcp-client.ts `mcp-exchange`) is a CLIENT span on the run's trace, projected
 * onto the OTel MCP client-span conventions at MCP_SEMCONV_REF: `mcp.method.name`,
 * `mcp.protocol.version`, `gen_ai.operation.name` and `gen_ai.tool.name` for a
 * `tools/call`, `server.address`/`server.port`, plus the two version stamps. Never
 * `mcp.session.id` (2026-07-28 is stateless) and never the opt-in content
 * attributes `gen_ai.tool.call.arguments` / `.result`.
 *
 * RFC 0207: an inbound A2A request that carried a valid trace context (a2a-server.ts
 * `a2a-exchange`) is a SERVER span named for its method, a child of the span it
 * adopted, so the adopted trace is observable while the run it started still runs.
 *
 * Off unless the operator sets the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (or
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`). Discovery advertises `telemetry` only
 * then, because the family's presence is the claim that the host exports.
 */
import { createHash } from 'node:crypto';
import type { AppendedEvent, Host } from './host.js';
import type { A2aExchange } from './a2a-server.js';
import type { McpExchange } from './mcp-client.js';
import { parseTraceparent, runTraceContext } from './trace-context.js';

/** The upstream commit the MCP projection follows (reference/reports/mcp-client-span.md there). */
export const MCP_SEMCONV_REF = 'open-telemetry/semantic-conventions-genai@81b5d438519f868a186bff088d9de24aefdb2f6b';

/** The transports this exporter speaks (`telemetry.otlp.protocols`). */
export const OTLP_PROTOCOLS = ['http/json'] as const;

/** Where traces go: the signal-specific endpoint as given, else `<base>/v1/traces` (OTLP exporter spec). */
export function tracesEndpoint(env: NodeJS.ProcessEnv = process.env): string | null {
  const specific = env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']?.trim();
  if (specific) return specific;
  const base = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
  return base ? `${base.replace(/\/+$/, '')}/v1/traces` : null;
}

export const telemetryEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => tracesEndpoint(env) !== null;

const hex = (input: string, bytes: number): string => createHash('sha256').update(input).digest('hex').slice(0, bytes * 2);
const nanos = (iso: string): string => `${BigInt(Date.parse(iso)) * 1_000_000n}`;
type AttrValue = string | number;
const attrs = (o: Record<string, AttrValue>): Array<{ key: string; value: Record<string, unknown> }> =>
  Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: String(v) } : { stringValue: v } }));

interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: ReturnType<typeof attrs>;
  status: { code: number };
}

/** The run's trace: the caller's when it came with a valid `traceparent`, else one derived from the run id. */
function runTrace(host: Host, runId: string): { traceId: string; parentSpanId?: string } {
  const row = host.store.getRun(runId);
  const tc = row ? runTraceContext(row.options_json) : null;
  const parsed = tc ? parseTraceparent(tc.traceparent) : null;
  if (parsed && tc) return { traceId: parsed.traceId, parentSpanId: tc.traceparent.trim().split('-')[2]! };
  return { traceId: hex(`openwop.run:${runId}`, 16) };
}

/**
 * Start exporting. Returns a stop function that flushes what is buffered. A
 * failed export is dropped and never fails a run (telemetry is observability,
 * not the log).
 */
export function startTelemetry(host: Host): () => Promise<void> {
  const endpoint = tracesEndpoint();
  if (endpoint === null) return async () => {};
  const runStart = new Map<string, string>();
  const nodeStart = new Map<string, { at: string; typeId: string; attempt: number }>();
  let buffer: Span[] = [];
  let timer: NodeJS.Timeout | null = null;
  const inflight = new Set<Promise<unknown>>();

  const flush = (): void => {
    timer = null;
    if (buffer.length === 0) return;
    const spans = buffer; buffer = [];
    const body = {
      resourceSpans: [{
        resource: { attributes: attrs({ 'service.name': 'openwop-host-v2-reference', 'telemetry.sdk.name': 'openwop-v2-reference', 'telemetry.sdk.language': 'nodejs' }) },
        scopeSpans: [{ scope: { name: 'openwop.v2-reference' }, spans }],
      }],
    };
    const p = fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then((r) => r.body?.cancel())
      .catch(() => undefined)
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };
  const push = (span: Span): void => {
    buffer.push(span);
    timer ??= setTimeout(flush, 50);
  };

  const onEvent = ({ run, doc }: AppendedEvent): void => {
    const runId = run.runId;
    const p = (doc.payload ?? {}) as Record<string, unknown>;
    if (doc.type === 'run.started') { runStart.set(runId, doc.timestamp); return; }
    if (doc.type === 'node.started' && doc.nodeId) {
      nodeStart.set(`${runId}\u0000${doc.nodeId}`, { at: doc.timestamp, typeId: String(p['typeId'] ?? 'unknown'), attempt: typeof p['attempt'] === 'number' ? p['attempt'] : 0 });
      return;
    }
    const trace = (): { traceId: string; parentSpanId?: string } => runTrace(host, runId);
    if ((doc.type === 'node.completed' || doc.type === 'node.failed' || doc.type === 'node.cancelled') && doc.nodeId) {
      const key = `${runId}\u0000${doc.nodeId}`;
      const started = nodeStart.get(key);
      if (!started) return;
      nodeStart.delete(key);
      push({
        traceId: trace().traceId,
        spanId: hex(`openwop.node:${runId}:${doc.nodeId}:${started.attempt}:${started.at}`, 8),
        parentSpanId: hex(`openwop.run:${runId}`, 8),
        name: `openwop.node.${started.typeId}`,
        kind: 1,
        startTimeUnixNano: nanos(started.at),
        endTimeUnixNano: nanos(doc.timestamp),
        attributes: attrs({ 'openwop.run_id': runId, 'openwop.node_id': doc.nodeId, 'openwop.node_type': started.typeId, 'openwop.node_attempt': started.attempt }),
        status: { code: doc.type === 'node.failed' ? 2 : 1 },
      });
      return;
    }
    if (doc.type === 'run.completed' || doc.type === 'run.failed' || doc.type === 'run.cancelled') {
      const row = host.store.getRun(runId);
      const t = trace();
      push({
        traceId: t.traceId,
        spanId: hex(`openwop.run:${runId}`, 8),
        ...(t.parentSpanId ? { parentSpanId: t.parentSpanId } : {}),
        name: 'openwop.run',
        kind: 2,
        startTimeUnixNano: nanos(runStart.get(runId) ?? row?.created_at ?? doc.timestamp),
        endTimeUnixNano: nanos(doc.timestamp),
        attributes: attrs({ 'openwop.run_id': runId, 'openwop.workflow_id': row?.workflow_id ?? 'unknown' }),
        status: { code: doc.type === 'run.failed' ? 2 : 1 },
      });
      runStart.delete(runId);
    }
  };
  const onMcp = (ex: McpExchange): void => {
    const tp = ex.traceparent !== null ? parseTraceparent(ex.traceparent) : null;
    const server = new URL(ex.serverUrl);
    const port = Number(server.port || (server.protocol === 'https:' ? 443 : 80));
    push({
      traceId: tp?.traceId ?? runTrace(host, ex.runId).traceId,
      spanId: tp ? ex.traceparent!.trim().split('-')[2]! : hex(`openwop.mcp:${ex.runId}:${ex.method}:${ex.startedAt}`, 8),
      parentSpanId: hex(`openwop.run:${ex.runId}`, 8),
      name: ex.toolName !== undefined ? `${ex.method} ${ex.toolName}` : ex.method,
      kind: 3,
      startTimeUnixNano: nanos(ex.startedAt),
      endTimeUnixNano: nanos(ex.endedAt),
      attributes: attrs({
        'openwop.run_id': ex.runId,
        'mcp.method.name': ex.method,
        'mcp.protocol.version': ex.revision,
        'jsonrpc.request.id': '1',
        ...(ex.toolName !== undefined ? { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': ex.toolName } : {}),
        'server.address': server.hostname,
        'server.port': port,
        'openwop.otel.mcp_mapping_version': '0',
        'openwop.otel.mcp_semconv_ref': MCP_SEMCONV_REF,
      }),
      status: { code: ex.ok ? 1 : 2 },
    });
  };
  const onA2a = (ex: A2aExchange): void => {
    const tp = parseTraceparent(ex.traceparent);
    if (tp === null) return;
    push({
      traceId: tp.traceId,
      spanId: hex(`openwop.a2a:${ex.traceparent}:${ex.method}:${ex.startedAt}`, 8),
      parentSpanId: ex.traceparent.trim().split('-')[2]!,
      name: `a2a ${ex.method}`,
      kind: 2,
      startTimeUnixNano: nanos(ex.startedAt),
      endTimeUnixNano: nanos(ex.endedAt),
      attributes: attrs({ 'rpc.system': 'jsonrpc', 'rpc.method': ex.method }),
      status: { code: ex.ok ? 1 : 2 },
    });
  };
  host.bus.on('event', onEvent);
  host.bus.on('mcp-exchange', onMcp);
  host.bus.on('a2a-exchange', onA2a);
  return async () => {
    host.bus.off('event', onEvent);
    host.bus.off('mcp-exchange', onMcp);
    host.bus.off('a2a-exchange', onA2a);
    if (timer) { clearTimeout(timer); flush(); }
    await Promise.all([...inflight]);
  };
}
