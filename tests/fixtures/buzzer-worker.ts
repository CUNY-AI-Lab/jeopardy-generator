// Local test entry only. Production exports worker/index.ts, never this file.
import app from '../../worker/index';
export { BuzzerRoom } from '../../worker/buzzer-room';
const records = new Map<string, any>();
export default { fetch(incoming: Request, bindings: any) {
  const headers = new Headers(incoming.headers);
  if (bindings.SYNTHETIC_HOST) headers.set('cookie', '__Host-jeopardy-session=synthetic-host');
  const request = new Request(incoming, { headers });
  const env = { ...bindings, APP_ID: 'jeopardy', PUBLIC_ORIGIN: new URL(request.url).origin,
    RELEASE: 'isolated-worker-buzzer', LEGACY_ORIGIN: 'https://disabled.invalid',
    IDENTITY: { identities: async (token: string) => {
      if (request.headers.has('x-test-identity-down')) throw new Error('Synthetic identity outage');
      return token === 'synthetic-host' ? { ok: true, appJwt: 'synthetic-app', gatewayJwt: 'unused', workspaceJwt: 'synthetic-workspace' } : { ok: false, status: 401 };
    } },
    REQUEST_LIMIT: { limit: async () => ({ success: !request.headers.has('x-test-rate-limit') }) },
    WORK_ACCOUNTS: { register: async () => {}, fetch: async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (req.method === 'PUT') {
        const body = await req.json() as any, old = records.get(body.id);
        const item = { ...body, revision: (old?.revision || 0) + 1, createdAt: old?.createdAt || Date.now(), updatedAt: Date.now() };
        records.set(body.id, item); return Response.json({ item });
      }
      if (path === '/api/work/entries') return Response.json({ items: Array.from(records.values()), nextOffset: null });
      const item = records.get(path.split('/').pop()!);
      return Response.json(item ? { item } : { error: { message: 'Not found' } }, { status: item ? 200 : 404 });
    } },
    WORKSPACE: { fetch: async () => new Response('Synthetic workspace') },
    GATEWAY: { fetch: async () => Response.json({ error: 'Model calls disabled in local tests' }, { status: 503 }) },
  };
  return app.fetch(request, env);
} };
