import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newRoom, ROOM_LIFETIME, transition } from '../worker/buzzer-state';
import { applyBuzzerSnapshot, attachBuzzerRoom } from '../src/buzzerState';
import { initializeCategories, initializePlayers } from '../src/jeopardyDefaults';
import { createCueGate, playBuzzerCue } from '../src/buzzerSound';
import { buzzerPollDelay } from '../src/buzzerClient';
const { createWorkerHarness } = require('./helpers/buzzer-harness.cjs');

test('Worker routes order concurrent arrivals, deduplicate scores, reset clues and reconnect after eviction', async t => {
  const h = await createWorkerHarness(); t.after(() => h.mf.dispose());
  assert.equal((await h.request('status')).storage, 'durable-object');
  const created = await h.create(); assert.equal(created.status, 201);
  const path = `rooms/${created.room.code}`, host = created.hostToken;
  const alice = await h.request(path + '/join', null, { name: 'Synthetic Alice' });
  const bob = await h.request(path + '/join', null, { name: 'Synthetic Bob' });
  let room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  const roundId = room.round.id;
  await h.request(path + '/open', host, { roundId });
  const arrivals = await Promise.all([alice, bob].map(p => h.request(path + '/buzz', p.token, { roundId })));
  assert.ok(arrivals.every(r => r.status === 200));
  room = (await h.request(path, host)).room;
  assert.deepEqual(room.round.order.map((b: any) => b.position), [1, 2]);
  assert.equal(new Set(room.round.order.map((b: any) => b.participantId)).size, 2);
  const first = room.round.order[0].participantId, second = room.round.order[1].participantId;
  assert.equal((await h.request(path + '/score', host, { roundId, participantId: second, correct: true })).status, 409);
  await h.request(path + '/lock', host, { roundId });
  const retry = await h.request(path + '/buzz', alice.token, { roundId });
  assert.deepEqual(retry.room.round.order, room.round.order);
  await h.request(path + '/score', host, { roundId, participantId: first, correct: false });
  const scored = await Promise.all([1, 2].map(() => h.request(path + '/score', host, { roundId, participantId: second, correct: true })));
  assert.ok(scored.every(r => r.room.scores.length === 2));
  assert.deepEqual(scored[0].room.scores.map((s: any) => s.delta), [-200, 200]);
  assert.equal((await h.request(path + '/score', host, { roundId, participantId: second, correct: false })).status, 409);
  await h.mf.unsafeEvictDurableObject('buzzer-local', 'BuzzerRoom', { name: created.room.code });
  const restored = await h.request(path + '/join', alice.token, { name: 'Ignored name' });
  assert.equal(restored.participantId, alice.participantId);
  assert.equal(restored.token, alice.token);
  assert.deepEqual(restored.room.scores, scored[0].room.scores);
  const state: any = attachBuzzerRoom({ categories: initializeCategories(), players: initializePlayers(), currentPlayer: 0, finalJeopardyActive: false }, room.code);
  const applied = applyBuzzerSnapshot(state, restored.room);
  assert.equal(applyBuzzerSnapshot(JSON.parse(JSON.stringify(applied)), restored.room).players.reduce((sum, p) => sum + p.score, 0), 0);
  assert.deepEqual(applyBuzzerSnapshot(applied, restored.room), applied);
  assert.deepEqual(applied.players.map(p => p.score).sort((a,b) => a-b), [-200,200]);
  room = (await h.request(path + '/prepare', host, { clueKey: '0:1', value: 400 })).room;
  assert.deepEqual(room.round.order, []); assert.equal(room.round.firstBuzzId, null);
  assert.equal(room.round.state, 'locked'); assert.equal(room.participants.length, 2);
  assert.equal((await h.request(path + '/buzz', bob.token, { roundId })).status, 409);
  assert.equal((await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).status, 409);
  const response = await h.request(path, alice.token);
  assert.doesNotMatch(JSON.stringify(response), new RegExp(host + '|' + bob.token + '|tokenHash|hostHash'));
});

