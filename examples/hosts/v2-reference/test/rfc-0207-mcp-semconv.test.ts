/**
 * RFC 0207 §D.12 — `OPENWOP_OTEL_MCP_SEMCONV` (mcp-client.ts → telemetry.ts).
 * The suite's otel-mcp-semconv-projection witnesses the rule against its own
 * collector; this file pins the host's half with a capture listener:
 *   - a run's outbound tools/call exports one CLIENT span with the mcp.* /
 *     gen_ai.* attributes and both version stamps;
 *   - it carries no mcp.session.id and no tool arguments or result;
 *   - without the option no mcp.* span is exported;
 *   - an inbound A2A SendMessage exports its SERVER span on the trace named in
 *     Message.metadata.openwop.traceparent, not the transport header's, while
 *     the task it started still waits for input.
 */
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { McpFakeServer } from '@openwop/openwop-conformance/src/lib/mcp-fake-server.js';
import { startHost, type RunningHost } from '../src/server.js';
import { MCP_SEMCONV_REF } from '../src/telemetry.js';

interface Span { name: string; kind: number; attributes: Array<{ key: string; value: Record<string, unknown> }> }
const K = 'test-key-0207-semconv';
const H = { Authorization: `Bearer ${K}`, 'Content-Type': 'application/json', 'OpenWOP-Version': '2.0' };
const spans: Span[] = [];
const prior = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
let collector: Server;
let fake: McpFakeServer;
let on: RunningHost;
let off: RunningHost;

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> };
      for (const rs of body.resourceSpans) for (const ss of rs.scopeSpans) spans.push(...ss.spans);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
    });
  });
  await new Promise<void>((ok) => collector.listen(0, '127.0.0.1', () => ok()));
  const a = collector.address();
  process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  fake = new McpFakeServer();
  await fake.start(0);
  const base = { port: 0, dbPath: ':memory:', apiKey: K, devValidate: 'strict' as const, rateLimitPerMinute: 100_000, webhookAllowPrivate: true, mcpServers: new Map([['conformance', fake.endpoint()]]) };
  on = await startHost({ ...base, otelMcpSemconv: true });
  off = await startHost(base);
});
afterAll(async () => {
  await on.close(); await off.close(); await fake.stop();
  await new Promise<void>((ok) => collector.close(() => ok()));
  if (prior === undefined) delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT']; else process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = prior;
});

const attr = (s: Span, key: string): unknown => { const v = s.attributes.find((x) => x.key === key)?.value; return v?.['stringValue'] ?? (v?.['intValue'] !== undefined ? Number(v['intValue']) : undefined); };
async function mcpSpans(h: RunningHost): Promise<Span[]> {
  const B = `http://127.0.0.1:${h.port}`;
  const c = await fetch(`${B}/runs`, { method: 'POST', headers: H, body: JSON.stringify({ workflowId: 'conformance-mcp-client', inputs: { method: 'callTool', serverId: 'conformance', name: 'structured-echo', arguments: { nonce: randomUUID() } } }) });
  expect(c.status).toBe(201);
  const runId = ((await c.json()) as any).runId as string;
  for (let i = 0; i < 80 && !spans.some((s) => s.name === 'openwop.run' && attr(s, 'openwop.run_id') === runId); i++) await new Promise((r) => setTimeout(r, 50));
  return spans.filter((s) => attr(s, 'openwop.run_id') === runId && s.attributes.some((x) => x.key.startsWith('mcp.')));
}

describe('RFC 0207 §D.12 — OPENWOP_OTEL_MCP_SEMCONV', () => {
  it('a run\'s tools/call exports a stamped CLIENT span without session id or content', async () => {
    const mine = await mcpSpans(on);
    const call = mine.find((s) => attr(s, 'mcp.method.name') === 'tools/call');
    expect(call).toBeDefined();
    expect(call!.name).toBe('tools/call structured-echo');
    expect(call!.kind).toBe(3);
    expect(attr(call!, 'gen_ai.tool.name')).toBe('structured-echo');
    expect(attr(call!, 'gen_ai.operation.name')).toBe('execute_tool');
    expect(attr(call!, 'mcp.protocol.version')).toBe('2026-07-28');
    for (const s of mine) {
      expect(attr(s, 'openwop.otel.mcp_mapping_version')).toBe('0');
      expect(attr(s, 'openwop.otel.mcp_semconv_ref')).toBe(MCP_SEMCONV_REF);
      const keys = s.attributes.map((x) => x.key);
      expect(keys).not.toContain('mcp.session.id');
      expect(keys).not.toContain('gen_ai.tool.call.arguments');
      expect(keys).not.toContain('gen_ai.tool.call.result');
    }
  });

  it('exports no mcp.* span without the option', async () => {
    expect(await mcpSpans(off)).toEqual([]);
  });
});

describe('RFC 0207 — the inbound A2A server span', () => {
  const tp = (): { traceId: string; header: string } => { const t = randomUUID().replace(/-/g, ''); return { traceId: t, header: `00-${t}-${randomUUID().replace(/-/g, '').slice(0, 16)}-01` }; };
  it('is on the metadata trace, not the header trace', async () => {
    const T = tp(); const Hd = tp();
    const r = await fetch(`http://127.0.0.1:${off.port}/a2a/jsonrpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${K}`, 'Content-Type': 'application/json', 'A2A-Version': '1.0', traceparent: Hd.header },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: `m-${randomUUID()}`, role: 'ROLE_USER', parts: [{ text: 'hi' }], metadata: { openwop: { traceparent: T.header } } } } }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).result?.task?.status?.state).toBe('TASK_STATE_INPUT_REQUIRED');
    for (let i = 0; i < 60 && !spans.some((s) => (s as any).traceId === T.traceId); i++) await new Promise((ok) => setTimeout(ok, 50));
    const onT = spans.filter((s) => (s as any).traceId === T.traceId);
    expect(onT.map((s) => s.name)).toContain('a2a SendMessage');
    expect(spans.filter((s) => (s as any).traceId === Hd.traceId)).toEqual([]);
  });
});
