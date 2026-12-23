import { DurableObject } from 'cloudflare:workers';
import { newRoom, snapshot, transition } from './buzzer-state';

// One SQLite-backed object per room. Polls read only; no identity-service calls.
export class BuzzerRoom extends DurableObject {
  load() {
    const tables = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='room'").toArray();
    if (!tables.length) return null;
    const rows = this.ctx.storage.sql.exec('SELECT state FROM room WHERE id=1').toArray();
    return rows.length ? JSON.parse(rows[0].state) : null;
  }
  save(room) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO room (id,state) VALUES (1,?)', JSON.stringify(room));
  }
  async create(code, hostHash) {
    if (this.load()) return { status: 409, body: { error: 'Room code in use' } };
    const room = newRoom(code, hostHash, Date.now());
    this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
    this.save(room);
    await this.ctx.storage.setAlarm(room.expiresAt);
    return { status: 201, body: { room: snapshot(room) } };
  }
  async command(action, tokenHash, data, newParticipantHash = '') {
    const room = this.load();
    if (!room) return { status: 404, body: { error: 'This room has ended. Ask the host for a new code.' } };
    const result = transition(room, action, tokenHash, data, newParticipantHash);
    if (result.close) await this.ctx.storage.deleteAll();
    else if (result.changed) this.save(room);
    return { status: result.status, body: result.body };
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}