test('Worker keeps creation authenticated, validates capabilities and origin, and bounds inputs', async t => {
  const h = await createWorkerHarness(); t.after(() => h.mf.dispose());
  assert.equal((await h.request('rooms', null, {})).status, 401);
  assert.equal((await h.request('rooms', null, {}, { cookie: '__Host-jeopardy-session=synthetic-host', origin: 'https://other.example' })).status, 403);
  assert.equal((await h.request('rooms', null, {}, { cookie: '__Host-jeopardy-session=synthetic-host', 'x-test-rate-limit': '1' })).status, 429);
  const created = await h.create(), path = `rooms/${created.room.code}`, host = created.hostToken;
  assert.equal((await h.request(path)).status, 401);
  assert.equal((await h.request(path, 'bad')).status, 401);
  assert.equal((await h.request(path, '0'.repeat(64))).status, 401);
  assert.equal((await h.request(path, host, undefined, { origin: 'https://other.example' })).status, 403);
  assert.equal((await h.request(path + '/join', null, { name: 'A'.repeat(33) })).status, 400);
  assert.equal((await h.request(path + '/join', null, { name: 'A'.repeat(5000) })).status, 413);
  assert.equal((await h.request(path + '/join', null, { name: 'Alice' }, { 'x-test-rate-limit': '1' })).status, 429);
  const alice = await h.request(path + '/join', null, { name: 'Alice' });
  assert.equal((await h.request(path + '/join', null, { name: 'alice' })).status, 409);
  assert.equal((await h.request(path + '/prepare', alice.token, { clueKey: '0:0', value: 200 })).status, 403);
  assert.equal((await h.request(path + '/prepare', host, { clueKey: '6:0', value: 200 })).status, 400);
  for (let i = 1; i < 64; i++) assert.equal((await h.request(path + '/join', null, { name: `Player ${i}` })).status, 201);
  assert.equal((await h.request(path + '/join', null, { name: 'Overflow' })).status, 409);
  assert.equal((await h.request(path + '/close', alice.token, {})).status, 403);
  assert.equal((await h.request(path + '/close', host, {})).status, 200);
  assert.equal((await h.request(path, host)).status, 404);
  const sql = await h.storage(created.room.code);
  assert.deepEqual(await sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='room'"), []);
});

test('Worker polls do not write room state or depend on the identity service', async t => {
  const h = await createWorkerHarness(); t.after(() => h.mf.dispose());
  const created = await h.create(), path = `rooms/${created.room.code}`;
  const sql = await h.storage(created.room.code);
  const before = await sql.exec('SELECT state FROM room');
  for (let i = 0; i < 10; i++) {
    const result = await h.request(path, created.hostToken, undefined, { cookie: '__Host-jeopardy-session=synthetic-host', 'x-test-identity-down': '1' });
    assert.equal(result.status, 200); assert.equal(result.room.version, 0);
  }
  assert.deepEqual(await sql.exec('SELECT state FROM room'), before);
  assert.equal(buzzerPollDelay(created.room), 2000);
});

test('SQLite scores and reconnect tokens survive a complete local runtime restart', async t => {
  const persistence = await mkdtemp(join(tmpdir(), 'worker-buzzer-test-'));
  let h = await createWorkerHarness({ persistence });
  t.after(async () => { await h.mf.dispose(); await rm(persistence, { recursive: true, force: true }); });
  const created = await h.create(), path = `rooms/${created.room.code}`;
  const alice = await h.request(path + '/join', null, { name: 'Alice' });
  const prepared = await h.request(path + '/prepare', created.hostToken, { clueKey: '0:0', value: 200 });
  const roundId = prepared.room.round.id;
  await h.request(path + '/open', created.hostToken, { roundId });
  await h.request(path + '/buzz', alice.token, { roundId });
  const graded = await h.request(path + '/score', created.hostToken, { roundId, participantId: alice.participantId, correct: true });
  await h.mf.dispose(); h = await createWorkerHarness({ persistence });
  const restored = await h.request(path, alice.token);
  assert.equal(restored.status, 200, JSON.stringify(restored));
  assert.deepEqual(restored.room, graded.room);
  const retried = await h.request(path + '/score', created.hostToken, { roundId, participantId: alice.participantId, correct: true });
  assert.equal(retried.room.scores.length, 1); assert.equal(retried.room.scores[0].id, graded.room.scores[0].id);
});

test('room transitions keep expired rooms closed and preserve prior judgments and reveals on clue revisit', () => {
  const room = newRoom('ABC123', 'host', 1000);
  let serial = 0; const command = (action: string, token: string, data: any, now = 1001) => transition(room, action, token, data, 'alice', now, () => String(++serial));
  command('join', '', { name: 'Alice' });
  command('prepare', 'host', { clueKey: '0:0', value: 200 }); const first = room.round!.id;
  command('open', 'host', { roundId: first }); command('buzz', 'alice', { roundId: first });
  command('score', 'host', { roundId: first, participantId: room.participants[0].id, correct: false });
  command('lock', 'host', { roundId: first, answerRevealed: true });
  command('prepare', 'host', { clueKey: '0:1', value: 400 });
  command('prepare', 'host', { clueKey: '0:0', value: 200 });
  assert.equal(command('open', 'host', { roundId: room.round!.id }).status, 409);
  assert.deepEqual(room.round!.judged, [room.participants[0].id]);
  assert.equal(room.scores.length, 1);
  assert.equal(command('read', 'host', {}, 1000 + ROOM_LIFETIME).status, 404);
  assert.equal(command('join', '', { name: 'Late' }, 1000 + ROOM_LIFETIME).status, 404);
});

test('first-buzz sound uses persisted Worker event IDs and mute never replays old arrivals', async t => {
  const h = await createWorkerHarness(); t.after(() => h.mf.dispose());
  const created = await h.create(), path = `rooms/${created.room.code}`, host = created.hostToken;
  const alice = await h.request(path + '/join', null, { name: 'Alice' });
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const cue = createCueGate(storage, created.room.code); let notes = 0;
  const audio: any = { state: 'running', currentTime: 0, destination: {}, createOscillator: () => ({ frequency: {}, connect() {}, start() { notes++; }, stop() {}, disconnect() {} }), createGain: () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {}, disconnect() {} }) };
  for (let i = 0; i < 2; i++) {
    let room = (await h.request(path + '/prepare', host, { clueKey: `0:${i}`, value: 200 })).room;
    assert.equal(cue(room.round.firstBuzzId, false), false);
    await h.request(path + '/open', host, { roundId: room.round.id });
    room = (await h.request(path + '/buzz', alice.token, { roundId: room.round.id })).room;
    if (cue(room.round.firstBuzzId, i === 1)) playBuzzerCue(audio);
    assert.equal(cue(room.round.firstBuzzId, false), false);
    assert.equal(createCueGate(storage, created.room.code)(room.round.firstBuzzId, false), false);
  }
  assert.equal(notes, 4);
});

