import { json, type Identity, type SuiteEnv } from './suite';
type Reply = { status: number; body: Record<string, unknown> };
interface RoomStub {
  create(code: string, hostHash: string): Promise<Reply>;
  command(action: string, tokenHash: string, data: Record<string, unknown>, newParticipantHash?: string): Promise<Reply>;
}
export interface BuzzerEnv extends SuiteEnv { BUZZER_ROOMS?: { getByName(name: string): RoomStub } }
const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
const digest = async (token: string) => token ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))), b => b.toString(16).padStart(2, '0')).join('') : '';
const fail = (error: string, status: number) => json({ error }, status);
async function body(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw Object.assign(new Error('Use JSON'), { status: 415 });
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error('A JSON object is required'), { status: 400 });
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) { const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength; if (size > 4096) { await reader.cancel(); throw Object.assign(new Error('Request too large'), { status: 413 }); }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid JSON request');
    return data;
  } catch (error) { if ((error as any).status) throw error; throw Object.assign(new Error('Invalid JSON request'), { status: 400 }); }
}

export async function buzzerApi(request: Request, env: BuzzerEnv, identity: Identity | null = null): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.headers.get('sec-fetch-site') === 'cross-site' ||
    (request.headers.has('origin') && request.headers.get('origin') !== env.PUBLIC_ORIGIN) ||
    (request.method === 'POST' && request.headers.get('origin') !== env.PUBLIC_ORIGIN)) return fail('Use the buzzer on this site', 403);
  if (!env.BUZZER_ROOMS) return fail('Remote buzzing is unavailable on this host.', 503);
  if (path === '/api/buzzer/status' && request.method === 'GET') return json({ available: true, protocol: 1, storage: 'durable-object', release: env.RELEASE });
  const create = path === '/api/buzzer/rooms';
  const match = /^\/api\/buzzer\/rooms\/([A-F0-9]{6})(?:\/(join|prepare|open|lock|buzz|score|dismiss|close))?$/.exec(path);
  if (!create && !match) return fail('Buzzer endpoint not found', 404);
  const action = create ? 'create' : match![2] || 'read';
  if (request.method !== (action === 'read' ? 'GET' : 'POST')) return fail('Method not allowed', 405);
  if (create && !identity) return fail('Sign in with CUNY to start a room.', 401);
  const authorization = request.headers.get('authorization') || '';
  if (authorization && !/^Bearer [a-f0-9]{64}$/.test(authorization)) return fail('Join the room first', 401);
  const token = authorization.slice(7);
  if (!create && action !== 'join' && !token) return fail('Join the room first', 401);
  try {
    if (create || action === 'join' && !token) {
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!(await env.REQUEST_LIMIT.limit({ key: `buzzer:${action}:${ip}` })).success) return fail('Try again shortly', 429);
    }
    const data = action === 'read' ? {} : await body(request);
    if (create) {
      const hostToken = secret(), hostHash = await digest(hostToken);
      for (let attempt = 0; attempt < 3; attempt++) {
        const code = secret().slice(0, 6).toUpperCase();
        const result = await env.BUZZER_ROOMS.getByName(code).create(code, hostHash);
        if (result.status === 201) return json({ ...result.body, hostToken }, 201);
        if (result.status !== 409) return json(result.body, result.status);
      }
      return fail('Could not start a room. Try again.', 503);
    }
    const participantToken = action === 'join' && !token ? secret() : token;
    const result = await env.BUZZER_ROOMS.getByName(match![1]).command(action, await digest(token), data,
      action === 'join' && !token ? await digest(participantToken) : '');
    return json({ ...result.body, ...(action === 'join' && result.status < 300 ? { token: participantToken } : {}) }, result.status);
  } catch (error) {
    const status = (error as any).status;
    return status ? fail((error as Error).message, status) : fail('The buzzer is temporarily unavailable. Try again.', 503);
  }
}
