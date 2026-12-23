const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
const { build } = require('esbuild');
const path = require('node:path');
const fs = require('node:fs/promises');
let bundled;
const root = path.resolve(__dirname, '../..');
async function createWorkerHarness(options = {}) {
  bundled ||= build({ entryPoints: [path.join(root, 'tests/fixtures/buzzer-worker.ts')], bundle: true,
    format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers'], write: false });
  const result = await bundled;
  const worker = { name: 'buzzer-local', modules: true, script: result.outputFiles[0].text,
    compatibilityDate: '2026-09-07', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { BUZZER_ROOMS: { className: 'BuzzerRoom', useSQLite: true } },
    bindings: { SYNTHETIC_HOST: Boolean(options.syntheticHost) },
    // All service bindings are simulated. No request can reach a live CAIL service.
    outboundService: () => new Response('Network disabled in local tests', { status: 503 }),
    serviceBindings: { ASSETS: async req => {
      if (!options.assets) return new Response('Synthetic app', { headers: { 'content-type': 'text/plain' } });
      let route = decodeURIComponent(new URL(req.url).pathname);
      if (route.includes('..')) return new Response('Not found', { status: 404 });
      if (route === '/') route = '/index.html';
      else if (route.endsWith('/')) route = route.slice(0, -1) + '.html';
      else if (!path.extname(route)) route += '.html';
      try {
        const body = await fs.readFile(path.join(options.assets, route));
        const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' }[path.extname(route)] || 'application/octet-stream';
        return new Response(body, { headers: { 'content-type': mime, 'cache-control': 'no-store' } });
      } catch { return new Response('Not found', { status: 404 }); }
    } },
  };
  const mf = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', port: options.port || 0, cf: false, resourcePersistencePath: options.persistence, unsafeInspectDurableObjects: true, workers: [worker] }));
  await mf.ready;
  const origin = 'http://localhost';
  const request = async (route, token, data, headers = {}) => {
    const response = await mf.dispatchFetch(origin + '/api/buzzer/' + route, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(data === undefined ? {} : { origin, 'content-type': 'application/json' }), ...headers },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, ...(await response.json()) };
  };
  return { mf, request, create: () => request('rooms', null, {}, { cookie: '__Host-jeopardy-session=synthetic-host' }),
    storage: code => mf.unsafeGetDurableObjectStorage('buzzer-local', 'BuzzerRoom', { name: code }) };
}
module.exports = { createWorkerHarness };
