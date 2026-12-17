import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';

import { parseAllDocuments } from 'yaml';
import { ConfigReader } from '@backstage/config';
import { createCrossplaneClaimAction } from '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils';
import type { ActionContext } from '@backstage/plugin-scaffolder-node';
import Ajv from 'ajv';
import businessSchema from './schema.generated.json';
import { REPLICA_PRESETS } from './replicaPresets';

const validateSpec = new Ajv({
  strict: false,
  useDefaults: false,
  coerceTypes: false,
  removeAdditional: false,
}).compile(businessSchema);

// JSON value equality, independent of the runner/Jest VM's object prototypes.
// This does not coerce values, drop keys, or change the transmitted bytes.
function equal(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (
    !actual ||
    !expected ||
    typeof actual !== 'object' ||
    typeof expected !== 'object'
  )
    return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  const a = Object.keys(actual).sort();
  const b = Object.keys(expected).sort();
  return (
    a.length === b.length &&
    a.every(
      (k, i) =>
        k === b[i] &&
        equal(
          (actual as Record<string, unknown>)[k],
          (expected as Record<string, unknown>)[k],
        ),
    )
  );
}

export type CreationRequest = {
  appName: string;
  group: string;
  size: 'S' | 'M' | 'L';
  services: Array<{
    name: string;
    port: number;
    image?: string;
    replicas?: number;
    build: { enabled: boolean; context?: string };
  }>;
  database?: { enabled?: boolean; engine?: 'postgresql' };
  messaging?: { enabled?: boolean; subjects?: string[] };
};
export type Authority = { owner: string; group: string; team?: string };
function denied(): never {
  throw new Error('AppClaim publisher business input denied');
}
function keys(
  value: unknown,
  allowed: string[],
): asserts value is Record<string, any> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(k => !allowed.includes(k))
  )
    denied();
}
// Match the XRD's structural external-image constraint, not an OCI parser.
function validImage(value: unknown): boolean {
  // ASCII control whitespace is the explicit XRD contract.
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    // eslint-disable-next-line no-control-regex
    !/[\x09-\x0D\x20]/.test(value)
  );
}
function validateRequest(input: CreationRequest): void {
  keys(input, [
    'appName',
    'group',
    'size',
    'services',
    'database',
    'messaging',
  ]);
  if (
    typeof input.appName !== 'string' ||
    !/^[a-z]([a-z0-9-]{0,30}[a-z0-9])?$/.test(input.appName) ||
    !Array.isArray(input.services) ||
    input.services.length === 0
  )
    denied();
  const names = new Set<string>();
  const contexts = new Set<string>();
  for (const service of input.services) {
    keys(service, ['name', 'port', 'image', 'replicas', 'build']);
    // Pinned Catalog emits Service metadata.name = `${svc.name}-svc` (line 1012),
    // a DNS-1035 label, plus container name = svc.name. Do not invent a size engine.
    if (
      typeof service.name !== 'string' ||
      !/^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(service.name) ||
      `${service.name}-svc`.length > 63 ||
      names.has(service.name)
    )
      denied();
    names.add(service.name);
    keys(service.build, ['enabled', 'context']);
    if (typeof service.build.enabled !== 'boolean') denied();
    if (service.build.enabled) {
      if (
        typeof service.build.context !== 'string' ||
        contexts.has(service.build.context)
      )
        denied();
      contexts.add(service.build.context);
    }
    if (!service.build.enabled && !validImage(service.image)) denied();
  }
  if (input.database !== undefined) keys(input.database, ['enabled', 'engine']);
  if (input.messaging !== undefined) {
    keys(input.messaging, ['enabled', 'subjects']);
    if (
      input.messaging.subjects &&
      new Set(input.messaging.subjects).size !== input.messaging.subjects.length
    )
      denied();
  }
}
export type PreparedChange = {
  actor: string;
  group: string;
  filePath: string;
  bytes: string;
  target: {
    server: string;
    owner: string;
    repository: string;
    base: string;
    branch: string;
    path: string;
  };
};
export function normalizeClaim(input: CreationRequest, authority: Authority) {
  validateRequest(input);
  if (input.group !== authority.group) denied();
  const { group: _group, ...business } = input;
  if (!Object.hasOwn(REPLICA_PRESETS, business.size)) denied();
  const services = business.services.map(service => {
    if (Object.hasOwn(service, 'replicas')) {
      if (!Number.isInteger(service.replicas) || service.replicas! < 1)
        denied();
      return structuredClone(service);
    }
    return {
      ...structuredClone(service),
      replicas: REPLICA_PRESETS[business.size],
    };
  });
  const spec = {
    ...structuredClone(business),
    services,
    team: authority.team,
    gitea: { enabled: true, visibility: 'private', cicd: true },
  };
  if (!validateSpec(spec)) throw new Error('AppClaim publisher schema denied');
  const relative = `digiorg-core-dev/app-claims/AppClaim/${business.appName}.yaml`;
  const target = {
    server: 'https://digiorg.local/gitea',
    owner: 'DigiOrg',
    repository: 'app-config',
    base: 'main',
    branch: `appclaim/create/${business.appName}`,
    path: `claims/${relative}`,
  };
  return {
    version: 1 as const,
    actor: authority.owner,
    group: authority.group,
    team: authority.team,
    request: structuredClone(input),
    normalized: {
      ...spec,
      services: services.map((service, i) => ({
        ...service,
        replicaSource: Object.hasOwn(input.services[i], 'replicas')
          ? 'explicit'
          : 'size',
      })),
    },
    managed: {
      apiVersion: 'platform.digiorg.io/v1alpha1',
      kind: 'AppClaim',
      cluster: 'digiorg-core-dev',
      namespace: 'app-claims',
      owner: authority.group,
      system: 'app-claims',
      pushToGit: true,
      manifestLayout: 'cluster-scoped',
      gitea: spec.gitea,
    },
    target,
  };
}

