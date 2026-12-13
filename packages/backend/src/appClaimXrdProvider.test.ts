import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  LoggerService,
  SchedulerServiceTaskRunner,
} from '@backstage/backend-plugin-api';
import { ConfigReader } from '@backstage/config';
import type { EntityProviderConnection } from '@backstage/plugin-catalog-node';
import { XRDTemplateEntityProvider } from '@terasky/backstage-plugin-kubernetes-ingestor';
import { parse } from 'yaml';
import { ScmIntegrations } from '@backstage/integration';
import { createPublishGiteaPullRequestAction } from './gitea/publishGiteaPullRequestAction';
import * as giteaClient from './gitea/giteaClient';

jest.mock('./gitea/giteaClient');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const XRD_FIXTURE_PATH = path.join(__dirname, '__fixtures__/appclaim-xrd.yaml');

type ResourceFetchOptions = {
  resourcePath: string;
};

type MutationEntity = {
  entity: TemplateEntity;
};

type TemplateEntity = {
  kind: string;
  metadata: {
    title?: string;
  };
  spec?: {
    parameters?: Array<{
      title: string;
      properties: Record<string, unknown>;
    }>;
    type?: string;
  };
};

async function generateAppClaimTemplates(
  fullSchema = false,
  mode: 'both' | 'v1' | 'v2legacy' | 'v2cluster' = 'both',
  otherXrd = false,
  candidateSchema = false,
) {
  const xrd = parse(fs.readFileSync(XRD_FIXTURE_PATH, 'utf8'));
  if (otherXrd) {
    xrd.spec.group = 'example.org';
    xrd.spec.claimNames.kind = 'OtherClaim';
    xrd.status.controllers.compositeResourceClaimType = {
      apiVersion: 'example.org/v1alpha1',
      kind: 'OtherClaim',
    };
    xrd.status.controllers.compositeResourceType.apiVersion =
      'example.org/v1alpha1';
  }
  if (fullSchema) {
    const actual = parse(
      fs.readFileSync(
        path.join(__dirname, '__fixtures__/appclaim-xrd-full.yaml'),
        'utf8',
      ),
    );
    xrd.spec.versions[0].schema = actual.spec.versions[0].schema;
  }
  if (candidateSchema) {
    const candidate = parse(
      fs.readFileSync(
        path.join(__dirname, '__fixtures__/appclaim-xrd-389.yaml'),
        'utf8',
      ),
    );
    xrd.spec.versions[0].schema = candidate.spec.versions[0].schema;
  }
  const v2Xrd = {
    ...xrd,
    apiVersion: 'apiextensions.crossplane.io/v2',
    spec: {
      ...xrd.spec,
      scope: mode === 'v2cluster' ? 'Cluster' : 'LegacyCluster',
    },
  };
  const config = new ConfigReader(
    parse(fs.readFileSync(path.join(REPO_ROOT, 'app-config.yaml'), 'utf8')),
  );
  const logger = {
    debug: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
  } as unknown as LoggerService;
  const taskRunner = {
    run: jest.fn(async ({ fn }: { fn: () => Promise<void> }) => fn()),
  } as unknown as SchedulerServiceTaskRunner;
  const resourceFetcher = {
    getClusters: jest.fn(async () => ['digiorg-core-dev']),
    fetchResources: jest.fn(async ({ resourcePath }: ResourceFetchOptions) => {
      if (
        resourcePath ===
        'apiextensions.crossplane.io/v1/compositeresourcedefinitions'
      ) {
        return mode === 'both' || mode === 'v1' ? [xrd] : [];
      }
      if (
        resourcePath ===
        'apiextensions.crossplane.io/v2/compositeresourcedefinitions'
      ) {
        return mode === 'v1' ? [] : [v2Xrd];
      }
      return [];
    }),
  } as unknown as ConstructorParameters<typeof XRDTemplateEntityProvider>[3];
  const mutations: unknown[] = [];
  const applyMutation = jest.fn(async (mutation: unknown) => {
    mutations.push(mutation);
  });
  const connection = {
    applyMutation,
  } as unknown as EntityProviderConnection;
  const provider = new XRDTemplateEntityProvider(
    taskRunner,
    logger,
    config,
    resourceFetcher,
  );

  await provider.connect(connection);

  const mutation = mutations[0] as {
    type: string;
    entities: MutationEntity[];
  };
  const templates = mutation.entities
    .map(entry => entry.entity)
    .filter(entity => entity.kind === 'Template');

  return {
    applyMutation,
    config,
    mutation,
    resourceFetcher,
    templates,
    v2Xrd,
    xrd,
  };
}

