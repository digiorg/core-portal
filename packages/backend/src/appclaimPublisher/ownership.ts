import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import type { PreparedChange } from './prepare';

const TABLE = 'appclaim_publisher_ownership';

export type OwnershipRow = {
  key: string;
  intent: string;
  owner: string;
  generation: number;
  state: string;
  receipt: string | null;
};
export function ownershipIdentity(change: PreparedChange): {
  key: string;
  intent: string;
} {
  return {
    // Validated fixed path contains cluster and appName; no workspace/proof secrets.
    key: change.target.path,
    intent: JSON.stringify({
      target: change.target,
      bytes: change.bytes,
      actor: change.actor,
      group: change.group,
    }),
  };
}
/** CAS store in the supplied plugin database. Does not open a client itself. */
export class SqlOwnershipStore {
  constructor(private readonly db: Knex) {}

  /** ONLY new temporary legacy fixtures call this; native wiring uses migrations. */
  static async createLocalSchema(db: Knex): Promise<void> {
    await db.schema.createTable(TABLE, table => {
      table.text('key').primary();
      table.text('intent').notNullable();
      table.text('owner').notNullable();
      table.integer('generation').notNullable();
      table.text('state').notNullable();
      table.text('receipt').nullable();
    });
  }

  async lookup(key: string): Promise<OwnershipRow | undefined> {
    return this.db<OwnershipRow>(TABLE).where({ key }).first();
  }

  async reserve(key: string, intent: string): Promise<OwnershipRow> {
    const row: OwnershipRow = {
      key,
      intent,
      owner: randomUUID(),
      generation: 1,
      state: 'reserved',
      receipt: null,
    };
    await this.db(TABLE).insert(row).onConflict('key').ignore();
    const current = await this.lookup(key);
    if (!current) throw new Error('AppClaim publisher SQL reservation denied');
    if (current.intent !== intent)
      throw new Error('AppClaim publisher ownership conflict');
    if (current.state === 'aborted-no-external-write') {
      const retried = { ...row, generation: current.generation + 1 };
      const changed = await this.db(TABLE)
        .where({
          key,
          intent,
          owner: current.owner,
          generation: current.generation,
          state: 'aborted-no-external-write',
        })
        .update(retried);
      if (changed !== 1)
        throw new Error('AppClaim publisher ownership retry CAS denied');
      return retried;
    }
    if (current.owner !== row.owner)
      throw new Error('AppClaim publisher ownership pending');
    return row;
  }

  async transition(
    row: OwnershipRow,
    state: string,
    receipt: string | null = row.receipt,
  ): Promise<OwnershipRow> {
    const allowed: Record<string, readonly string[]> = {
      reserved: ['aborted-no-external-write', 'uncertain:branch-created'],
      'uncertain:branch-created': ['branch-created'],
      'branch-created': ['uncertain:content-written'],
      'uncertain:content-written': ['content-written'],
      'content-written': ['uncertain:pr-created'],
      'uncertain:pr-created': ['completed'],
    };
    if (!allowed[row.state]?.includes(state))
      throw new Error('AppClaim publisher ownership transition denied');
    const changed = await this.db(TABLE)
      .where({
        key: row.key,
        intent: row.intent,
        owner: row.owner,
        generation: row.generation,
        state: row.state,
      })
      .update({ state, receipt });
    if (changed !== 1)
      throw new Error('AppClaim publisher ownership CAS denied');
    return { ...row, state, receipt };
  }
}

// Embedded migration source is included in the backend bundle. Separate migration
// ledger in the existing scaffolder plugin DB; never rolls back or deletes rows.
export async function initializeOwnershipStore(
  db: Knex,
): Promise<SqlOwnershipStore> {
  await db.migrate.latest({
    tableName: 'appclaim_publisher_migrations',
    migrationSource: {
      async getMigrations() {
        return ['001_ownership'];
      },
      getMigrationName(name: string) {
        return name;
      },
      async getMigration() {
        return {
          async up(connection: Knex) {
            await connection.schema.createTable(TABLE, table => {
              table.text('key').primary();
              table.text('intent').notNullable();
              table.text('owner').notNullable();
              table.integer('generation').notNullable();
              table.text('state').notNullable();
              table.text('receipt').nullable();
            });
          },
          async down() {
            throw new Error('AppClaim publisher rollback is not automatic');
          },
        };
      },
    },
  });
  const columns = await db(TABLE).columnInfo();
  if (
    ['key', 'intent', 'owner', 'generation', 'state', 'receipt'].some(
      name => !Object.hasOwn(columns, name),
    )
  )
    throw new Error('AppClaim publisher schema unavailable');
  await db(TABLE)
    .select('key', 'intent', 'owner', 'generation', 'state', 'receipt')
    .limit(0);
  return new SqlOwnershipStore(db);
}
