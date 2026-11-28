import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { build } from 'esbuild';

const FORBIDDEN_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

async function bundleForEdge(entryCode) {
  const result = await build({
    stdin: { contents: entryCode, resolveDir: process.cwd(), loader: 'js' },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'EdgeBundle',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    conditions: ['workerd', 'worker', 'import'],
    // No external modules: any Node built-in import will fail the bundle immediately
  });
  return result.outputFiles[0].text;
}

describe('Edge / Cloudflare Workers compatibility (without nodejs_compat)', () => {
  it('dist bundles contain zero Node.js built-in imports or requires', () => {
    const distUrl = new URL('../dist/', import.meta.url);
    const files = readdirSync(distUrl).filter((f) => f.endsWith('.js') || f.endsWith('.cjs'));
    assert.ok(files.length > 0);

    const importRe = /(?:^|\s)(?:import|export)\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/gm;
    const requireRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

    for (const file of files) {
      const code = readFileSync(new URL(file, distUrl), 'utf8');
      for (const re of [importRe, requireRe]) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(code)) !== null) {
          const spec = match[1];
          if (spec.startsWith('./') || spec.startsWith('../')) {
            continue;
          }
          const rootPkg = spec.replace(/^node:/, '').split('/')[0];
          assert.ok(
            !spec.startsWith('node:') && !FORBIDDEN_BUILTINS.has(rootPkg),
            `${file} references Node built-in "${spec}"`
          );
        }
      }
    }
  });

  it('bundles both entrypoints with esbuild (neutral/workerd) and runs in a Web-only sandbox', async () => {
    const code = await bundleForEdge(`
      import GeoEngine, {
        GeoEngine as NamedGeoEngine,
        generateHMACSignature,
        NetworkError,
        RateLimitError,
      } from './dist/index.js';
      import {
        IdentityService,
        IdentityTransientError,
        IdentityIntegrationError,
        isTransient,
      } from './dist/identity.js';
      export {
        GeoEngine,
        NamedGeoEngine,
        generateHMACSignature,
        NetworkError,
        RateLimitError,
        IdentityService,
        IdentityTransientError,
        IdentityIntegrationError,
        isTransient,
      };
    `);

    const calls = [];
    const sandbox = {
      URL,
      Headers,
      Request,
      Response,
      AbortController,
      AbortSignal,
      TextEncoder,
      TextDecoder,
      crypto: globalThis.crypto,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    const ctx = vm.createContext(sandbox);
    const vmGlobalThis = vm.runInContext('this', ctx);

    // Strict workerd-like fetch: rejects unless called with globalThis as receiver
    sandbox.fetch = async function strictFetch(url, init) {
      if (this !== vmGlobalThis) {
        throw new TypeError('Illegal invocation');
      }
      const urlStr = String(url);
      calls.push({ url: urlStr, method: init?.method, headers: init?.headers, body: init?.body });

      if (urlStr.endsWith('/v1/evaluate')) {
        return new Response(
          JSON.stringify({
            decision: 'ALLOW',
            matched_rule: null,
            default_applied: true,
            reason: 'DEFAULT_ACTION',
            signals: [],
            shadow_matches: [],
            meta: {
              config_version: 1,
              stale: false,
              config_age_s: 0,
              source: 'postgres',
              evaluated_at: new Date().toISOString(),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (urlStr.endsWith('/api/spatial/validate')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              inside: true,
              geofence_id: 'geo-edge-1',
              geofence_name: 'Edge Zone',
              latitude: 19.43,
              longitude: -99.13,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    vm.runInContext(code, ctx);
    const { GeoEngine, generateHMACSignature } = sandbox.EdgeBundle;

    // 1. Web Crypto HMAC matches Node's createHmac
    const ts = 1700000000000;
    const expectedSig = createHmac('sha256', 'sk_edge_test').update(String(ts)).digest('hex');
    const actualSig = await generateHMACSignature('sk_edge_test', ts);
    assert.equal(actualSig, expectedSig);

    // 2. GeoEngine client works without process/Buffer/node:*
    const client = new GeoEngine('sk_edge_test', { baseUrl: 'https://api.geoengine.dev' });

    const decision = await client.identity.evaluate({
      scope: 'login',
      subject: { user_id: 'edge-user-1' },
    });
    assert.equal(decision.decision, 'ALLOW');

    const spatialRes = await client.spatial.validatePoint('geo-edge-1', 19.43, -99.13);
    assert.equal(spatialRes.isInside(), true);

    // 3. AsyncIngester works with globalThis.setInterval/clearInterval
    const ingester = client.createAsyncIngester(10, 5, 1000);
    assert.equal(ingester.enqueue({ deviceId: 'dev-edge', latitude: 19.43, longitude: -99.13 }), true);
    await ingester.stop();

    assert.equal(calls.length, 3);
    assert.match(calls[1].headers['X-Signature'], /^[0-9a-f]{64}$/);
    assert.equal(calls[2].url, 'https://api.geoengine.dev/ingest');
    client.close();
  });
});