test('dismiss clears only the current queue; stale, replayed and unauthorized actions cannot affect a later clue', async t => {
  const h = await createWorkerHarness(); t.after(() => h.mf.dispose());
  const created = await h.create(), path = `rooms/${created.room.code}`, host = created.hostToken;
  const alice = await h.request(path + '/join', null, { name: 'Alice' });
  const bob = await h.request(path + '/join', null, { name: 'Bob' });
  let room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  const first = room.round.id, dismissal = { clueKey: '0:0', roundId: first };
  await h.request(path + '/open', host, { roundId: first });
  await h.request(path + '/buzz', alice.token, { roundId: first });
  await h.request(path + '/buzz', bob.token, { roundId: first });
  assert.equal((await h.request(path + '/dismiss', alice.token, dismissal)).status, 403);
  assert.equal((await h.request(path + '/dismiss', host, { ...dismissal, clueKey: '6:0' })).status, 400);
  assert.equal((await h.request(path + '/dismiss', host, { ...dismissal, clueKey: '0:1' })).status, 409);
  room = (await h.request(path + '/dismiss', host, dismissal)).room;
  assert.equal(room.round, null); assert.equal(room.scores.length, 0); assert.equal(room.participants.length, 2);
  assert.deepEqual((await h.request(path + '/dismiss', host, dismissal)).room, room);
  for (const action of ['buzz', 'score', 'open', 'lock']) {
    assert.equal((await h.request(path + '/' + action, action === 'buzz' ? alice.token : host,
      { roundId: first, participantId: alice.participantId, correct: true })).status, 409);
  }
  room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  assert.notEqual(room.round.id, first); assert.deepEqual(room.round.order, []); assert.equal(room.round.firstBuzzId, null);
  assert.equal((await h.request(path + '/dismiss', host, dismissal)).status, 409);
  assert.deepEqual((await h.request(path, bob.token)).room, room);
  assert.equal((await h.request(path + '/join', alice.token, {})).participantId, alice.participantId);
});

