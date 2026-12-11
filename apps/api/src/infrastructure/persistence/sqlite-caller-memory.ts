import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

import Database from 'better-sqlite3';

import { type CallerMemory } from '../../application/ports.js';
import { type CallerProfile } from '../../domain/caller-memory.js';

interface MemoryRow {
  readonly payload: Buffer;
}

/**
 * Caller memory in SQLite (ADR 0019). The phone number is never stored: rows are keyed by an HMAC of it,
 * and the profile is sealed with AES-256-GCM. Both keys derive from one secret (`LIVE_SECRET`), so a copy
 * of the database alone reveals neither who called nor whom they asked Hablo to call.
 */
export class SqliteCallerMemory implements CallerMemory {
  private readonly db: Database.Database;
  private readonly lookupKey: Buffer;
  private readonly sealKey: Buffer;

  constructor(path: string, secret: string) {
    this.lookupKey = derive(secret, 'hablo caller memory lookup');
    this.sealKey = derive(secret, 'hablo caller memory seal');
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS callers (
        caller_key TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        payload BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS callers_updated_at ON callers (updated_at);
    `);
  }

  recall(phone: string): Promise<CallerProfile | null> {
    const row = this.db.prepare('SELECT payload FROM callers WHERE caller_key = ?').get(this.key(phone)) as
      MemoryRow | undefined;
    if (row === undefined) return Promise.resolve(null);
    try {
      return Promise.resolve(JSON.parse(this.open(row.payload)) as CallerProfile);
    } catch {
      // Sealed with another secret (rotated): as good as forgotten.
      return Promise.resolve(null);
    }
  }

  remember(phone: string, profile: CallerProfile): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO callers (caller_key, updated_at, payload) VALUES (?, ?, ?)
         ON CONFLICT (caller_key) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload`,
      )
      .run(this.key(phone), profile.updatedAt, this.seal(JSON.stringify(profile)));
    return Promise.resolve();
  }

  forget(phone: string): Promise<boolean> {
    const result = this.db.prepare('DELETE FROM callers WHERE caller_key = ?').run(this.key(phone));
    return Promise.resolve(result.changes > 0);
  }

  /** Deletes every profile not updated since `before` (retention, ADR 0019). Returns how many. */
  forgetOlderThan(before: Date): number {
    return this.db.prepare('DELETE FROM callers WHERE updated_at < ?').run(before.toISOString()).changes;
  }

  close(): void {
    this.db.close();
  }

  private key(phone: string): string {
    return createHmac('sha256', this.lookupKey).update(phone).digest('base64url');
  }

  private seal(text: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealKey, iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  private open(sealed: Buffer): string {
    const decipher = createDecipheriv('aes-256-gcm', this.sealKey, sealed.subarray(0, 12));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
  }
}

function derive(secret: string, info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'hablo', info, 32));
}
