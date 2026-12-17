import knex from 'knex';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as ownership from './ownership';

test('versioned plugin schema is repeatable and retains fenced ownership across file reopen', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 's6-ownership-'));
  const filename = path.join(dir, 'ownership.sqlite');
  const open = () =>
    knex({
      client: 'better-sqlite3',
      connection: { filename },
      useNullAsDefault: true,
    });
  let db = open();
  try {
    const initialize = (ownership as any).initializeOwnershipStore;
    expect(typeof initialize).toBe('function');
    const store = await initialize(db);
    const old = await store.reserve('claim', 'intent');
    await initialize(db);
    await store.transition(old, 'uncertain:branch-created');
    await db.destroy();
    db = open();
    const reopened = await initialize(db);
    expect(await reopened.lookup('claim')).toMatchObject({
      owner: old.owner,
      generation: 1,
      state: 'uncertain:branch-created',
    });
    await expect(reopened.reserve('claim', 'intent')).rejects.toThrow(
      'pending',
    );
    await expect(
      reopened.transition(old, 'aborted-no-external-write'),
    ).rejects.toThrow('CAS');
    const first = await reopened.reserve('retry-claim', 'intent');
    await reopened.transition(first, 'aborted-no-external-write');
    const next = await reopened.reserve('retry-claim', 'intent');
    expect(next.generation).toBe(2);
    expect(next.owner).not.toBe(first.owner);
    await expect(
      reopened.transition(first, 'uncertain:branch-created'),
    ).rejects.toThrow('CAS');
    expect(await db('appclaim_publisher_migrations').select('name')).toEqual([
      { name: '001_ownership' },
    ]);
  } finally {
    await db.destroy();
    await rm(dir, { recursive: true });
  }
});

test('an initialized but incompatible schema is never exposed as a release store', async () => {
  const db = knex({
    client: 'better-sqlite3',
    connection: ':memory:',
    useNullAsDefault: true,
  });
  try {
    await ownership.initializeOwnershipStore(db);
    await db.schema.alterTable('appclaim_publisher_ownership', table =>
      table.dropColumn('generation'),
    );
    await expect(ownership.initializeOwnershipStore(db)).rejects.toThrow();
  } finally {
    await db.destroy();
  }
});
