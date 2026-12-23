import type { BuzzerRoom } from '../src/buzzerClient';

export const ROOM_LIFETIME = 8 * 60 * 60 * 1000;
export interface StoredRoom extends BuzzerRoom {
  hostHash: string;
  participants: { id: string; name: string; tokenHash: string }[];
  expiresAt: number;
  revealedClues: string[];
}
export type RoomResult = { status: number; body: Record<string, unknown>; changed?: boolean; close?: boolean };
const fail = (status: number, error: string): RoomResult => ({ status, body: { error } });
export function snapshot(room: StoredRoom): BuzzerRoom {
  return { code: room.code, version: room.version,
    participants: room.participants.map(({ id, name }) => ({ id, name })),
    round: room.round, scores: room.scores };
}
export function newRoom(code: string, hostHash: string, now: number): StoredRoom {
  return { code, hostHash, version: 0, participants: [], round: null, scores: [],
    expiresAt: now + ROOM_LIFETIME, revealedClues: [] };
}

// Synchronous transitions: the caller commits one SQLite write before responding.
// The clock and id factory are injectable for deterministic boundary tests only.
export function transition(room: StoredRoom, action: string, tokenHash: string,
  data: Record<string, unknown>, newParticipantHash = '', now = Date.now(), id = () => crypto.randomUUID()): RoomResult {
  if (now >= room.expiresAt) return fail(404, 'This room has ended. Ask the host for a new code.');
  const host = Boolean(tokenHash) && tokenHash === room.hostHash;
  const participant = room.participants.find(p => p.tokenHash === tokenHash);
  const reply = (changed = false, extra: Record<string, unknown> = {}, status = 200): RoomResult => {
    if (changed) room.version++;
    return { status, body: { room: snapshot(room), ...extra }, changed };
  };
  if (action === 'read') return host || participant ? reply() : fail(401, 'Join the room first');
  if (action === 'join') {
    if (participant) return reply(false, { participantId: participant.id });
    if (tokenHash) return fail(401, 'Join the room first');
    const name = typeof data.name === 'string' ? data.name.trim().replace(/\s+/g, ' ') : '';
    if (!name || name.length > 32 || /[\u0000-\u001f\u007f]/.test(name)) return fail(400, 'Use a contestant name of 1–32 characters');
    if (room.participants.some(p => p.name.toLowerCase() === name.toLowerCase())) return fail(409, 'That name is already in use. Reconnect in your original browser or choose a different name.');
    if (room.participants.length >= 64) return fail(409, 'This room is full');
    const joined = { id: id(), name, tokenHash: newParticipantHash };
    room.participants.push(joined);
    return reply(true, { participantId: joined.id }, 201);
  }
  if (!host && action !== 'buzz') return fail(403, 'Host control required');
  if (action === 'close') return { status: 200, body: { closed: true }, close: true };
  if (action === 'dismiss') {
    if (typeof data.clueKey !== 'string' || !/^[0-5]:[0-4]$/.test(data.clueKey)) return fail(400, 'Invalid clue');
    if (!room.round) return reply();
    // Match the instance as well as the tile: delayed retries cannot close a reopened clue.
    if (room.round.clueKey !== data.clueKey || room.round.id !== data.roundId) return fail(409, 'This clue changed. Wait for the current clue.');
    room.round = null;
    return reply(true);
  }
  if (action === 'prepare') {
    if (typeof data.clueKey !== 'string' || !/^[0-5]:[0-4]$/.test(data.clueKey) ||
      !Number.isInteger(data.value) || (data.value as number) < 1 || (data.value as number) > 100000) return fail(400, 'Invalid clue');
    if (room.round?.clueKey === data.clueKey) return reply();
    if (room.scores.some(score => score.clueKey === data.clueKey && score.correct)) return fail(409, 'This clue has already been scored');
    if (room.scores.length >= 512) return fail(409, 'Start a new room for another game');
    room.round = { id: id(), clueKey: data.clueKey, value: data.value as number, state: 'locked', order: [],
      judged: room.scores.filter(score => score.clueKey === data.clueKey).map(score => score.participantId),
      firstBuzzId: null, answerRevealed: room.revealedClues.includes(data.clueKey) };
    return reply(true);
  }
  const round = room.round;
  if (!round || data.roundId !== round.id) return fail(409, 'This clue changed. Wait for the current clue.');
  if (action === 'buzz') {
    if (!participant) return fail(401, 'Join the room first');
    if (round.order.some(b => b.participantId === participant.id)) return reply();
    if (round.state !== 'open' || round.judged.includes(participant.id)) return fail(409, 'Buzzers are locked');
    const buzz = { id: id(), participantId: participant.id, position: round.order.length + 1 };
    round.order.push(buzz);
    if (!round.firstBuzzId) round.firstBuzzId = buzz.id;
  } else if (action === 'score') {
    const existing = room.scores.find(score => score.clueKey === round.clueKey && score.participantId === data.participantId);
    if (existing) return existing.correct === data.correct ? reply() : fail(409, 'That response has already been judged');
    if (typeof data.correct !== 'boolean' || round.state === 'resolved') return fail(409, 'This clue is closed');
    const next = round.order.find(b => !round.judged.includes(b.participantId));
    if (!next || next.participantId !== data.participantId) return fail(409, 'Judge the next contestant in ring-in order');
    room.scores.push({ id: id(), roundId: round.id, clueKey: round.clueKey, participantId: next.participantId,
      correct: data.correct, delta: data.correct ? round.value : -round.value });
    round.judged.push(next.participantId);
    round.state = data.correct ? 'resolved' : 'locked';
  } else if (action === 'open' || action === 'lock') {
    if (round.state === 'resolved') return fail(409, 'This clue is closed');
    if (action === 'open' && round.answerRevealed) return fail(409, 'The response has been revealed. Move to the next clue.');
    if (action === 'lock' && data.answerRevealed === true) {
      round.answerRevealed = true;
      if (!room.revealedClues.includes(round.clueKey)) room.revealedClues.push(round.clueKey);
    }
    round.state = action === 'open' ? 'open' : 'locked';
  } else return fail(404, 'Buzzer action not found');
  return reply(true);
}
