/**
 * RFC 0200 §A.4 — `OPENWOP_AUTH_OIDC_ONLY`. The suite's
 * v2-protected-resource-metadata `mcp-mount-prm` leg runs only on a host whose
 * every advertised lane is oauth2/oidc. This file pins the host's half:
 *   - the discovery document advertises the `oidc` lane alone;
 *   - a stored credential (the API key) no longer opens anything;
 *   - the MCP mount answers an unauthenticated call 401 with `resource_metadata`;
 *   - the option without an issuer fails boot.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MCP_MOUNT_PATH } from '../src/mcp-server.js';
import { startHost, type RunningHost } from '../src/server.js';

const K = 'test-key-0200-oidc-only';
// Never fetched here: no JWT is presented, so the lane's JWKS is never read.
const ISSUER = 'http://127.0.0.1:9/issuer';
let running: RunningHost;
let B = '';

beforeAll(async () => {
  running = await startHost({ port: 0, dbPath: ':memory:', apiKey: K, devValidate: 'strict', rateLimitPerMinute: 100_000, oidcIssuerUrl: ISSUER, oidcOnly: true });
  B = `http://127.0.0.1:${running.port}`;
});
afterAll(async () => { await running.close(); });

describe('RFC 0200 §A.4 — OPENWOP_AUTH_OIDC_ONLY', () => {
  it('advertises the oidc lane alone', async () => {
    const d = await (await fetch(`${B}/.well-known/openwop`, { headers: { 'OpenWOP-Version': '2.0' } })).json() as any;
    expect(d.auth.lanes.map((l: any) => l.lane)).toEqual(['oidc']);
    expect(d.auth.lanes[0].issuers).toEqual([ISSUER]);
  });

  it('refuses the API key', async () => {
    const r = await fetch(`${B}/runs`, { headers: { Authorization: `Bearer ${K}`, 'OpenWOP-Version': '2.0' } });
    expect(r.status).toBe(401);
  });

  it('the MCP mount challenges an unauthenticated call with resource_metadata', async () => {
    const r = await fetch(`${B}${MCP_MOUNT_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2026-07-28' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Bearer .*resource_metadata="[^"]+"/);
  });

  it('fails boot without an issuer', () => {
    expect(() => loadConfig({ oidcOnly: true, oidcIssuerUrl: null })).toThrow(/OPENWOP_AUTH_OIDC_ONLY/);
  });
});
