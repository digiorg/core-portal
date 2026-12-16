import { render, screen } from '@testing-library/react';
import {
  createExtensionTester,
  TestApiProvider,
  mockApis,
} from '@backstage/frontend-test-utils';
import {
  coreExtensionData,
  configApiRef,
} from '@backstage/frontend-plugin-api';
import { JourneyPageExtension, journeyModule } from './index';
import { AppClaimJourneyPage } from './Page';

it('registers a native routable page and inferred nav entry disabled by default', () => {
  const tester = createExtensionTester(JourneyPageExtension);
  expect(tester.get(coreExtensionData.routePath)).toBe('/appclaim-journey');
  expect((journeyModule as any).extensions[0]).toMatchObject({
    id: 'page:app/appclaim-journey',
    disabled: true,
  });
});
it('does not request auth, options or tasks with the frontend leaf absent', () => {
  render(
    <TestApiProvider apis={[[configApiRef, mockApis.config({ data: {} })]]}>
      <AppClaimJourneyPage />
    </TestApiProvider>,
  );
  expect(
    screen.getByText('AppClaim journey is unavailable.'),
  ).toBeInTheDocument();
});
