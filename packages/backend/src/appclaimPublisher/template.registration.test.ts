import { ConfigReader } from '@backstage/config';
import { journeyTemplateModule } from './templateModule';
import { journeyTemplate } from './template';

async function register(enabled: boolean | undefined) {
  const [registration] = (journeyTemplateModule as any).getRegistrations();
  const providers: any[] = [];
  await registration.init.func({
    config: new ConfigReader({
      appclaimPublisher: {
        enabled: true,
        ...(enabled === undefined ? {} : { journey: { enabled } }),
      },
    }),
    processing: {
      addEntityProvider: (provider: any) => providers.push(provider),
    },
  });
  return providers;
}
describe('native owned template catalog registration', () => {
  it.each([undefined, false, true])(
    'registers only with both flags enabled: %s',
    async enabled => {
      expect(await register(enabled)).toHaveLength(enabled ? 1 : 0);
    },
  );
  it('connects the actual provider with the exact packaged owned template', async () => {
    const [provider] = await register(true);
    const applyMutation = jest.fn(async () => {});
    await provider.connect({ applyMutation });
    expect(provider.getProviderName()).toBe('appclaim-journey-template');
    expect(applyMutation).toHaveBeenCalledWith({
      type: 'full',
      entities: [
        { entity: journeyTemplate, locationKey: 'appclaim-journey-template' },
      ],
    });
  });
});
