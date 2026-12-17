import assert from 'node:assert/strict';
import { ConfigReader } from '@backstage/config';
import { appclaimPublisherModule } from './module';

test.each([
  'disabled',
  'missing-reader',
  'missing-token',
  'wrong-host',
  'wrong-base',
  'duplicate',
  'skip-migration',
  'db-failure',
])(
  'native release prerequisites fail closed without network or unintended schema: %s',
  async mode => {
    const [registration] = (appclaimPublisherModule as any).getRegistrations();
    const capability = registration.extensionPoints[0].factory();
    if (mode !== 'missing-reader')
      capability.setReader({
        current() {
          throw new Error('test only');
        },
        async page() {
          throw new Error('test only');
        },
      });
    const integration = {
      host: mode === 'wrong-host' ? 'other.invalid' : 'digiorg.local',
      baseUrl:
        mode === 'wrong-base'
          ? 'https://digiorg.local/other'
          : 'https://digiorg.local/gitea',
      token: mode === 'missing-token' ? '' : 'fixture-private',
    };
    const getClient = jest.fn(async () => {
      throw new Error('private database config');
    });
    const transport = jest.spyOn(global, 'fetch');
    const warnings: string[] = [];
    const actions: any[] = [];
    try {
      await registration.init.func({
        config: new ConfigReader({
          appclaimPublisher: { enabled: mode !== 'disabled' },
          integrations: {
            gitea:
              mode === 'duplicate' ? [integration, integration] : [integration],
          },
        }),
        auth: {},
        httpAuth: {},
        httpRouter: { use() {} },
        database: {
          getClient,
          migrations: { skip: mode === 'skip-migration' },
        },
        logger: { warn: (s: string) => warnings.push(s) },
        scaffolder: { addActions: (...a: any[]) => actions.push(...a) },
      });
      expect(getClient).toHaveBeenCalledTimes(mode === 'db-failure' ? 1 : 0);
      expect(transport).not.toHaveBeenCalled();
      expect(JSON.stringify(warnings)).not.toContain('private');
      if (mode === 'disabled') assert.deepEqual(actions, []);
      else
        await assert.rejects(
          actions[0].handler({ input: {} }),
          /release dependencies/,
        );
    } finally {
      transport.mockRestore();
    }
  },
);
