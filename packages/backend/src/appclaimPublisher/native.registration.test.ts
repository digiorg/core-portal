import { ConfigReader } from '@backstage/config';
import knex from 'knex';
import * as module from './module';

test('shipping module builds the migrated plugin DB dependencies only with trusted prerequisites', async () => {
  const [registration] = (
    module.appclaimPublisherModule as any
  ).getRegistrations();
  expect(registration.init.deps.database).toBeDefined();
  const db = knex({
    client: 'better-sqlite3',
    connection: ':memory:',
    useNullAsDefault: true,
  });
  const getClient = jest.fn(async () => db);
  try {
    const extension = registration.extensionPoints.find(
      (x: any) => x.extensionPoint.id === 'appclaim.publisher.collisions',
    );
    expect(extension).toBeDefined();
    const capability = extension.factory();
    capability.setReader({
      current() {
        throw new Error('test capability only');
      },
      async page() {
        throw new Error('test capability only');
      },
    });
    const actions: any[] = [];
    await registration.init.func({
      config: new ConfigReader({
        appclaimPublisher: { enabled: true },
        integrations: {
          gitea: [
            {
              host: 'digiorg.local',
              baseUrl: 'https://digiorg.local/gitea',
              token: 'fixture-only',
            },
          ],
        },
      }),
      auth: {},
      httpAuth: {},
      httpRouter: { use() {} },
      database: { getClient },
      logger: { warn() {} },
      scaffolder: { addActions: (...a: any[]) => actions.push(...a) },
    });
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(await db.schema.hasTable('appclaim_publisher_ownership')).toBe(true);
    expect(actions.map(a => a.id)).toEqual(['appclaim:publish']);
    // Reaches authority validation rather than dormant missing-dependency guard.
    await expect(
      actions[0].handler({
        input: {},
        getInitiatorCredentials: async () => ({}),
      }),
    ).rejects.not.toThrow('release dependencies');
    expect(() => capability.setReader({})).toThrow('one');
  } finally {
    await db.destroy();
  }
});
