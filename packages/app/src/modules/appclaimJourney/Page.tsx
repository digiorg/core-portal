import { useMemo } from 'react';
import {
  useApi,
  configApiRef,
  discoveryApiRef,
  fetchApiRef,
  identityApiRef,
} from '@backstage/frontend-plugin-api';
import { scaffolderApiRef } from '@backstage/plugin-scaffolder-react';
import { Journey } from './Journey';
import { JourneyClient } from './api';

function ConnectedJourney() {
  const discovery = useApi(discoveryApiRef);
  const fetchApi = useApi(fetchApiRef);
  const identity = useApi(identityApiRef);
  const scaffolder = useApi(scaffolderApiRef);
  const api = useMemo(
    () => new JourneyClient({ discovery, fetchApi, identity, scaffolder }),
    [discovery, fetchApi, identity, scaffolder],
  );
  return <Journey enabled api={api} />;
}
export function AppClaimJourneyPage() {
  const config = useApi(configApiRef);
  if (config.getOptionalBoolean('appclaimPublisher.journey.enabled') !== true)
    return <p>AppClaim journey is unavailable.</p>;
  return <ConnectedJourney />;
}
