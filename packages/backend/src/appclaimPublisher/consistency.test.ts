import { canonicalJson, previewDigest } from './consistency';
import { normalizeClaim } from './prepare';

const request = {
  appName: 'sample-app',
  group: 'group:default/team',
  size: 'M' as const,
  services: [
    {
      name: 'web',
      port: 8080,
      image: 'registry.invalid/app:v1',
      build: { enabled: true, context: '.' },
    },
  ],
  database: { enabled: true, engine: 'postgresql' as const },
  messaging: { enabled: true, subjects: ['events.created', 'events.deleted'] },
};
const authority = {
  owner: 'user:default/alice',
  group: 'group:default/team',
  team: 'platform-team',
};

it('encodes ordered JSON values without whitespace and sorts object keys', () => {
  expect(canonicalJson({ z: 'ä\n', a: [1, { z: false, a: null }] })).toBe(
    '{"a":[1,{"a":null,"z":false}],"z":"ä\\n"}',
  );
});
it('normalizes the entire accepted request, managed intent and target without losing image or dependencies', () => {
  expect(normalizeClaim(request, authority)).toEqual({
    version: 1,
    actor: authority.owner,
    group: authority.group,
    team: authority.team,
    request,
    normalized: {
      appName: 'sample-app',
      size: 'M',
      services: [
        { ...request.services[0], replicas: 2, replicaSource: 'size' },
      ],
      database: request.database,
      messaging: request.messaging,
      team: 'platform-team',
      gitea: { enabled: true, visibility: 'private', cicd: true },
    },
    managed: {
      apiVersion: 'platform.digiorg.io/v1alpha1',
      kind: 'AppClaim',
      cluster: 'digiorg-core-dev',
      namespace: 'app-claims',
      owner: 'group:default/team',
      system: 'app-claims',
      pushToGit: true,
      manifestLayout: 'cluster-scoped',
      gitea: { enabled: true, visibility: 'private', cicd: true },
    },
    target: {
      server: 'https://digiorg.local/gitea',
      owner: 'DigiOrg',
      repository: 'app-config',
      base: 'main',
      branch: 'appclaim/create/sample-app',
      path: 'claims/digiorg-core-dev/app-claims/AppClaim/sample-app.yaml',
    },
  });
});
it.each([
  'version',
  'actor',
  'group',
  'team',
  'target.server',
  'target.owner',
  'target.repository',
  'target.base',
  'target.branch',
  'target.path',
  'managed.apiVersion',
  'managed.kind',
  'managed.cluster',
  'managed.namespace',
  'managed.owner',
  'managed.system',
  'managed.pushToGit',
  'managed.manifestLayout',
  'managed.gitea.enabled',
  'managed.gitea.visibility',
  'managed.gitea.cicd',
  'request.appName',
  'request.group',
  'request.size',
  'request.database.engine',
  'request.database.enabled',
  'request.messaging.enabled',
  'request.messaging.subjects',
  'request.services',
  'normalized.services',
  'normalized.team',
  'normalized.gitea',
])('binds canonical field class %s', field => {
  const review = normalizeClaim(request, authority);
  const changed: any = structuredClone(review);
  const parts = field.split('.');
  const key = parts.pop()!;
  let parent = changed;
  for (const part of parts) parent = parent[part];
  delete parent[key];
  expect(previewDigest(changed)).not.toBe(previewDigest(review));
});
it('distinguishes omitted replicas from an explicit value equal to the preset', () => {
  const explicit = structuredClone(request) as any;
  explicit.services[0].replicas = 2;
  expect(previewDigest(normalizeClaim(explicit, authority))).not.toBe(
    previewDigest(normalizeClaim(request, authority)),
  );
});
it.each(['XL', '', null, {}, 'toString'])(
  'rejects invalid size %j in the shared pure producer',
  size => {
    expect(() =>
      normalizeClaim({ ...request, size } as any, authority),
    ).toThrow();
  },
);