test('dismiss retains adjudicated scores, saved receipts and revealed responses across restart and replay', async t => {
  const persistence = await mkdtemp(join(tmpdir(), 'worker-dismiss-test-'));
  let h = await createWorkerHarness({ persistence });
  t.after(async () => { await h.mf.dispose(); await rm(persistence, { recursive: true, force: true }); });
  const created = await h.create(), path = `rooms/${created.room.code}`, host = created.hostToken;
  const alice = await h.request(path + '/join', null, { name: 'Alice' });
  const bob = await h.request(path + '/join', null, { name: 'Bob' });
  const initial: any = attachBuzzerRoom({ categories: initializeCategories(), players: initializePlayers(), currentPlayer: 0, finalJeopardyActive: false }, created.room.code);
  let room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  const first = room.round.id;
  await h.request(path + '/open', host, { roundId: first });
  await h.request(path + '/buzz', alice.token, { roundId: first });
  await h.request(path + '/buzz', bob.token, { roundId: first });
  room = (await h.request(path + '/score', host, { roundId: first, participantId: alice.participantId, correct: false })).room;
  const saved = JSON.parse(JSON.stringify(applyBuzzerSnapshot(initial, room)));
  await h.mf.dispose(); h = await createWorkerHarness({ persistence });
  assert.deepEqual((await h.request(path, host)).room, room);
  room = (await h.request(path + '/dismiss', host, { clueKey: '0:0', roundId: first })).room;
  assert.deepEqual(applyBuzzerSnapshot(saved, room), saved);
  room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  assert.deepEqual(room.round.judged, [alice.participantId]); assert.deepEqual(room.round.order, []);
  const second = room.round.id;
  await h.request(path + '/open', host, { roundId: second });
  assert.equal((await h.request(path + '/buzz', alice.token, { roundId: second })).status, 409);
  await h.request(path + '/buzz', bob.token, { roundId: second });
  await h.request(path + '/lock', host, { roundId: second, answerRevealed: true });
  await h.request(path + '/dismiss', host, { clueKey: '0:0', roundId: second });
  room = (await h.request(path + '/prepare', host, { clueKey: '0:0', value: 200 })).room;
  assert.equal(room.round.answerRevealed, true);
  assert.equal((await h.request(path + '/open', host, { roundId: room.round.id })).status, 409);
  // A completed score is retained too; dismissing never reverses an adjudication.
  room = (await h.request(path + '/prepare', host, { clueKey: '0:1', value: 400 })).room;
  const third = room.round.id;
  await h.request(path + '/open', host, { roundId: third }); await h.request(path + '/buzz', bob.token, { roundId: third });
  room = (await h.request(path + '/score', host, { roundId: third, participantId: bob.participantId, correct: true })).room;
  const completed = JSON.parse(JSON.stringify(applyBuzzerSnapshot(saved, room)));
  room = (await h.request(path + '/dismiss', host, { clueKey: '0:1', roundId: third })).room;
  assert.deepEqual(applyBuzzerSnapshot(completed, room), completed);
  assert.equal(completed.categories[0].questions[1].answered, true);
  assert.deepEqual(completed.players.map((p: any) => p.score), [-200, 400]);
  assert.equal((await h.request(path + '/prepare', host, { clueKey: '0:1', value: 400 })).status, 409);
});