async function generatedTaskHarness(appName: unknown, services?: unknown) {
  const { config, templates, xrd } = await generateAppClaimTemplates(
    true,
    'both',
    false,
    services !== undefined,
  );
  const client = giteaClient as jest.Mocked<typeof giteaClient>;
  jest.resetAllMocks();
  client.createBranch.mockResolvedValue(undefined);
  client.getFileContents.mockResolvedValue(undefined);
  client.changeFiles.mockResolvedValue(undefined);
  client.findOpenPullRequestByHead.mockResolvedValue(undefined);
  client.createPullRequest.mockResolvedValue({
    number: 1,
    html_url: 'https://example.invalid/pr/1',
    head: { ref: 'create-myapp-resource' },
    base: { ref: 'main' },
  });
  const integrations = ScmIntegrations.fromConfig(
    new ConfigReader({
      integrations: {
        gitea: [
          {
            host: 'digiorg.local',
            baseUrl: 'https://digiorg.local/gitea',
            password: 'test-token',
          },
        ],
      },
    }),
  );
  const actionDir = path.dirname(
    require.resolve(
      '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils/package.json',
    ),
  );
  const claim = require(path.join(
    actionDir,
    'dist/actions/claim-templating.cjs.js',
  )).createCrossplaneClaimAction({ config });
  const publish = createPublishGiteaPullRequestAction({ integrations });
  const backendDir = path.dirname(
    require.resolve('@backstage/plugin-scaffolder-backend/package.json'),
  );
  const Runner = require(path.join(
    backendDir,
    'dist/scaffolder/tasks/NunjucksWorkflowRunner.cjs.js',
  )).NunjucksWorkflowRunner;
  const workingDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'generated-task-'),
  );
  const runner = new Runner({
    integrations,
    workingDirectory,
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
    },
    actionRegistry: {
      get: async (id: string) => {
        if (id === claim.id) return claim;
        if (id === publish.id) return publish;
        throw new Error(`Unexpected action ${id}`);
      },
    },
  });
  const parameters = {
    ...(appName === undefined ? {} : { appName }),
    ...(services === undefined ? {} : { services }),
    team: 'platform-team',
    size: 'S',
    xrName: 'myapp',
    xrNamespace: 'app-claims',
    owner: 'group:default/platform-team',
    pushToGit: true,
    manifestLayout: 'custom',
    basePath: '',
  };
  const task = {
    spec: {
      apiVersion: 'scaffolder.backstage.io/v1beta3',
      parameters,
      steps: (templates[0].spec as any).steps,
      output: {},
    },
    cancelSignal: new AbortController().signal,
    getWorkspaceName: async () => 'task',
    getInitiatorCredentials: async () => ({}),
    emitLog: async () => {},
    isDryRun: false,
  };
  return {
    client,
    schema: xrd.spec.versions[0].schema.openAPIV3Schema,
    run: async () => {
      try {
        return await runner.execute(task);
      } finally {
        fs.rmSync(workingDirectory, { recursive: true, force: true });
      }
    },
  };
}