export async function prepareClaim(
  ctx: ActionContext<CreationRequest>,
  authority: Authority,
): Promise<PreparedChange> {
  const review = normalizeClaim(ctx.input, authority);
  const { target } = review;
  const { group: _group, ...business } = ctx.input;
  const spec = {
    ...review.normalized,
    services: review.normalized.services.map(
      ({ replicaSource: _source, ...service }) => service,
    ),
  };
  const relative = target.path.substring('claims/'.length);
  const workspacePath = await fs.mkdtemp(
    path.join(ctx.workspacePath, 'appclaim-'),
  );
  const outputs: Record<string, unknown> = {};
  const action = createCrossplaneClaimAction({
    config: new ConfigReader({}),
    allowFooAppName: true,
    sourceFileUrl: `${target.server}/${target.owner}/${target.repository}/src/branch/${target.branch}/${target.path}`,
  });
  await action.handler({
    workspacePath,
    logger: ctx.logger,
    input: {
      apiVersion: 'platform.digiorg.io/v1alpha1',
      kind: 'AppClaim',
      clusters: ['digiorg-core-dev'],
      nameParam: 'appName',
      namespaceParam: 'claimNamespace',
      ownerParam: 'claimOwner',
      removeEmptyParams: false,
      excludeParams: [
        'claimNamespace',
        'claimOwner',
        'pushToGit',
        'targetBranch',
        'repoUrl',
        'manifestLayout',
      ],
      parameters: {
        ...structuredClone(spec),
        claimNamespace: 'app-claims',
        claimOwner: authority.group,
        pushToGit: true,
        targetBranch: target.branch,
        repoUrl: 'digiorg.local/gitea?owner=DigiOrg&repo=app-config',
        manifestLayout: 'cluster-scoped',
      },
    },
    output(name: string, value: unknown) {
      outputs[name] = value;
    },
  } as unknown as Parameters<typeof action.handler>[0]);
  const filePath = path.join(workspacePath, relative);
  await validateFiles(workspacePath, relative);
  const file = await fs.open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  let raw: Buffer;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error('AppClaim publisher file denied');
    raw = await file.readFile();
  } finally {
    await file.close();
  }
  const bytes = raw.toString('utf8');
  if (
    !raw.equals(Buffer.from(bytes, 'utf8')) ||
    !equal(outputs.filePaths, [filePath]) ||
    outputs.manifest !== bytes ||
    outputs.manifestEncoded !== raw.toString('base64')
  )
    throw new Error('AppClaim publisher generator output denied');
  const documents = parseAllDocuments(bytes, {
    uniqueKeys: true,
    strict: true,
  });
  if (
    documents.length !== 1 ||
    documents[0].errors.length ||
    documents[0].warnings.length
  )
    throw new Error('AppClaim publisher YAML denied');
  const manifest = documents[0].toJS({ maxAliasCount: 0 });
  const annotations = {
    'terasky.backstage.io/source-info': JSON.stringify({
      pushToGit: true,
      gitBranch: target.branch,
      gitRepo: 'digiorg.local/gitea?owner=DigiOrg&repo=app-config',
      gitLayout: 'cluster-scoped',
      basePath: 'digiorg-core-dev/app-claims/AppClaim',
    }),
    'terasky.backstage.io/add-to-catalog': 'true',
    'terasky.backstage.io/owner': authority.group,
    'terasky.backstage.io/system': 'app-claims',
    'terasky.backstage.io/source-file-url': `${target.server}/${target.owner}/${target.repository}/src/branch/${target.branch}/${target.path}`,
  };
  if (
    !equal(manifest, {
      apiVersion: 'platform.digiorg.io/v1alpha1',
      kind: 'AppClaim',
      metadata: {
        name: business.appName,
        namespace: 'app-claims',
        annotations,
      },
      spec: manifest?.spec,
    })
  )
    throw new Error('AppClaim publisher target metadata denied');
  validateGeneratedSpec(manifest.spec, spec);
  return {
    actor: authority.owner,
    group: authority.group,
    target,
    filePath,
    bytes,
  };
}

function validateGeneratedSpec(actual: unknown, expected: unknown): void {
  if (!validateSpec(actual) || !equal(actual, expected))
    throw new Error('AppClaim publisher generated schema or intent denied');
}
async function validateFiles(
  root: string,
  expected: string,
  prefix = '',
): Promise<void> {
  const entries = await fs.readdir(path.join(root, prefix));
  for (const name of entries) {
    const relative = prefix ? `${prefix}/${name}` : name;
    const stat = await fs.lstat(path.join(root, relative));
    if (stat.isDirectory() && expected.startsWith(`${relative}/`))
      await validateFiles(root, expected, relative);
    else if (relative !== expected || !stat.isFile() || stat.nlink !== 1)
      throw new Error('AppClaim publisher file denied');
  }
}
