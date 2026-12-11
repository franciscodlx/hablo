import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { type CallerProfile } from '../../../src/domain/caller-memory.js';
import { SqliteCallerMemory } from '../../../src/infrastructure/persistence/sqlite-caller-memory.js';

const profile: CallerProfile = {
  name: 'Ana Ruiz',
  language: 'es-MX',
  contacts: [{ name: 'Sunrise Family Clinic', phone: '+14155550134', language: 'en-US' }],
  history: [
    {
      targetName: 'Sunrise Family Clinic',
      goal: 'Book a check-up',
      result: 'achieved',
      summary: 'Martes 9',
      at: '2026-12-10',
    },
  ],
  updatedAt: '2026-12-10T18:00:00.000Z',
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SqliteCallerMemory (ADR 0019)', () => {
  it('remembers, recalls and forgets by phone number', async () => {
    const memory = new SqliteCallerMemory(':memory:', 'secret-1');
    expect(await memory.recall('+525512345678')).toBeNull();
    await memory.remember('+525512345678', profile);
    expect(await memory.recall('+525512345678')).toEqual(profile);
    expect(await memory.recall('+525512345679')).toBeNull();
    expect(await memory.forget('+525512345678')).toBe(true);
    expect(await memory.forget('+525512345678')).toBe(false);
    expect(await memory.recall('+525512345678')).toBeNull();
    memory.close();
  });

  it('stores neither the caller number nor what it remembers in the clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hablo-memory-'));
    dirs.push(dir);
    const file = join(dir, 'hablo.db');
    const memory = new SqliteCallerMemory(file, 'secret-1');
    await memory.remember('+525512345678', profile);
    memory.close();
    const bytes =
      readFileSync(file).toString('latin1') + readFileSync(`${file}-wal`, { flag: 'a+' }).toString('latin1');
    for (const secret of ['525512345678', '4155550134', 'Ana Ruiz', 'Sunrise', 'check-up'])
      expect(bytes).not.toContain(secret);
    const reopened = new SqliteCallerMemory(file, 'secret-1');
    expect(await reopened.recall('+525512345678')).toEqual(profile);
    reopened.close();
    const rotated = new SqliteCallerMemory(file, 'secret-2');
    expect(await rotated.recall('+525512345678')).toBeNull();
    rotated.close();
  });

  it('drops profiles past retention', async () => {
    const memory = new SqliteCallerMemory(':memory:', 'secret-1');
    await memory.remember('+1', profile);
    await memory.remember('+2', { ...profile, updatedAt: '2027-03-01T00:00:00.000Z' });
    expect(memory.forgetOlderThan(new Date('2027-01-01T00:00:00Z'))).toBe(1);
    expect(await memory.recall('+1')).toBeNull();
    expect(await memory.recall('+2')).not.toBeNull();
    memory.close();
  });
});
