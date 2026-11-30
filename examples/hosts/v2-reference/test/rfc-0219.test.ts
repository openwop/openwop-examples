/**
 * RFC 0219 — the client-version floor (config.ts, discovery.ts, router.ts).
 * The suite's v2-client-version witnesses the rules; this file pins the
 * host's half of OPENWOP_MIN_CLIENT_VERSION:
 *   - by default the host advertises `minClientVersion: "1.0"` and refuses a
 *     lower OpenWOP-Client-Version with client_version_unsupported;
 *   - with `none` it advertises no floor and refuses no client version;
 *   - any other value that is not `<major>.<minor>` fails boot.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { startHost, type RunningHost } from '../src/server.js';

const K = 'test-key-0219';
const H = { Authorization: `Bearer ${K}`, 'OpenWOP-Version': '2.0' };
let floored: RunningHost;
let open: RunningHost;

beforeAll(async () => {
  floored = await startHost({ port: 0, dbPath: ':memory:', apiKey: K, rateLimitPerMinute: 100_000 });
  open = await startHost({ port: 0, dbPath: ':memory:', apiKey: K, rateLimitPerMinute: 100_000, minClientVersion: null });
});
afterAll(async () => {
  await floored.close();
  await open.close();
});

const base = (h: RunningHost): string => `http://127.0.0.1:${h.port}`;
const discovery = async (h: RunningHost): Promise<any> => (await (await fetch(`${base(h)}/.well-known/openwop`, { headers: { 'OpenWOP-Version': '2.0' } })).json()) as any;
const runs = (h: RunningHost, client: string): Promise<Response> => fetch(`${base(h)}/runs`, { headers: { ...H, 'OpenWOP-Client-Version': client } });

describe('RFC 0219 — OPENWOP_MIN_CLIENT_VERSION', () => {
  it('the default floor is advertised and a lower client is refused', async () => {
    expect((await discovery(floored)).minClientVersion).toBe('1.0');
    const r = await runs(floored, '0.9');
    expect(r.status).toBe(426);
    expect(((await r.json()) as any).code).toBe('client_version_unsupported');
    expect((await runs(floored, '1.0.3')).status).toBe(200);
  });

  it('none advertises no floor and refuses no client version', async () => {
    expect('minClientVersion' in (await discovery(open))).toBe(false);
    expect((await runs(open, '0.1')).status).toBe(200);
  });

  it('parses none and <major>.<minor>, and refuses anything else at boot', () => {
    const prior = process.env['OPENWOP_MIN_CLIENT_VERSION'];
    try {
      process.env['OPENWOP_MIN_CLIENT_VERSION'] = 'none';
      expect(loadConfig().minClientVersion).toBeNull();
      process.env['OPENWOP_MIN_CLIENT_VERSION'] = '2.3';
      expect(loadConfig().minClientVersion).toBe('2.3');
      for (const bad of ['2', '2.3.1', '02.3', 'latest']) {
        process.env['OPENWOP_MIN_CLIENT_VERSION'] = bad;
        expect(() => loadConfig(), bad).toThrow(/OPENWOP_MIN_CLIENT_VERSION/);
      }
    } finally {
      if (prior === undefined) delete process.env['OPENWOP_MIN_CLIENT_VERSION']; else process.env['OPENWOP_MIN_CLIENT_VERSION'] = prior;
    }
  });
});