describe('AppClaim XRD reconciliation through kubernetes-ingestor 3.15.0', () => {
  it('emits exactly one Template for AppClaim when controllers status is complete', async () => {
    const ingestorPackage = JSON.parse(
      fs.readFileSync(
        require.resolve(
          '@terasky/backstage-plugin-kubernetes-ingestor/package.json',
        ),
        'utf8',
      ),
    ) as { version: string };
    const { applyMutation, mutation, resourceFetcher, templates, v2Xrd, xrd } =
      await generateAppClaimTemplates();
    expect({
      apiVersion: xrd.apiVersion,
      kind: xrd.kind,
      metadataName: xrd.metadata.name,
      group: xrd.spec.group,
      names: xrd.spec.names,
      claimNames: xrd.spec.claimNames,
      version: xrd.spec.versions[0].name,
      controllers: xrd.status.controllers,
    }).toEqual({
      apiVersion: 'apiextensions.crossplane.io/v1',
      kind: 'CompositeResourceDefinition',
      metadataName: 'applications.platform.digiorg.io',
      group: 'platform.digiorg.io',
      names: {
        kind: 'Application',
        plural: 'applications',
      },
      claimNames: {
        kind: 'AppClaim',
        plural: 'appclaims',
      },
      version: 'v1alpha1',
      controllers: {
        compositeResourceType: {
          apiVersion: 'platform.digiorg.io/v1alpha1',
          kind: 'Application',
        },
        compositeResourceClaimType: {
          apiVersion: 'platform.digiorg.io/v1alpha1',
          kind: 'AppClaim',
        },
      },
    });
    expect(v2Xrd).toMatchObject({
      apiVersion: 'apiextensions.crossplane.io/v2',
      metadata: {
        name: xrd.metadata.name,
      },
      spec: {
        scope: 'LegacyCluster',
        group: 'platform.digiorg.io',
        names: {
          kind: 'Application',
          plural: 'applications',
        },
        claimNames: {
          kind: 'AppClaim',
          plural: 'appclaims',
        },
      },
    });
    expect(ingestorPackage.version).toBe('3.15.0');
    expect(resourceFetcher.fetchResources).toHaveBeenCalledWith({
      clusterName: 'digiorg-core-dev',
      resourcePath:
        'apiextensions.crossplane.io/v1/compositeresourcedefinitions',
    });
    expect(resourceFetcher.fetchResources).toHaveBeenCalledWith({
      clusterName: 'digiorg-core-dev',
      resourcePath:
        'apiextensions.crossplane.io/v2/compositeresourcedefinitions',
    });
    expect(applyMutation).toHaveBeenCalledTimes(1);
    expect(mutation.type).toBe('full');

    expect(templates).toHaveLength(1);
    expect(templates[0].metadata.title).toBe('AppClaim');
    expect(templates[0].spec?.type).toBe('applications.platform.digiorg.io');

    const metadataParameters = templates[0].spec?.parameters?.find(
      parameter => parameter.title === 'Resource Metadata',
    );
    const specParameters = templates[0].spec?.parameters?.find(
      parameter => parameter.title === 'Resource Spec',
    );

    expect(metadataParameters?.properties.xrNamespace).toMatchObject({
      default: 'app-claims',
      enum: ['app-claims'],
      type: 'string',
      'ui:widget': 'hidden',
    });
    expect(specParameters?.properties.appName).toEqual({
      description: 'The workload identity and namespace created by Crossplane',
      type: 'string',
    });
  });

  it.each(['v1', 'v2legacy'] as const)(
    'requires appName for the %s AppClaim form',
    async mode => {
      const { templates } = await generateAppClaimTemplates(true, mode);
      const spec = templates[0].spec?.parameters?.find(
        p => p.title === 'Resource Spec',
      ) as { required?: string[] };
      expect(spec.required).toContain('appName');
    },
  );

  it('does not change requiredness for another XRD', async () => {
    const { templates } = await generateAppClaimTemplates(true, 'v1', true);
    const spec = templates[0].spec?.parameters?.find(
      p => p.title === 'Resource Spec',
    ) as { required?: string[] };
    expect(spec.required ?? []).not.toContain('appName');
  });

  it('does not require AppClaim fields for a v2 cluster-scoped Application', async () => {
    const { templates } = await generateAppClaimTemplates(true, 'v2cluster');
    const spec = templates[0].spec?.parameters?.find(
      p => p.title === 'Resource Spec',
    ) as { required?: string[] };
    expect(spec.required ?? []).not.toContain('appName');
  });

  it('validates appName on the actual generated form schema', async () => {
    const { templates } = await generateAppClaimTemplates(true);
    const spec = templates[0].spec?.parameters?.find(
      p => p.title === 'Resource Spec',
    );
    expect(spec).toBeDefined();
    const validator = require('@rjsf/validator-ajv8').default;
    const validate = (appName?: string) =>
      validator.validateFormData(
        appName === undefined
          ? { team: 'platform-team', size: 'S' }
          : { appName, team: 'platform-team', size: 'S' },
        spec,
      ).errors;
    expect(validate()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'required',
          params: { missingProperty: 'appName' },
        }),
      ]),
    );
    expect(validate('')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ property: '.appName' }),
      ]),
    );
    expect(validate('Invalid_Name')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ property: '.appName', name: 'pattern' }),
      ]),
    );
    expect(validate('myapp')).toEqual([]);
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['whitespace', '   '],
    ['number', 42],
    ['boolean', false],
    ['object', {}],
  ])(
    'rejects %s appName before the publication step',
    async (_label, appName) => {
      const { config, templates } = await generateAppClaimTemplates();
      const steps = (
        templates[0].spec as unknown as { steps: Array<{ action: string }> }
      ).steps;
      expect(steps.map(step => step.action)).toEqual([
        'terasky:claim-template',
        'publish:gitea:pull-request',
      ]);
      const actionDir = path.dirname(
        require.resolve(
          '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils/package.json',
        ),
      );
      const { createCrossplaneClaimAction } = require(path.join(
        actionDir,
        'dist/actions/claim-templating.cjs.js',
      ));
      const action = createCrossplaneClaimAction({ config });
      const workspacePath = fs.mkdtempSync(
        path.join(os.tmpdir(), 'appclaim-negative-'),
      );
      const publish = jest.fn();
      try {
        const parameters = {
          ...(appName === undefined ? {} : { appName }),
          xrName: 'myapp',
          xrNamespace: 'app-claims',
          owner: 'group:default/platform-team',
          pushToGit: true,
          manifestLayout: 'custom',
          basePath: '',
        };
        const run = async () => {
          await action.handler({
            input: {
              apiVersion: 'platform.digiorg.io/v1alpha1',
              kind: 'AppClaim',
              clusters: ['temp'],
              excludeParams: [
                'owner',
                'pushToGit',
                'basePath',
                'manifestLayout',
                'xrName',
                'xrNamespace',
              ],
              nameParam: 'xrName',
              namespaceParam: 'xrNamespace',
              ownerParam: 'owner',
              parameters,
              removeEmptyParams: true,
            },
            logger: { info: jest.fn() },
            output: jest.fn(),
            workspacePath,
          });
          publish();
        };
        await expect(run()).rejects.toThrow(/appName/i);
        expect(publish).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(workspacePath, { force: true, recursive: true });
      }
    },
  );

  it.each([undefined, null, '', '   ', 42, false])(
    'stops generated task before any Gitea transport for appName %p',
    async appName => {
      const { run, client } = await generatedTaskHarness(appName);
      await expect(run()).rejects.toThrow(/appName/i);
      expect(client.createBranch).not.toHaveBeenCalled();
      expect(client.changeFiles).not.toHaveBeenCalled();
      expect(client.createPullRequest).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null, '', 'bad image'])(
    'blocks invalid external image %p before publisher transport',
    async image => {
      const { run, client } = await generatedTaskHarness('myapp', [
        { name: 'api', port: 80, image },
      ]);
      await expect(run()).rejects.toThrow(/image/i);
      expect(client.createBranch).not.toHaveBeenCalled();
      expect(client.changeFiles).not.toHaveBeenCalled();
      expect(client.createPullRequest).not.toHaveBeenCalled();
    },
  );

  it('publishes the build-without-image manifest through the generated task', async () => {
    const { run, client } = await generatedTaskHarness('myapp', [
      { name: 'api', port: 80, build: { enabled: true } },
    ]);
    await run();
    expect(client.createPullRequest).toHaveBeenCalledTimes(1);
    const files = client.changeFiles.mock.calls[0][3].files;
    const manifest = parse(
      Buffer.from(files[0].content!, 'base64').toString('utf8'),
    );
    expect(manifest.spec.services[0]).not.toHaveProperty('image');
    expect(manifest.spec.services[0].build.enabled).toBe(true);
  });

  it('publishes the schema-complete generated manifest through the real task and publisher', async () => {
    const { run, client, schema } = await generatedTaskHarness('myapp');
    await run();
    expect(client.createBranch).toHaveBeenCalledTimes(1);
    expect(client.createPullRequest).toHaveBeenCalledTimes(1);
    const changes = client.changeFiles.mock.calls[0][3].files;
    expect(changes).toHaveLength(1);
    expect(changes[0].content).toBeDefined();
    const manifest = parse(
      Buffer.from(changes[0].content!, 'base64').toString('utf8'),
    );
    expect(manifest.metadata.namespace).toBe('app-claims');
    expect(manifest.spec.appName).toBe('myapp');
    expect(manifest.spec.team).toBe('platform-team');
    expect(manifest.spec.size).toBe('S');
    const validator = require('@rjsf/validator-ajv8').default;
    expect(validator.validateFormData(manifest, schema).errors).toEqual([]);
  });

  it('keeps other claim kinds compatible without appName', async () => {
    const { config } = await generateAppClaimTemplates(true);
    const actionDir = path.dirname(
      require.resolve(
        '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils/package.json',
      ),
    );
    const action = require(path.join(
      actionDir,
      'dist/actions/claim-templating.cjs.js',
    )).createCrossplaneClaimAction({ config });
    const workspacePath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'other-claim-'),
    );
    const output = jest.fn();
    try {
      await action.handler({
        input: {
          apiVersion: 'example.org/v1',
          kind: 'OtherClaim',
          parameters: {
            xrName: 'other',
            xrNamespace: 'ns',
            owner: 'team',
            manifestLayout: 'custom',
            basePath: '',
          },
          nameParam: 'xrName',
          namespaceParam: 'xrNamespace',
          ownerParam: 'owner',
          excludeParams: [
            'xrName',
            'xrNamespace',
            'owner',
            'manifestLayout',
            'basePath',
          ],
          clusters: ['temp'],
          removeEmptyParams: true,
        },
        logger: { info: jest.fn() },
        output,
        workspacePath,
      });
      expect(output).toHaveBeenCalledWith('filePaths', expect.any(Array));
    } finally {
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('rejects removal of appName from the generated manifest before output', async () => {
    const { config } = await generateAppClaimTemplates(true);
    const actionDir = path.dirname(
      require.resolve(
        '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils/package.json',
      ),
    );
    const action = require(path.join(
      actionDir,
      'dist/actions/claim-templating.cjs.js',
    )).createCrossplaneClaimAction({ config });
    const workspacePath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'excluded-name-'),
    );
    const output = jest.fn();
    try {
      await expect(
        action.handler({
          input: {
            apiVersion: 'platform.digiorg.io/v1alpha1',
            kind: 'AppClaim',
            parameters: { appName: 'myapp', xrName: 'myapp' },
            nameParam: 'xrName',
            namespaceParam: 'xrNamespace',
            ownerParam: 'owner',
            excludeParams: ['appName'],
            clusters: ['temp'],
            removeEmptyParams: true,
          },
          logger: { info: jest.fn() },
          output,
          workspacePath,
        }),
      ).rejects.toThrow(/appName/);
      expect(output).not.toHaveBeenCalled();
      expect(fs.readdirSync(workspacePath)).toEqual([]);
    } finally {
      fs.rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it('writes an explicit claim namespace while preserving appName in spec', async () => {
    const { config, templates } = await generateAppClaimTemplates();
    const metadataParameters = templates[0].spec?.parameters?.find(
      parameter => parameter.title === 'Resource Metadata',
    );
    const xrNamespaceSchema = metadataParameters?.properties.xrNamespace as {
      default?: string;
    };
    const xrNamespace = xrNamespaceSchema.default;
    expect(xrNamespace).toBe('app-claims');

    const actionPackageDir = path.dirname(
      require.resolve(
        '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils/package.json',
      ),
    );
    const actionModule = require(path.join(
      actionPackageDir,
      'dist/actions/claim-templating.cjs.js',
    )) as {
      createCrossplaneClaimAction: (options: { config: ConfigReader }) => {
        handler: (context: {
          input: Record<string, unknown>;
          logger: { info: jest.Mock };
          output: jest.Mock;
          workspacePath: string;
        }) => Promise<void>;
      };
    };
    const action = actionModule.createCrossplaneClaimAction({ config });
    const workspacePath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'appclaim-action-'),
    );
    const outputs = new Map<string, unknown>();

    try {
      await action.handler({
        input: {
          apiVersion: 'platform.digiorg.io/v1alpha1',
          clusters: ['temp'],
          excludeParams: [
            'owner',
            'pushToGit',
            'basePath',
            'manifestLayout',
            'targetBranch',
            'repoUrl',
            'clusters',
            'xrName',
            'xrNamespace',
          ],
          kind: 'AppClaim',
          nameParam: 'xrName',
          namespaceParam: 'xrNamespace',
          ownerParam: 'owner',
          parameters: {
            appName: 'myapp',
            basePath: '',
            manifestLayout: 'custom',
            owner: 'group:default/platform-team',
            pushToGit: false,
            xrName: 'myapp',
            xrNamespace,
          },
          removeEmptyParams: true,
        },
        logger: { info: jest.fn() },
        output: jest.fn((name: string, value: unknown) => {
          outputs.set(name, value);
        }),
        workspacePath,
      });

      const [manifestPath] = outputs.get('filePaths') as string[];
      const manifest = parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(manifest.metadata.namespace).toBe('app-claims');
      expect(manifest.spec.appName).toBe('myapp');
      expect(manifest.spec).not.toHaveProperty('xrNamespace');
    } finally {
      fs.rmSync(workspacePath, { force: true, recursive: true });
    }
  });
});
