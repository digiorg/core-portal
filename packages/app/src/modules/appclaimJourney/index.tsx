import {
  createFrontendModule,
  PageBlueprint,
} from '@backstage/frontend-plugin-api';
import AddCircleOutline from '@material-ui/icons/AddCircleOutline';

export const JourneyPageExtension = PageBlueprint.make({
  name: 'appclaim-journey',
  disabled: true,
  params: {
    path: '/appclaim-journey',
    title: 'Create AppClaim',
    icon: <AddCircleOutline />,
    loader: async () => {
      const { AppClaimJourneyPage } = await import('./Page');
      return <AppClaimJourneyPage />;
    },
  },
});
export const journeyModule = createFrontendModule({
  pluginId: 'app',
  extensions: [JourneyPageExtension],
});
