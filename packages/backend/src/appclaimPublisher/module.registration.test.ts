import { ConfigReader } from '@backstage/config';
import { appclaimPublisherModule } from './module';

// Test-only inspection of the actual locked BackendFeature registration. No
// factory mock: this invokes the same init function loaded by backend.add().
describe('actual publisher backend feature registration', () => {
  it.each([undefined, false, true])(
    'initializes the actual module with enabled=%s',
    async enabled => {
      const [registration] = (
        appclaimPublisherModule as any
      ).getRegistrations();
      expect(registration.pluginId).toBe('scaffolder');
      expect(registration.moduleId).toBe('appclaim-publisher');
      expect(Object.keys(registration.init.deps).sort()).toEqual([
        'auth',
        'config',
        'httpAuth',
        'httpRouter',
        'scaffolder',
      ]);
      const actions: any[] = [];
      await registration.init.func({
        config: new ConfigReader(
          enabled === undefined ? {} : { appclaimPublisher: { enabled } },
        ),
        auth: {},
        httpAuth: {},
        httpRouter: { use: jest.fn() },
        scaffolder: { addActions: (...a: any[]) => actions.push(...a) },
      });
      expect(actions.map(a => a.id)).toEqual(
        enabled ? ['appclaim:publish'] : [],
      );
      await Promise.all(
        actions.map(action =>
          expect(action.handler({ input: {} })).rejects.toThrow(
            'release dependencies',
          ),
        ),
      );
    },
  );
});
