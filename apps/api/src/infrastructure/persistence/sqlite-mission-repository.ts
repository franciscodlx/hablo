import Database from 'better-sqlite3';

import { type MissionRepository } from '../../application/ports.js';
import { type Mission } from '../../domain/mission.js';

interface MissionRow {
  readonly id: string;
  readonly call_sid: string;
  readonly payload: string;
}

/**
 * Missions in SQLite. The aggregate is stored as JSON (it is always read whole); the columns that are
 * queried are indexed next to it.
 */
export class SqliteMissionRepository implements MissionRepository {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        call_sid TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS missions_call_sid ON missions (call_sid, created_at);
      CREATE INDEX IF NOT EXISTS missions_created_at ON missions (created_at);
      CREATE INDEX IF NOT EXISTS missions_status ON missions (status);
    `);
  }

  save(mission: Mission): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO missions (id, call_sid, status, created_at, payload)
         VALUES (@id, @callSid, @status, @createdAt, @payload)
         ON CONFLICT (id) DO UPDATE SET status = excluded.status, payload = excluded.payload`,
      )
      .run({
        id: mission.id,
        callSid: mission.callSid,
        status: mission.status,
        createdAt: mission.createdAt,
        payload: JSON.stringify(mission),
      });
    return Promise.resolve();
  }

  findById(id: string): Promise<Mission | null> {
    const row = this.db.prepare('SELECT * FROM missions WHERE id = ?').get(id) as MissionRow | undefined;
    return Promise.resolve(row === undefined ? null : toMission(row));
  }

  findByCallSid(callSid: string): Promise<Mission | null> {
    const row = this.db
      .prepare('SELECT * FROM missions WHERE call_sid = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(callSid) as MissionRow | undefined;
    return Promise.resolve(row === undefined ? null : toMission(row));
  }

  recent(limit: number): Promise<readonly Mission[]> {
    const rows = this.db
      .prepare('SELECT * FROM missions ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as MissionRow[];
    return Promise.resolve(rows.map(toMission));
  }

  /** Real dials only: calls by typing never leave the server (ADR 0025). */
  dialsSince(requesterPhone: string | null, since: Date): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(json_extract(payload, '$.attempts')), 0) AS dials FROM missions
         WHERE (? IS NULL OR json_extract(payload, '$.requesterPhone') = ?)
           AND json_extract(payload, '$.requesterPhone') NOT LIKE 'client:hablo-text-%'
           AND json_extract(payload, '$.lastDialedAt') >= ?`,
      )
      .get(requesterPhone, requesterPhone, since.toISOString()) as { dials: number };
    return Promise.resolve(row.dials);
  }

  dueBefore(now: Date): Promise<readonly Mission[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM missions
         WHERE status = 'scheduled' AND json_extract(payload, '$.nextAttemptAt') <= ?
         ORDER BY json_extract(payload, '$.nextAttemptAt'), rowid`,
      )
      .all(now.toISOString()) as MissionRow[];
    return Promise.resolve(rows.map(toMission));
  }

  pendingFor(requesterPhone: string): Promise<readonly Mission[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM missions
         WHERE status = 'scheduled' AND json_extract(payload, '$.requesterPhone') = ?
         ORDER BY json_extract(payload, '$.nextAttemptAt'), rowid LIMIT 5`,
      )
      .all(requesterPhone) as MissionRow[];
    return Promise.resolve(rows.map(toMission));
  }

  close(): void {
    this.db.close();
  }
}

function toMission(row: MissionRow): Mission {
  return JSON.parse(row.payload) as Mission;
}
