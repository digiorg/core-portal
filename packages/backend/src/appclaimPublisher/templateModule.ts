import {
  coreServices,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { journeyTemplate } from './template';

export const journeyTemplateModule = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'appclaim-journey-template',
  register(env) {
    env.registerInit({
      deps: {
        config: coreServices.rootConfig,
        processing: catalogProcessingExtensionPoint,
      },
      async init({ config, processing }) {
        if (
          config.getOptionalBoolean('appclaimPublisher.enabled') !== true ||
          config.getOptionalBoolean('appclaimPublisher.journey.enabled') !==
            true
        )
          return;
        processing.addEntityProvider({
          getProviderName: () => 'appclaim-journey-template',
          async connect(connection) {
            await connection.applyMutation({
              type: 'full',
              entities: [
                {
                  entity: structuredClone(journeyTemplate),
                  locationKey: 'appclaim-journey-template',
                },
              ],
            });
          },
        });
      },
    });
  },
});
