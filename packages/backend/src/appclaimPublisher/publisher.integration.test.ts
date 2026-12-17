/* eslint jest/expect-expect: ["error", { "assertFunctionNames": ["expect", "execute"] }] */
// execute() asserts the real transport count, task outcome and log redaction.
import { ConfigReader } from '@backstage/config';
import { DefaultHttpAuthService } from '@backstage/backend-defaults/httpAuth';
import {
  registerPublisherActions,
  appclaimPublisherModule,
  publisherCollisionReaderExtensionPoint,
} from './module';
import { scaffolderActionsExtensionPoint } from '@backstage/plugin-scaffolder-node';
import { giteaFixture, fixtureChange } from './fixtures/gitea.fixture';
import { createBackend } from '@backstage/backend-defaults';
import { rootHttpRouterServiceFactory } from '@backstage/backend-defaults/rootHttpRouter';
import {
  coreServices,
  createServiceFactory,
  createBackendModule,
} from '@backstage/backend-plugin-api';
import { authorizePublisher } from './authorize';
import { SqlOwnershipStore } from './ownership';
import { receiptBinding, type Phase, type PhaseReceipt } from './phases';
import type { PreparedChange } from './prepare';
import { normalizeClaim } from './prepare';
import { previewDigest } from './consistency';
import { journeyTemplate } from './template';
import { journeyTemplateModule } from './templateModule';
import coverage from './fixtures/collision-coverage.json';
import type {
  InventoryQuery,
  InventoryPage,
  InventoryEvidence,
} from './conflicts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { strict as assert } from 'node:assert';
import * as generator from '@terasky/backstage-plugin-scaffolder-backend-module-terasky-utils';
import { parse, stringify } from 'yaml';

const P = path.resolve(__dirname, '../../../../node_modules');
// Private constructors are test fixtures ONLY. Shipping code uses the public AuthService.
const {
  TokenFactory,
} = require(`${P}/@backstage/plugin-auth-backend/dist/identity/TokenFactory.cjs.js`);
const {
  UserTokenHandler,
} = require(`${P}/@backstage/backend-defaults/dist/entrypoints/auth/user/UserTokenHandler.cjs.js`);
const {
  DefaultPluginTokenHandler,
} = require(`${P}/@backstage/backend-defaults/dist/entrypoints/auth/plugin/PluginTokenHandler.cjs.js`);
const {
  DefaultAuthService,
} = require(`${P}/@backstage/backend-defaults/dist/entrypoints/auth/DefaultAuthService.cjs.js`);
const {
  DatabaseTaskStore,
} = require(`${P}/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/DatabaseTaskStore.cjs.js`);
const {
  StorageTaskBroker,
} = require(`${P}/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/StorageTaskBroker.cjs.js`);
const {
  NunjucksWorkflowRunner,
} = require(`${P}/@backstage/plugin-scaffolder-backend/dist/scaffolder/tasks/NunjucksWorkflowRunner.cjs.js`);
const {
  DefaultTemplateActionRegistry,
} = require(`${P}/@backstage/plugin-scaffolder-backend/dist/scaffolder/actions/TemplateActionRegistry.cjs.js`);
const {
  createRouter,
} = require(`${P}/@backstage/plugin-scaffolder-backend/dist/service/router.cjs.js`);
const express = require('express');
const knex = require('knex');
const jose = require('jose');

const USER = 'user:default/alice';
const GROUP = 'group:default/team';
const ISS = 'https://backstage.fixture.invalid';
const ORIGIN = 'https://idp.fixture.invalid';
const CLAIM = 'https://digiorg.io/appclaim/publisher-origin';
const quiet: any = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return this;
  },
};
const root = os.tmpdir();

describe('registered server owned publisher S0', () => {
  let dir: string;
  let mapping: string;
  let db: any;
  let secondDbForConcurrency: any;
  let ownershipDbs: any[];
  let ownershipClients: SqlOwnershipStore[];
  let ownershipSelections: number[];
  let store: any;
  let broker: any;
  let runner: any;
  let auth: any;
  let factory: any;
  let server: http.Server;
  let fake: http.Server;
  let base: string;
  let fakeUrl: string;
  let writes: any[];
  let phaseWrites: any[] = [];
  let dispatchStates: Array<{ phase: Phase; state: string | undefined }> = [];
  let publishedReceipts: PhaseReceipt[] = [];
  let verificationReads = 0;
  let ownershipMutations: string[] = [];
  let afterPhase: (phase: Phase) => Promise<void> = async () => {};
  let receiptFixture: (r: PhaseReceipt) => unknown = r => r;
  let lostPhase: Phase | undefined;
  let verificationStatus = 200;
  let verificationFixture: (value: any) => any = value => value;
  let duringVerification: () => Promise<void> = async () => {};
  let taskUnderTest: any;
  let beforeDispatch: (change: PreparedChange) => Promise<void>;
  let claimInventory: Array<{ name: string }> = [];
  let inventoryReads: InventoryQuery[] = [];
  let revision = 'fixture-1';
  let exclusionRevision = 'fixture-exclusion-1';
  let duringRead: () => Promise<void> = async () => {};
  let pageFixture: (query: InventoryQuery) => any;
  let responseStatus = 200;
  let malformedResponse = false;
  let stallResponse = false;
  let evidenceFixture = (value: InventoryEvidence): any => value;
  const evidence = (
    binding: string,
    scopes: readonly string[],
  ): InventoryEvidence => ({
    binding,
    revision,
    currency: 'authoritative',
    visibility: [...scopes],
    exclusion: {
      binding,
      revision: exclusionRevision,
      scopes: [...scopes],
      controlled: true,
    },
  });
  const defaultPage = (query: InventoryQuery): InventoryPage => ({
    outcome: 'ok',
    location: query.location,
    cursor: query.cursor,
    binding: query.binding,
    scope: query.scope,
    revision,
    total: query.scope === 'claims' ? claimInventory.length : 0,
    items:
      query.scope === 'claims'
        ? claimInventory.map(c => ({ id: c.name, keys: [`appName:${c.name}`] }))
        : [],
    next: null,
    complete: true,
  });
  let signer: any;
  let header: any;
  let original: any;
  let token: string;
  let requestToken: string;
  let template: any;
  let config: ConfigReader;
  let preservePreviewDigest = false;
  const policy = () => ({
    version: 1,
    teams: { [GROUP]: 'platform-team' },
    bindings: [
      { issuer: ORIGIN, subject: 'subject-1', userRef: USER, groups: [GROUP] },
    ],
  });
  async function replacePolicy(value: any) {
    await fs.writeFile(
      `${mapping}.new`,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
    await fs.rename(`${mapping}.new`, mapping);
  }
  async function signed(extra: any = {}, h: any = header) {
    return new jose.SignJWT({ ...original, ...extra })
      .setProtectedHeader(h)
      .sign(signer);
  }
  async function openSql() {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: path.join(dir, 'queue.sqlite') },
      useNullAsDefault: true,
      pool: { min: 1, max: 1 },
    });
    store = await DatabaseTaskStore.create({ database: db });
    if (broker) broker.storage = store;
    else
      broker = new StorageTaskBroker(store, quiet, new ConfigReader({}), auth);
  }
  beforeAll(async () => {
    await fs.mkdir(root, { recursive: true });
    dir = await fs.mkdtemp(path.join(root, 'publisher-'));
    mapping = path.join(dir, 'mapping.json');
    writes = [];
    beforeDispatch = async () => {};
    fake = http.createServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/fixture/inventory') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const query = JSON.parse(body) as InventoryQuery;
        inventoryReads.push(query);
        const page = pageFixture(query);
        await duringRead();
        if (stallResponse) return;
        res.statusCode = responseStatus;
        if (responseStatus === 302)
          res.setHeader('location', `${fakeUrl}/fixture/inventory`);
        res.setHeader('content-type', 'application/json');
        res.end(
          malformedResponse ? 'private-secret-not-json' : JSON.stringify(page),
        );
        return;
      }
      if (req.method === 'GET' && req.url === '/.backstage/auth/v1/jwks.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(await factory.listPublicKeys()));
        return;
      }
      if (req.method === 'GET' && req.url === '/fixture/result') {
        verificationReads += 1;
        await duringVerification();
        res.statusCode = verificationStatus;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(
            verificationFixture({
              outcome: 'verified',
              receipts: publishedReceipts,
            }),
          ),
        );
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const intent = JSON.parse(body);
      const phase = req.headers['x-fixture-phase'] as Phase;
      const observed = await ownershipClients[1].lookup(intent.target.path);
      dispatchStates.push({ phase, state: observed?.state });
      const receipt: PhaseReceipt = {
        phase,
        binding: receiptBinding(intent),
        id: {
          'branch-created': intent.target.branch,
          'content-written': createHash('sha256')
            .update(intent.bytes)
            .digest('hex'),
          'pr-created': '1',
        }[phase],
      };
      phaseWrites.push({ method: req.method, url: req.url, body: intent });
      if (phase === 'pr-created')
        writes.push({ method: req.method, url: req.url, body: intent });
      publishedReceipts.push(receipt);
      await afterPhase(phase);
      if (lostPhase === phase) {
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(receiptFixture(receipt)));
    });
    await new Promise<void>(r => fake.listen(0, '127.0.0.1', r));
    fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const keys: any[] = [];
    factory = new TokenFactory({
      issuer: ISS,
      logger: quiet,
      keyDurationSeconds: 300,
      keyStore: {
        async addKey(k: any) {
          keys.push(k);
        },
        async listKeys() {
          return { items: keys.map(key => ({ key, createdAt: new Date() })) };
        },
      },
    });
    token = (
      await factory.issueToken({
        claims: {
          sub: USER,
          ent: [USER],
          [CLAIM]: {
            issuer: ORIGIN,
            subject: 'subject-1',
            expiresAt: Math.floor(Date.now() / 1000) + 240,
          },
        },
      })
    ).token;
    requestToken = token;
    original = jose.decodeJwt(token);
    const key = await factory.getKey();
    signer = await jose.importJWK(key);
    header = { typ: 'vnd.backstage.user', alg: key.alg, kid: key.kid };
    const pluginHandler = new DefaultPluginTokenHandler(
      quiet,
      'scaffolder',
      {
        async getPrivateSigningKey() {
          return key;
        },
      },
      key.alg,
      300,
      {
        async getBaseUrl() {
          return fakeUrl;
        },
      },
    );
    const userHandler = new UserTokenHandler(
      { async refreshKeyStore() {}, getKey: jose.createLocalJWKSet({ keys }) },
      quiet,
    );
    auth = new DefaultAuthService(
      userHandler,
      pluginHandler,
      { async verifyToken() {} },
      'scaffolder',
      false,
      {},
    );
    await openSql();
    const actions: any[] = [];
    ownershipDbs = [0, 1].map(() =>
      knex({
        client: 'better-sqlite3',
        connection: { filename: path.join(dir, 'ownership.sqlite') },
        useNullAsDefault: true,
        pool: { min: 1, max: 1 },
      }),
    );
    await SqlOwnershipStore.createLocalSchema(ownershipDbs[0]);
    ownershipDbs.forEach(client =>
      client.on('query', (q: any) => {
        if (/^(insert|update|delete)/i.test(q.sql))
          ownershipMutations.push(q.sql);
      }),
    );
    ownershipClients = ownershipDbs.map(
      client => new SqlOwnershipStore(client),
    );
    ownershipSelections = [];
    config = new ConfigReader({
      appclaimPublisher: {
        enabled: true,
        journey: { enabled: true },
        mappingFile: mapping,
        backstageIssuer: ISS,
      },
      scaffolder: { workingDirectory: dir },
    });
    registerPublisherActions(
      { addActions: (...a: any[]) => actions.push(...a) } as any,
      config,
      auth,
      {
        async prepare(intent: any) {
          assert.equal(
            await fs.readFile(intent.filePath, 'utf8'),
            intent.bytes,
          );
          assert.equal((await fs.lstat(intent.filePath)).isFile(), true);
          await beforeDispatch(intent);
          return {
            async send(phase: Phase) {
              const response = await fetch(
                `${fakeUrl}/api/v1/repos/DigiOrg/app-config/${
                  {
                    'pr-created': 'pulls',
                    'branch-created': 'branches',
                    'content-written': 'contents',
                  }[phase]
                }`,
                {
                  method: 'POST',
                  redirect: 'error',
                  headers: {
                    'content-type': 'application/json',
                    'x-fixture-phase': phase,
                  },
                  body: JSON.stringify(intent),
                },
              );
              if (!response.ok) throw new Error('fixture transport failed');
              return response.json();
            },
          };
        },
        async verify() {
          const response = await fetch(`${fakeUrl}/fixture/result`, {
            redirect: 'error',
          });
          if (!response.ok) throw new Error('fixture verification unavailable');
          return response.json();
        },
      },
      {
        current: (binding, scopes) =>
          evidenceFixture(evidence(binding, scopes)),
        async page(query, signal) {
          const response = await fetch(`${fakeUrl}/fixture/inventory`, {
            method: 'POST',
            redirect: 'error',
            signal,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(query),
          });
          const value = await response.json();
          return {
            ...value,
            outcome: response.status === 200 ? 'ok' : 'unknown',
          };
        },
      },
      () => {
        const index = ownershipSelections.length % 2;
        ownershipSelections.push(index);
        return ownershipClients[index];
      },
    );
    template = {
      apiVersion: 'scaffolder.backstage.io/v1beta3',
      kind: 'Template',
      metadata: { name: 'publisher', namespace: 'default' },
      spec: {
        type: 'service',
        owner: USER,
        steps: [
          {
            id: 'publish',
            action: 'appclaim:publish',
            input: {
              appName: 'fixture-app',
              group: GROUP,
              size: 'S',
              services: [
                {
                  name: 'web',
                  port: 8080,
                  build: { enabled: true, context: '.' },
                },
              ],
            },
          },
        ],
      },
    };
    const registry = {
      async list() {
        return { actions: [] };
      },
    };
    const permissions = {
      async authorize(p: any[]) {
        return p.map(() => ({ result: 'ALLOW' }));
      },
      async authorizeConditional(p: any[]) {
        return p.map(() => ({ result: 'ALLOW' }));
      },
    };
    const httpAuth = DefaultHttpAuthService.create({
      auth,
      discovery: {
        async getExternalBaseUrl() {
          return fakeUrl;
        },
      } as any,
      pluginId: 'scaffolder',
    });
    const router = await createRouter({
      logger: quiet,
      config,
      taskBroker: broker,
      concurrentTasksLimit: 0,
      actions,
      actionsRegistry: registry,
      catalog: {
        async getEntityByRef(ref: any) {
          return (
            typeof ref === 'string'
              ? ref.toLowerCase().startsWith('template:')
              : ref.kind.toLowerCase() === 'template'
          )
            ? template
            : {
                apiVersion: 'backstage.io/v1alpha1',
                kind: 'User',
                metadata: { name: 'alice' },
              };
        },
      },
      auth,
      httpAuth,
      permissions,
    });
    const app = express();
    app.use(router);
    app.use((err: any, _req: any, res: any, _next: any) =>
      res.status(400).json({ error: err.message }),
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const actionRegistry = new DefaultTemplateActionRegistry(registry, quiet);
    for (const action of actions) actionRegistry.register(action);
    runner = new NunjucksWorkflowRunner({
      logger: quiet,
      workingDirectory: dir,
      config,
      integrations: { byUrl() {} },
      actionRegistry,
    });
  });
  afterAll(async () => {
    // Locked broker cancellation subscriptions consume completion on a 1s poll;
    // allow that poll and its final timer to finish BEFORE closing their SQL store.
    await new Promise(r => setTimeout(r, 2100));
    if (server) await new Promise<void>(r => server.close(() => r()));
    if (fake) await new Promise<void>(r => fake.close(() => r()));
    if (db) await db.destroy();
    if (secondDbForConcurrency) await secondDbForConcurrency.destroy();
    for (const client of ownershipDbs ?? []) await client.destroy();
  });
  beforeEach(async () => {
    await ownershipDbs[0]('appclaim_publisher_ownership').delete();
    ownershipSelections = [];
    writes.length = 0;
    phaseWrites = [];
    dispatchStates = [];
    publishedReceipts = [];
    verificationReads = 0;
    ownershipMutations = [];
    afterPhase = async () => {};
    receiptFixture = r => r;
    lostPhase = undefined;
    verificationStatus = 200;
    verificationFixture = value => value;
    duringVerification = async () => {};
    claimInventory = [];
    inventoryReads = [];
    revision = 'fixture-1';
    exclusionRevision = 'fixture-exclusion-1';
    duringRead = async () => {};
    pageFixture = defaultPage;
    responseStatus = 200;
    malformedResponse = false;
    stallResponse = false;
    evidenceFixture = value => value;
    beforeDispatch = async () => {};
    requestToken = token;
    template.spec.steps[0].input = {
      appName: 'fixture-app',
      group: GROUP,
      size: 'S',
      services: [
        { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
      ],
    };
    preservePreviewDigest = false;
    await replacePolicy(policy());
  });
  async function post(url: string, proof?: string, retry = false) {
    const input = template.spec.steps[0].input;
    if (!retry && !preservePreviewDigest) {
      try {
        const { expectedPreviewDigest: _digest, ...request } = input;
        input.expectedPreviewDigest = previewDigest(
          normalizeClaim(request, {
            owner: USER,
            group: GROUP,
            team: 'platform-team',
          }),
        );
      } catch {
        // Invalid business cases must reach their original validator, not a missing digest guard.
        input.expectedPreviewDigest = `sha256:${'0'.repeat(64)}`;
      }
    }
    const response = await fetch(`${base}${url}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${requestToken}`,
      },
      body: JSON.stringify({
        ...(!retry
          ? { templateRef: 'template:default/publisher', values: {} }
          : {}),
        secrets: proof ? { publisherIdentityToken: proof } : {},
      }),
    });
    const value: any = await response.json();
    expect({ status: response.status, error: value.error }).toEqual({
      status: 201,
      error: undefined,
    });
    return value.id;
  }
  async function execute(id: string, success: boolean) {
    const task = await broker.claim();
    expect(task.taskId).toBe(id);
    let error: any;
    try {
      await runner.execute(task);
    } catch (e) {
      error = e;
    }
    await task.complete(error ? 'failed' : 'completed');
    if (success) expect(error).toBeUndefined();
    expect(writes).toHaveLength(success ? 1 : 0);
    if (!success) expect(phaseWrites).toHaveLength(0);
    if (!success) expect(ownershipMutations).toHaveLength(0);
    if (!success) expect(error).toBeDefined();
    const events = await db('task_events').where({ task_id: id });
    expect(JSON.stringify(events)).not.toContain(token);
    return error;
  }
  async function startJourneyBackend(
    overrides: Record<string, unknown> = {},
    native?: {
      capture(actions: any[]): void;
      missingReader?: boolean;
      missingCredential?: boolean;
      schemaFailure?: boolean;
    },
  ) {
    // Real registered plugin/module, default HttpAuth + credentials barrier.
    // Only signing authority, loopback Catalog and queue are isolated fixtures.
    const backend = createBackend();
    let registeredServer: any;
    backend.add(
      createServiceFactory({
        service: coreServices.rootConfig,
        deps: {},
        factory: async () =>
          new ConfigReader({
            app: { baseUrl: ISS },
            backend: {
              baseUrl: ISS,
              listen: { host: '127.0.0.1', port: 0 },
              database: { client: 'better-sqlite3', connection: ':memory:' },
            },
            appclaimPublisher: {
              enabled: true,
              journey: { enabled: true },
              mappingFile: mapping,
              backstageIssuer: ISS,
              ...overrides,
            },
            scaffolder: { workingDirectory: dir, concurrentTasksLimit: 0 },
            ...(native
              ? {
                  integrations: {
                    gitea: [
                      {
                        host: 'digiorg.local',
                        baseUrl: 'https://digiorg.local/gitea',
                        token: native.missingCredential
                          ? ''
                          : 'fixture-native-token',
                      },
                    ],
                  },
                }
              : {}),
          }),
      }),
    );
    backend.add(
      createServiceFactory({
        service: coreServices.auth,
        deps: {},
        factory: async () => auth,
      }),
    );
    backend.add(
      rootHttpRouterServiceFactory({
        configure(context) {
          registeredServer = context.server;
          context.applyDefaults();
        },
      }),
    );
    const { catalogServiceRef } = require('@backstage/plugin-catalog-node');
    backend.add(
      createServiceFactory({
        service: catalogServiceRef,
        deps: {},
        factory: async () => ({
          async getEntityByRef() {
            return template;
          },
        }),
      }),
    );
    const {
      scaffolderTaskBrokerExtensionPoint,
    } = require('@backstage/plugin-scaffolder-node/alpha');
    backend.add(
      createBackendModule({
        pluginId: 'scaffolder',
        moduleId: 'journey-test-queue',
        register(env) {
          env.registerInit({
            deps: { queue: scaffolderTaskBrokerExtensionPoint },
            async init({ queue }: any) {
              queue.setTaskBroker(broker);
            },
          });
        },
      }),
    );
    if (native) {
      backend.add(
        createServiceFactory({
          service: coreServices.database,
          deps: {},
          factory: async () => ({
            getClient: async () => {
              if (native.schemaFailure)
                throw new Error('test schema unavailable');
              return db;
            },
          }),
        }),
      );
      backend.add(
        createBackendModule({
          pluginId: 'scaffolder',
          moduleId: 's6-test-capability',
          register(env) {
            env.registerInit({
              deps: {
                capability: publisherCollisionReaderExtensionPoint,
                actions: scaffolderActionsExtensionPoint,
              },
              async init({ capability, actions }) {
                // Explicit trusted component fixture, never a shipping inventory.
                if (!native.missingReader)
                  capability.setReader({
                    current: (binding, scopes) =>
                      evidenceFixture(evidence(binding, scopes)),
                    async page(query) {
                      inventoryReads.push(query);
                      return pageFixture(query);
                    },
                  });
                const add = actions.addActions.bind(actions);
                actions.addActions = (...values) => {
                  native.capture(values);
                  add(...values);
                };
              },
            });
          },
        }),
      );
    }
    backend.add(require('@backstage/plugin-scaffolder-backend').default);
    backend.add(appclaimPublisherModule);
    await backend.start();
    return {
      backend,
      registeredBase: `http://127.0.0.1:${registeredServer.port()}/api/scaffolder`,
    };
  }
  it.each([
    'valid',
    'missing-reader',
    'missing-credential',
    'schema-failure',
    'incomplete-evidence',
  ])(
    'S6 native registered template/SQL task uses release adapters fail-closed: %s',
    async mode => {
      const target = fixtureChange();
      target.target.branch = 'appclaim/create/fixture-app';
      target.target.path =
        'claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml';
      const fixture = await giteaFixture(target);
      const realFetch = global.fetch;
      const intercept = jest
        .spyOn(global, 'fetch')
        .mockImplementation((input, init) =>
          String(input).startsWith('https://digiorg.local/gitea/')
            ? fixture.transport(input, init)
            : realFetch(input, init),
        );
      const actions: any[] = [];
      const { backend, registeredBase } = await startJourneyBackend(
        {},
        {
          capture: values => actions.push(...values),
          missingReader: mode === 'missing-reader',
          missingCredential: mode === 'missing-credential',
          schemaFailure: mode === 'schema-failure',
        },
      );
      const previous = template;
      let task: any;
      try {
        const request = structuredClone(previous.spec.steps[0].input);
        const previewResponse = await fetch(
          `${registeredBase}/appclaim-journey/preview`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ request }),
          },
        );
        expect(previewResponse.status).toBe(200);
        const preview: any = await previewResponse.json();
        template = structuredClone(journeyTemplate);
        const response = await fetch(`${registeredBase}/v2/tasks`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            templateRef: 'template:default/appclaim-journey',
            values: {
              ...request,
              expectedPreviewDigest: preview.expectedPreviewDigest,
            },
            secrets: { publisherIdentityToken: token },
          }),
        });
        expect(response.status).toBe(201);
        const { id }: any = await response.json();
        const actionRegistry = new DefaultTemplateActionRegistry(
          {
            async list() {
              return { actions: [] };
            },
          },
          quiet,
        );
        expect(actions.filter(a => a.id === 'appclaim:publish')).toHaveLength(
          1,
        );
        actions.forEach(a => actionRegistry.register(a));
        const nativeRunner = new NunjucksWorkflowRunner({
          logger: quiet,
          workingDirectory: dir,
          config,
          integrations: { byUrl() {} },
          actionRegistry,
        });
        task = await broker.claim();
        expect(task.taskId).toBe(id);
        if (mode === 'incomplete-evidence')
          evidenceFixture = value => ({ ...value, visibility: [] });
        if (mode === 'valid') {
          const result = await nativeRunner.execute(task);
          await task.complete('completed');
          task = undefined;
          assert.equal(result.output.publisher.phase, 'pr-created');
          assert.equal(
            result.output.publisher.pullRequestUrl,
            'https://digiorg.local/gitea/DigiOrg/app-config/pulls/42',
          );
          assert.equal(parse(fixture.state.bytes).spec.appName, 'fixture-app');
          const row = await db('appclaim_publisher_ownership')
            .where({ key: target.target.path })
            .first();
          assert.equal(row.state, 'completed');
          assert.equal(JSON.parse(row.receipt).length, 3);
          assert.deepEqual(
            fixture.calls.filter(c => c.method === 'POST').map(c => c.path),
            [
              '/gitea/api/v1/repos/DigiOrg/app-config/branches',
              `/gitea/api/v1/repos/DigiOrg/app-config/contents/${target.target.path}`,
              '/gitea/api/v1/repos/DigiOrg/app-config/pulls',
            ],
          );
          assert.ok(inventoryReads.length > 0);
        } else {
          await assert.rejects(nativeRunner.execute(task));
          await task.complete('failed');
          task = undefined;
          assert.deepEqual(
            fixture.calls.filter(c => c.method === 'POST'),
            [],
          );
          if (mode !== 'incomplete-evidence')
            assert.deepEqual(fixture.calls, []);
        }
        expect(
          JSON.stringify(await db('task_events').where({ task_id: id })),
        ).not.toContain('fixture-native-token');
        expect(
          JSON.stringify(await db('task_events').where({ task_id: id })),
        ).not.toContain(token);
      } finally {
        if (task) await task.complete('failed');
        template = previous;
        intercept.mockRestore();
        await backend.stop();
        await fixture.close();
      }
    },
  );
  it('journey options returns the current mapped groups for a valid full proof', async () => {
    const initiator = await auth.authenticate(token, {
      allowLimitedAccess: false,
    });
    expect(new Date(initiator.expiresAt).getTime()).toBeGreaterThan(Date.now());
    await expect(
      authorizePublisher(auth, config, token, initiator, GROUP, true),
    ).resolves.toEqual({ owner: USER, group: GROUP, team: 'platform-team' });
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      const anonymous = await fetch(
        `${registeredBase}/appclaim-journey/options`,
      );
      expect(anonymous.status).toBe(401);
      const headers = { authorization: `Bearer ${token}` };
      const actionsResponse = await fetch(`${registeredBase}/v2/actions`, {
        headers,
      });
      expect(actionsResponse.status).toBe(200);
      expect(await actionsResponse.json()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'appclaim:publish' }),
        ]),
      );
      const response = await fetch(
        `${registeredBase}/appclaim-journey/options`,
        { headers },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        groups: [{ ref: GROUP, team: 'platform-team' }],
      });
      expect(ownershipMutations).toHaveLength(0);
      expect(phaseWrites).toHaveLength(0);
    } finally {
      await backend.stop();
    }
  });
  it('journey options rejects malformed unrelated operator team mapping', async () => {
    await replacePolicy({
      ...policy(),
      teams: { [GROUP]: 'platform-team', 'group:default/private': ['invalid'] },
    });
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      const response = await fetch(
        `${registeredBase}/appclaim-journey/options`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'NOT_AUTHORIZED' });
    } finally {
      await backend.stop();
    }
  });
  it('journey preview returns canonical server values without files or writes', async () => {
    const { backend, registeredBase } = await startJourneyBackend();
    const before = await fs.readdir(dir);
    try {
      const response = await fetch(
        `${registeredBase}/appclaim-journey/preview`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ request: template.spec.steps[0].input }),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const value: any = await response.json();
      expect(value.expectedPreviewDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(value.review).toMatchObject({
        version: 1,
        actor: USER,
        group: GROUP,
        team: 'platform-team',
        normalized: {
          services: [{ name: 'web', replicas: 1, replicaSource: 'size' }],
        },
        target: {
          branch: 'appclaim/create/fixture-app',
          repository: 'app-config',
        },
      });
      expect(await fs.readdir(dir)).toEqual(before);
      expect(ownershipMutations).toHaveLength(0);
      expect(inventoryReads).toHaveLength(0);
      expect(phaseWrites).toHaveLength(0);
    } finally {
      await backend.stop();
    }
  });
  it('journey preview preserves explicit provenance when replicas equal the size default', async () => {
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      const before = await fs.readdir(dir);
      const request = {
        ...template.spec.steps[0].input,
        size: 'S',
        services: [
          { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
          {
            name: 'worker',
            port: 8081,
            replicas: 1,
            build: { enabled: true, context: 'worker' },
          },
        ],
      };
      const response = await fetch(
        `${registeredBase}/appclaim-journey/preview`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ request }),
        },
      );
      expect(response.status).toBe(200);
      const value: any = await response.json();
      expect(value.expectedPreviewDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(value.review.request.services[0]).not.toHaveProperty('replicas');
      expect(value.review.request.services[1].replicas).toBe(1);
      expect(value.review.normalized.services[0]).toMatchObject({
        name: 'web',
        replicas: 1,
        replicaSource: 'size',
      });
      expect(value.review.normalized.services[1].replicas).toBe(1);
      expect(value.review.normalized.services[1].replicaSource).toBe(
        'explicit',
      );
      expect(await fs.readdir(dir)).toEqual(before);
      expect(ownershipMutations).toHaveLength(0);
      expect(inventoryReads).toHaveLength(0);
      expect(phaseWrites).toHaveLength(0);
    } finally {
      await backend.stop();
    }
  });
  it('journey preview bounds and redacts malformed HTTP bodies', async () => {
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      for (const body of [
        '{',
        JSON.stringify({
          request: template.spec.steps[0].input,
          extra: 'private-marker',
        }),
        JSON.stringify({}),
        '"private-marker"',
        JSON.stringify({
          request: { ...template.spec.steps[0].input, extra: true },
        }),
        JSON.stringify({
          request: { ...template.spec.steps[0].input, size: 'XL' },
        }),
        ' '.repeat(66000),
      ]) {
        const response = await fetch(
          `${registeredBase}/appclaim-journey/preview`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            body,
          },
        );
        expect(response.status).toBe(400);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({ error: 'INVALID_INPUT' });
      }
      expect(ownershipMutations).toHaveLength(0);
      expect(phaseWrites).toHaveLength(0);
    } finally {
      await backend.stop();
    }
  });
  it('journey HTTP denies non-full and invalid-origin proofs without leaking private policy', async () => {
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      const proofs = [
        await signed({ [CLAIM]: undefined }),
        await signed({ [CLAIM]: { ...original[CLAIM], subject: 'other' } }),
        await signed({
          [CLAIM]: {
            ...original[CLAIM],
            expiresAt: Math.floor(Date.now() / 1000) - 1,
          },
        }),
        await signed({ sub: 'user:default/bob' }),
        await signed({ iss: 'https://other.invalid' }),
        await signed({ aud: 'other' }),
        await signed({ exp: Math.floor(Date.now() / 1000) - 1 }),
        (await auth.getLimitedUserToken(await auth.authenticate(token))).token,
      ];
      for (const proof of proofs) {
        for (const endpoint of ['options', 'preview']) {
          const response = await fetch(
            `${registeredBase}/appclaim-journey/${endpoint}`,
            {
              method: endpoint === 'preview' ? 'POST' : 'GET',
              headers: {
                authorization: `Bearer ${proof}`,
                'content-type': 'application/json',
              },
              ...(endpoint === 'preview'
                ? {
                    body: JSON.stringify({
                      request: template.spec.steps[0].input,
                    }),
                  }
                : {}),
            },
          );
          expect([401, 403]).toContain(response.status);
          const body = await response.text();
          expect(body).not.toContain(proof);
          expect(body).not.toContain(mapping);
          expect(body).not.toContain('subject-1');
        }
      }
      expect(phaseWrites).toHaveLength(0);
      expect(ownershipMutations).toHaveLength(0);
    } finally {
      await backend.stop();
    }
  });
  it.each([
    { journey: {} },
    { journey: { enabled: false } },
    { enabled: false },
  ])('journey HTTP stays unavailable with flags %j', async flags => {
    const { backend, registeredBase } = await startJourneyBackend(flags);
    try {
      for (const endpoint of ['options', 'preview']) {
        const response = await fetch(
          `${registeredBase}/appclaim-journey/${endpoint}`,
          {
            method: endpoint === 'preview' ? 'POST' : 'GET',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
            },
            ...(endpoint === 'preview'
              ? {
                  body: JSON.stringify({
                    request: template.spec.steps[0].input,
                  }),
                }
              : {}),
          },
        );
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'UNAVAILABLE' });
      }
    } finally {
      await backend.stop();
    }
  });
  it('journey options lists only the authenticated subject, never another valid binding', async () => {
    const p: any = policy();
    p.teams['group:default/private'] = 'private-team';
    p.bindings.push({
      issuer: ORIGIN,
      subject: 'private-subject',
      userRef: 'user:default/bob',
      groups: ['group:default/private'],
    });
    await replacePolicy(p);
    const { backend, registeredBase } = await startJourneyBackend();
    try {
      const response = await fetch(
        `${registeredBase}/appclaim-journey/options`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(await response.json()).toEqual({
        groups: [{ ref: GROUP, team: 'platform-team' }],
      });
    } finally {
      await backend.stop();
    }
  });
  it('journey HTTP rejects origin expiry during the awaited policy read', async () => {
    const { backend, registeredBase } = await startJourneyBackend();
    const read = fs.readFile;
    let clock: jest.SpyInstance | undefined;
    const spy = jest.spyOn(fs, 'readFile').mockImplementation((async (
      ...args: any[]
    ) => {
      const value = await (read as any)(...args);
      if (args[0] === mapping)
        clock ??= jest
          .spyOn(Date, 'now')
          .mockReturnValue(original[CLAIM].expiresAt * 1000);
      return value;
    }) as any);
    try {
      const response = await fetch(
        `${registeredBase}/appclaim-journey/options`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'NOT_AUTHORIZED' });
    } finally {
      spy.mockRestore();
      clock?.mockRestore();
      await backend.stop();
    }
  });
  it('journey task denies missing preview consistency before ownership or files', async () => {
    preservePreviewDigest = true;
    template.spec.steps[0].input.expectedPreviewDigest = undefined;
    const before = await fs.readdir(dir);
    const id = await post('/v2/tasks', token);
    const error = await execute(id, false);
    expect(String(error)).toContain('PREVIEW_STALE');
    expect(ownershipSelections).toHaveLength(0);
    expect(
      (await fs.readdir(dir)).filter(name => name.startsWith('appclaim-')),
    ).toEqual(before.filter(name => name.startsWith('appclaim-')));
  });
  it.each(['bad-digest', null, 1, {}, 'sha256:ABC'])(
    'journey denies malformed preview consistency %j before preparation',
    async digest => {
      preservePreviewDigest = true;
      template.spec.steps[0].input.expectedPreviewDigest = digest;
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('PREVIEW_STALE');
      expect(ownershipSelections).toHaveLength(0);
    },
  );
  it.each([
    [
      'name',
      (r: any) => {
        r.appName = 'changed-app';
      },
    ],
    [
      'size',
      (r: any) => {
        r.size = 'L';
      },
    ],
    [
      'service name',
      (r: any) => {
        r.services[0].name = 'changed';
      },
    ],
    [
      'port',
      (r: any) => {
        r.services[0].port = 9090;
      },
    ],
    [
      'context',
      (r: any) => {
        r.services[0].build.context = 'web';
      },
    ],
    [
      'replica presence',
      (r: any) => {
        r.services[0].replicas = 1;
      },
    ],
    [
      'image',
      (r: any) => {
        r.services[0].image = 'registry.invalid/app:other';
      },
    ],
    [
      'build flag',
      (r: any) => {
        r.services[0].build.enabled = false;
      },
    ],
    [
      'database',
      (r: any) => {
        r.database.enabled = false;
      },
    ],
    [
      'messaging',
      (r: any) => {
        r.messaging.enabled = false;
      },
    ],
    [
      'subjects',
      (r: any) => {
        r.messaging.subjects = ['events.changed'];
      },
    ],
    [
      'service order',
      (r: any) => {
        r.services.reverse();
      },
    ],
  ])(
    'journey denies stale %s before preparation and ownership',
    async (_label, edit) => {
      const request = template.spec.steps[0].input;
      request.services[0].image = 'registry.invalid/app:v1';
      request.services.push({
        name: 'worker',
        port: 8081,
        build: { enabled: true, context: 'worker' },
      });
      request.database = { enabled: true, engine: 'postgresql' };
      request.messaging = { enabled: true, subjects: ['events.created'] };
      const digest = previewDigest(
        normalizeClaim(request, {
          owner: USER,
          group: GROUP,
          team: 'platform-team',
        }),
      );
      edit(request);
      request.expectedPreviewDigest = digest;
      preservePreviewDigest = true;
      const spy = jest.spyOn(generator, 'createCrossplaneClaimAction');
      try {
        const error = await execute(await post('/v2/tasks', token), false);
        expect(String(error)).toContain('PREVIEW_STALE');
        expect(spy).not.toHaveBeenCalled();
        expect(ownershipSelections).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it.each(['actor', 'group', 'team'])(
    'journey denies stale %s with otherwise valid new authority',
    async field => {
      const request = template.spec.steps[0].input;
      request.expectedPreviewDigest = previewDigest(
        normalizeClaim(request, {
          owner: USER,
          group: GROUP,
          team: 'platform-team',
        }),
      );
      preservePreviewDigest = true;
      const p: any = policy();
      let proof = token;
      if (field === 'team') p.teams[GROUP] = 'changed-team';
      if (field === 'group') {
        request.group = 'group:default/other';
        p.bindings[0].groups.push(request.group);
        p.teams[request.group] = 'other-team';
      }
      if (field === 'actor') {
        p.bindings[0].userRef = 'user:default/bob';
        proof = await signed({ sub: 'user:default/bob' });
        requestToken = proof;
      }
      await replacePolicy(p);
      const initiator = await auth.authenticate(proof, {
        allowLimitedAccess: false,
      });
      await expect(
        authorizePublisher(auth, config, proof, initiator, request.group, true),
      ).resolves.toMatchObject({ group: request.group });
      const error = await execute(await post('/v2/tasks', proof), false);
      expect(String(error)).toContain('PREVIEW_STALE');
      expect(ownershipSelections).toHaveLength(0);
    },
  );
  it('journey task exposes only validated phase receipts and the fixed PR URL', async () => {
    template.spec.output = { publisher: '${{ steps.publish.output.result }}' };
    await post('/v2/tasks', token);
    const task = await broker.claim();
    try {
      const result = await runner.execute(task);
      await task.complete('completed');
      expect(result.output.publisher).toEqual({
        phase: 'pr-created',
        receipts: publishedReceipts,
        pullRequestUrl:
          'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
        deployment: 'unknown',
      });
    } finally {
      delete template.spec.output;
    }
  });
  it('journey native template carries typed parameters and secret proof through the real task runner', async () => {
    const request = structuredClone(template.spec.steps[0].input);
    request.size = 'M';
    request.services.push({
      name: 'worker',
      port: 8081,
      replicas: 1,
      build: { enabled: true, context: 'worker' },
    });
    const { backend, registeredBase } = await startJourneyBackend();
    const previous = template;
    try {
      const previewResponse = await fetch(
        `${registeredBase}/appclaim-journey/preview`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ request }),
        },
      );
      expect(previewResponse.status).toBe(200);
      const preview: any = await previewResponse.json();
      template = structuredClone(journeyTemplate);
      const response = await fetch(`${base}/v2/tasks`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          templateRef: 'template:default/appclaim-journey',
          values: {
            ...request,
            expectedPreviewDigest: preview.expectedPreviewDigest,
          },
          secrets: { publisherIdentityToken: token },
        }),
      });
      expect(response.status).toBe(201);
      const task = await broker.claim();
      const result = await runner.execute(task);
      await task.complete('completed');
      expect(result.output.publisher.phase).toBe('pr-created');
      expect(result.output.links).toEqual([
        {
          title: 'Review AppClaim pull request',
          url: 'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
        },
      ]);
      const manifest = parse(writes[0].body.bytes);
      expect(manifest.spec.services.map((s: any) => s.replicas)).toEqual([
        2, 1,
      ]);
      expect(manifest.spec.services.map((s: any) => s.build.context)).toEqual([
        '.',
        'worker',
      ]);
      expect(JSON.stringify(result)).not.toContain(token);
    } finally {
      template = previous;
      await backend.stop();
    }
  });
  it('journey packaged template is discoverable through the real registered catalog backend', async () => {
    const backend = createBackend();
    let nativeServer: any;
    let catalogDb: any;
    let completed!: () => void;
    const processed = new Promise<void>(resolve => {
      completed = resolve;
    });
    backend.add(
      createServiceFactory({
        service: coreServices.rootConfig,
        deps: {},
        factory: async () =>
          new ConfigReader({
            app: { baseUrl: ISS },
            backend: {
              baseUrl: ISS,
              listen: { host: '127.0.0.1', port: 0 },
              database: { client: 'better-sqlite3', connection: ':memory:' },
            },
            appclaimPublisher: { enabled: true, journey: { enabled: true } },
            catalog: { rules: [{ allow: ['Template'] }] },
          }),
      }),
    );
    backend.add(
      createServiceFactory({
        service: coreServices.auth,
        deps: {},
        factory: async () => auth,
      }),
    );
    backend.add(
      rootHttpRouterServiceFactory({
        configure(context) {
          nativeServer = context.server;
          context.applyDefaults();
        },
      }),
    );
    backend.add(
      createBackendModule({
        pluginId: 'catalog',
        moduleId: 'journey-sql-observer',
        register(env) {
          env.registerInit({
            deps: { database: coreServices.database },
            async init({ database }) {
              catalogDb = await database.getClient();
              let changed = false;
              catalogDb.on('query-response', (_result: unknown, query: any) => {
                if (
                  /update .*final_entities/i.test(query.sql) &&
                  /\bfinal_entity\b/.test(query.sql)
                )
                  changed = true;
                if (changed && /^COMMIT/i.test(query.sql)) completed();
              });
              catalogDb.on('query', (query: any) => {
                if (changed && /^COMMIT/i.test(query.sql))
                  void catalogDb.raw('select 1').then(completed);
              });
            },
          });
        },
      }),
    );
    const processingErrors: unknown[] = [];
    const { eventsServiceRef } = require('@backstage/plugin-events-node');
    backend.add(
      createServiceFactory({
        service: eventsServiceRef,
        deps: {},
        factory: async () => ({
          async publish(event: any) {
            if (event.topic === 'catalog.errors') {
              processingErrors.push(event.eventPayload);
              completed();
            }
          },
          async subscribe() {},
        }),
      }),
    );
    backend.add(require('@backstage/plugin-catalog-backend').default);
    backend.add(
      require('@backstage/plugin-catalog-backend-module-scaffolder-entity-model')
        .default,
    );
    backend.add(journeyTemplateModule);
    try {
      await backend.start();
      await processed;
      expect(processingErrors).toEqual([]);
      const response = await fetch(
        `http://127.0.0.1:${nativeServer.port()}/api/catalog/entities/by-name/template/default/appclaim-journey`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      const rows = await catalogDb('refresh_state').select('errors');
      expect(rows).toEqual(
        expect.arrayContaining([expect.objectContaining({ errors: '[]' })]),
      );
      expect(response.status).toBe(200);
      const entity: any = await response.json();
      expect(entity.metadata.name).toBe('appclaim-journey');
      expect(entity.spec.steps[0].input.services).toBe(
        '${{ parameters.services }}',
      );
      expect(entity.spec.steps[0].action).toBe('appclaim:publish');
    } finally {
      await backend.stop();
    }
  }, 20000);
  it('S4 two independent SQL clients cannot dispatch the same intent twice', async () => {
    const secondDb = knex({
      client: 'better-sqlite3',
      connection: { filename: path.join(dir, 'queue.sqlite') },
      useNullAsDefault: true,
      pool: { min: 1, max: 1 },
    });
    secondDbForConcurrency = secondDb;
    const secondStore = await DatabaseTaskStore.create({ database: secondDb });
    const secondBroker = new StorageTaskBroker(
      secondStore,
      quiet,
      new ConfigReader({}),
      auth,
    );
    let arrivals = 0;
    let release!: () => void;
    const bothPrepared = new Promise<void>(resolve => {
      release = resolve;
    });
    beforeDispatch = async () => {
      arrivals += 1;
      if (arrivals === 2) release();
      await bothPrepared;
    };
    try {
      await post('/v2/tasks', token);
      await post('/v2/tasks', token);
      const first = await broker.claim();
      const second = await secondBroker.claim();
      const outcomes: any[] = [];
      const run = async (task: any) => {
        let error: any;
        try {
          await runner.execute(task);
        } catch (e) {
          error = e;
        }
        outcomes.push(error);
        await task.complete(error ? 'failed' : 'completed');
      };
      await Promise.all([run(first), run(second)]);
      expect(arrivals).toBe(2);
      expect(ownershipSelections).toEqual([0, 1]);
      expect(
        await ownershipDbs[0]('appclaim_publisher_ownership'),
      ).toHaveLength(1);
      expect(writes).toHaveLength(1);
      expect(phaseWrites).toHaveLength(3);
      expect(outcomes.filter(error => !error)).toHaveLength(1);
      expect(String(outcomes.find(error => error))).toContain(
        'ownership pending',
      );
    } finally {
      // The suite closes both pools only after the broker polling drains.
    }
  });
  async function runQueued(): Promise<any> {
    const task = await broker.claim();
    taskUnderTest = task;
    let error: any;
    try {
      await runner.execute(task);
    } catch (e) {
      error = e;
    }
    await task.complete(error ? 'failed' : 'completed');
    expect(
      JSON.stringify(await db('task_events').where({ task_id: task.taskId })),
    ).not.toContain(token);
    return error;
  }
  it.each(
    (['lookup', 'reserve', 'barrier'] as const).flatMap(stage =>
      ['grant', 'group', 'team', 'actor', 'expired', 'source', 'exclusion'].map(
        mode => ({ stage, mode }),
      ),
    ),
  )(
    'S4 rechecks authority and evidence after real SQL $stage/$mode I/O',
    async ({ stage, mode }) => {
      let clock: jest.SpyInstance | undefined;
      const invalidate = async () => {
        if (mode === 'grant')
          await replacePolicy({ ...policy(), bindings: [] });
        if (mode === 'group')
          await replacePolicy({
            ...policy(),
            bindings: [{ ...policy().bindings[0], groups: [] }],
          });
        if (mode === 'team')
          await replacePolicy({
            ...policy(),
            teams: { [GROUP]: 'changed-team' },
          });
        if (mode === 'actor') taskUnderTest.spec.user.ref = 'user:default/bob';
        if (mode === 'expired')
          clock = jest.spyOn(Date, 'now').mockReturnValue(original.exp * 1000);
        if (mode === 'source') revision = 'changed-after-sql';
        if (mode === 'exclusion') exclusionRevision = 'changed-after-sql';
      };
      const client = ownershipClients[0];
      const method = stage === 'barrier' ? 'transition' : stage;
      const originalMethod: any = client[method].bind(client);
      const hook = jest
        .spyOn(client, method)
        .mockImplementationOnce(async (...args: any[]) => {
          const value = await originalMethod(...args);
          await invalidate();
          return value;
        });
      // Lookup precedes collision preflight: source changes here are a fresh
      // authoritative snapshot, not an invalidated captured snapshot.
      try {
        await post('/v2/tasks', token);
        const error = await runQueued();
        const freshEvidence =
          stage === 'lookup' && ['source', 'exclusion'].includes(mode);
        expect(Boolean(error)).toBe(!freshEvidence);
        expect(phaseWrites).toHaveLength(freshEvidence ? 3 : 0);
        const rows = await ownershipDbs[0]('appclaim_publisher_ownership');
        expect(rows).toHaveLength(stage === 'lookup' && !freshEvidence ? 0 : 1);
        const expectedState = {
          lookup: freshEvidence ? 'completed' : undefined,
          reserve: 'aborted-no-external-write',
          barrier: 'uncertain:branch-created',
        }[stage];
        expect(rows[0]?.state).toBe(expectedState);
        expect(
          stage === 'lookup' && !freshEvidence ? ownershipMutations : [],
        ).toHaveLength(0);
      } finally {
        hook.mockRestore();
        clock?.mockRestore();
      }
    },
  );
  it.each(['branch-created', 'content-written'] as const)(
    'S4 revocation after %s stops all subsequent phases',
    async phase => {
      afterPhase = async current => {
        if (current === phase)
          await replacePolicy({ ...policy(), bindings: [] });
      };
      await post('/v2/tasks', token);
      expect(String(await runQueued())).toContain('authorization denied');
      expect(phaseWrites).toHaveLength(phase === 'branch-created' ? 1 : 2);
      expect(writes).toHaveLength(0);
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
      ).toBe(`uncertain:${phase}`);
    },
  );
  it.each(['branch-created', 'content-written', 'pr-created'] as const)(
    'S4 lost %s response remains uncertain and retry emits no further writes',
    async phase => {
      lostPhase = phase;
      await post('/v2/tasks', token);
      expect(await runQueued()).toBeDefined();
      const count =
        ['branch-created', 'content-written', 'pr-created'].indexOf(phase) + 1;
      expect(phaseWrites).toHaveLength(count);
      const [row] = await ownershipDbs[0]('appclaim_publisher_ownership');
      expect(row.state).toBe(`uncertain:${phase}`);
      const mutations = ownershipMutations.length;
      lostPhase = undefined;
      await post('/v2/tasks', token);
      const retryError = await runQueued();
      expect(phaseWrites).toHaveLength(count);
      expect(ownershipMutations).toHaveLength(mutations);
      expect(String(retryError)).toContain('pending or uncertain');
      expect((await ownershipClients[1].lookup(row.key))?.generation).toBe(1);
    },
  );
  it('S4 revocation after pr-created denies completion without claiming rollback', async () => {
    afterPhase = async phase => {
      if (phase === 'pr-created')
        await replacePolicy({ ...policy(), bindings: [] });
    };
    await post('/v2/tasks', token);
    expect(String(await runQueued())).toContain('authorization denied');
    expect(phaseWrites).toHaveLength(3);
    expect(writes).toHaveLength(1);
    expect(
      (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
    ).toBe('uncertain:pr-created');
  });
  it.each(['content-written', 'pr-created'] as const)(
    'S4 wrong %s result identity cannot complete',
    async phase => {
      receiptFixture = r => (r.phase === phase ? { ...r, id: '0' } : r);
      await post('/v2/tasks', token);
      expect(String(await runQueued())).toContain('receipt denied');
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
      ).toBe(`uncertain:${phase}`);
    },
  );
  it.each(['missing', 'foreign', 'wrong-phase', 'wrong-result', 'extra'])(
    'S4 malformed %s receipt cannot complete or continue',
    async mode => {
      receiptFixture = r => {
        if (mode === 'missing') return null;
        if (mode === 'foreign') return { ...r, binding: 'foreign' };
        if (mode === 'wrong-phase') return { ...r, phase: 'pr-created' };
        if (mode === 'wrong-result') return { ...r, id: 'foreign-branch' };
        return { ...r, untrusted: true };
      };
      await post('/v2/tasks', token);
      const error = await runQueued();
      expect(phaseWrites).toHaveLength(1);
      expect(String(error)).toContain('receipt denied');
      expect(writes).toHaveLength(0);
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
      ).toBe('uncertain:branch-created');
    },
  );
  it.each([
    'hidden404',
    'missing',
    'changed-id',
    'changed-bytes',
    'extra',
    'revoked',
    'expired',
  ])(
    'S4 completed retry denies %s without SQL or external writes',
    async mode => {
      await execute(await post('/v2/tasks', token), true);
      const mutations = ownershipMutations.length;
      const before = JSON.stringify(
        await ownershipDbs[0]('appclaim_publisher_ownership'),
      );
      if (mode === 'hidden404') verificationStatus = 404;
      if (mode === 'missing')
        verificationFixture = () => ({ outcome: 'missing', receipts: [] });
      if (mode === 'changed-id')
        verificationFixture = value => ({
          ...value,
          receipts: value.receipts.map((r: any) =>
            r.phase === 'pr-created' ? { ...r, id: '2' } : r,
          ),
        });
      if (mode === 'changed-bytes')
        verificationFixture = value => ({
          ...value,
          receipts: value.receipts.map((r: any) => ({
            ...r,
            binding: 'changed',
          })),
        });
      if (mode === 'extra')
        verificationFixture = value => ({ ...value, fallback: true });
      let clock: jest.SpyInstance | undefined;
      if (mode === 'revoked')
        duringVerification = async () => {
          await replacePolicy({ ...policy(), bindings: [] });
        };
      if (mode === 'expired')
        duringVerification = async () => {
          clock = jest.spyOn(Date, 'now').mockReturnValue(original.exp * 1000);
        };
      try {
        await post('/v2/tasks', token);
        expect(await runQueued()).toBeDefined();
        expect(verificationReads).toBe(1);
        expect(phaseWrites).toHaveLength(3);
        expect(ownershipMutations).toHaveLength(mutations);
        expect(
          JSON.stringify(await ownershipDbs[0]('appclaim_publisher_ownership')),
        ).toBe(before);
      } finally {
        clock?.mockRestore();
      }
    },
  );
  it('S4 different intent conflicts without overwriting the first owner', async () => {
    await execute(await post('/v2/tasks', token), true);
    const before = JSON.stringify(
      await ownershipDbs[0]('appclaim_publisher_ownership'),
    );
    const mutations = ownershipMutations.length;
    template.spec.steps[0].input.size = 'M';
    await post('/v2/tasks', token);
    expect(String(await runQueued())).toContain('ownership conflict');
    expect(phaseWrites).toHaveLength(3);
    expect(ownershipMutations).toHaveLength(mutations);
    expect(
      JSON.stringify(await ownershipDbs[0]('appclaim_publisher_ownership')),
    ).toBe(before);
  });
  it.each(['same', 'different'])(
    'S4 live in-flight %s intent cannot replace a reserved owner',
    async intent => {
      let paused!: () => void;
      let resume!: () => void;
      const reached = new Promise<void>(r => {
        paused = r;
      });
      const gate = new Promise<void>(r => {
        resume = r;
      });
      const reserve = ownershipClients[0].reserve.bind(ownershipClients[0]);
      const hook = jest
        .spyOn(ownershipClients[0], 'reserve')
        .mockImplementationOnce(async (...args) => {
          const row = await reserve(...args);
          paused();
          await gate;
          return row;
        });
      await post('/v2/tasks', token);
      const first = runQueued();
      await reached;
      const mutations = ownershipMutations.length;
      if (intent === 'different') template.spec.steps[0].input.size = 'M';
      await post('/v2/tasks', token);
      const error = await runQueued();
      const mutationsBeforeResume = ownershipMutations.length;
      const writesBeforeResume = phaseWrites.length;
      resume();
      const firstError = await first;
      hook.mockRestore();
      expect(writesBeforeResume).toBe(0);
      expect(mutationsBeforeResume).toBe(mutations);
      expect(String(error)).toContain(
        intent === 'same' ? 'pending or uncertain' : 'ownership conflict',
      );
      expect(firstError).toBeUndefined();
      expect(phaseWrites).toHaveLength(3);
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first())
          .generation,
      ).toBe(1);
    },
  );
  it.each(['insert', 'update'])(
    'S4 actual SQLite rejected %s denies dispatch',
    async operation => {
      await ownershipDbs[0].raw(
        `CREATE TRIGGER deny_fixture BEFORE ${operation.toUpperCase()} ON appclaim_publisher_ownership BEGIN SELECT RAISE(ABORT, 'fixture SQL denied'); END`,
      );
      try {
        await post('/v2/tasks', token);
        expect(String(await runQueued())).toContain('fixture SQL denied');
        expect(phaseWrites).toHaveLength(0);
        const rows = await ownershipDbs[0]('appclaim_publisher_ownership');
        expect(rows).toHaveLength(operation === 'insert' ? 0 : 1);
        expect(rows[0]?.state).toBe(
          operation === 'update' ? 'reserved' : undefined,
        );
      } finally {
        await ownershipDbs[0].raw('DROP TRIGGER deny_fixture');
      }
    },
  );
  it('S4 ownership state survives closing and reopening independent clients', async () => {
    await execute(await post('/v2/tasks', token), true);
    const before = JSON.stringify(
      await ownershipDbs[0]('appclaim_publisher_ownership'),
    );
    for (const client of ownershipDbs) await client.destroy();
    ownershipDbs = [0, 1].map(() =>
      knex({
        client: 'better-sqlite3',
        connection: { filename: path.join(dir, 'ownership.sqlite') },
        useNullAsDefault: true,
        pool: { min: 1, max: 1 },
      }),
    );
    ownershipDbs.forEach(client =>
      client.on('query', (q: any) => {
        if (/^(insert|update|delete)/i.test(q.sql))
          ownershipMutations.push(q.sql);
      }),
    );
    ownershipClients = ownershipDbs.map(
      client => new SqlOwnershipStore(client),
    );
    const mutations = ownershipMutations.length;
    await execute(await post('/v2/tasks', token), true);
    expect(phaseWrites).toHaveLength(3);
    expect(verificationReads).toBe(1);
    expect(ownershipMutations).toHaveLength(mutations);
    expect(
      JSON.stringify(await ownershipDbs[1]('appclaim_publisher_ownership')),
    ).toBe(before);
  });
  it('S4 automatic safe abort permits only a new fenced generation', async () => {
    const reserve = ownershipClients[0].reserve.bind(ownershipClients[0]);
    const hook = jest
      .spyOn(ownershipClients[0], 'reserve')
      .mockImplementationOnce(async (...args) => {
        const row = await reserve(...args);
        await replacePolicy({ ...policy(), bindings: [] });
        return row;
      });
    try {
      await post('/v2/tasks', token);
      expect(String(await runQueued())).toContain('authorization denied');
      expect(phaseWrites).toHaveLength(0);
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
      ).toBe('aborted-no-external-write');
    } finally {
      hook.mockRestore();
    }
    await replacePolicy(policy());
    await execute(await post('/v2/tasks', token), true);
    expect(
      (await ownershipDbs[0]('appclaim_publisher_ownership').first())
        .generation,
    ).toBe(2);
    expect(phaseWrites).toHaveLength(3);
  });
  it('S4 actual zero-row SQL CAS denies any external dispatch', async () => {
    await ownershipDbs[0].raw(
      'CREATE TRIGGER ignore_fixture BEFORE UPDATE ON appclaim_publisher_ownership BEGIN SELECT RAISE(IGNORE); END',
    );
    try {
      await post('/v2/tasks', token);
      const error = await runQueued();
      expect(phaseWrites).toHaveLength(0);
      expect(String(error)).toContain('CAS denied');
      expect(
        (await ownershipDbs[0]('appclaim_publisher_ownership').first()).state,
      ).toBe('reserved');
    } finally {
      await ownershipDbs[0].raw('DROP TRIGGER ignore_fixture');
    }
  });
  it.each(['content-written', 'pr-created'] as const)(
    'S4 foreign %s receipt preserves only prior confirmed stages',
    async phase => {
      receiptFixture = r =>
        r.phase === phase ? { ...r, binding: 'foreign' } : r;
      await post('/v2/tasks', token);
      expect(String(await runQueued())).toContain('receipt denied');
      const [row] = await ownershipDbs[0]('appclaim_publisher_ownership');
      expect(row.state).toBe(`uncertain:${phase}`);
      expect(JSON.parse(row.receipt).map((r: any) => r.phase)).toEqual(
        phase === 'content-written'
          ? ['branch-created']
          : ['branch-created', 'content-written'],
      );
      expect(phaseWrites).toHaveLength(phase === 'content-written' ? 2 : 3);
    },
  );
  it.each(['invalid-json', 'wrong-phase', 'foreign-binding'])(
    'S4 completed stored %s receipt is denied read-only',
    async mode => {
      await execute(await post('/v2/tasks', token), true);
      const [row] = await ownershipDbs[0]('appclaim_publisher_ownership');
      const receipts = JSON.parse(row.receipt);
      if (mode === 'wrong-phase') receipts[2].phase = 'branch-created';
      if (mode === 'foreign-binding') receipts[2].binding = 'foreign';
      await ownershipDbs[0]('appclaim_publisher_ownership')
        .where({ key: row.key })
        .update({
          receipt:
            mode === 'invalid-json' ? '{broken' : JSON.stringify(receipts),
        });
      const mutations = ownershipMutations.length;
      await post('/v2/tasks', token);
      expect(await runQueued()).toBeDefined();
      expect(verificationReads).toBe(0);
      expect(phaseWrites).toHaveLength(3);
      expect(ownershipMutations).toHaveLength(mutations);
    },
  );
  it('S4 SQL store refuses safe-abort once possible-dispatch is durable', async () => {
    const row = await ownershipClients[0].reserve(
      'local-state-probe',
      'intent',
    );
    const dispatched = await ownershipClients[0].transition(
      row,
      'uncertain:branch-created',
    );
    await expect(
      ownershipClients[1].transition(dispatched, 'aborted-no-external-write'),
    ).rejects.toThrow('transition denied');
    expect((await ownershipClients[0].lookup(row.key))?.state).toBe(
      'uncertain:branch-created',
    );
  });
  it('S4 proven-safe-abort advances generation and a paused old owner cannot dispatch', async () => {
    let paused!: () => void;
    let resume!: () => void;
    let newPaused!: () => void;
    let newResume!: () => void;
    const reached = new Promise<void>(r => {
      paused = r;
    });
    const gate = new Promise<void>(r => {
      resume = r;
    });
    const newReached = new Promise<void>(r => {
      newPaused = r;
    });
    const newGate = new Promise<void>(r => {
      newResume = r;
    });
    let old: any;
    const reserve = ownershipClients[0].reserve.bind(ownershipClients[0]);
    const hook = jest
      .spyOn(ownershipClients[0], 'reserve')
      .mockImplementationOnce(async (...args) => {
        old = await reserve(...args);
        paused();
        await gate;
        return old;
      });
    const runTask = async (task: any) => {
      let error: any;
      try {
        await runner.execute(task);
      } catch (e) {
        error = e;
      }
      await task.complete(error ? 'failed' : 'completed');
      return error;
    };
    await post('/v2/tasks', token);
    const first = runTask(await broker.claim());
    await reached;
    expect(phaseWrites).toHaveLength(0);
    // Test controller has proof: old invocation is paused BEFORE any barrier/send.
    await ownershipClients[1].transition(old, 'aborted-no-external-write');
    const newReserve = ownershipClients[1].reserve.bind(ownershipClients[1]);
    const newHook = jest
      .spyOn(ownershipClients[1], 'reserve')
      .mockImplementationOnce(async (...args) => {
        const value = await newReserve(...args);
        newPaused();
        await newGate;
        return value;
      });
    await post('/v2/tasks', token);
    const second = runTask(await broker.claim());
    await newReached;
    resume();
    const oldError = await first;
    const writesBeforeNewDispatch = phaseWrites.length;
    newResume();
    const secondError = await second;
    hook.mockRestore();
    newHook.mockRestore();
    expect(writesBeforeNewDispatch).toBe(0);
    expect(secondError).toBeUndefined();
    expect(String(oldError)).toContain('CAS denied');
    expect(phaseWrites).toHaveLength(3);
    expect(writes).toHaveLength(1);
    const [row] = await ownershipDbs[0]('appclaim_publisher_ownership');
    expect(row.generation).toBe(2);
    expect(row.owner).not.toBe(old.owner);
    expect(row.state).toBe('completed');
  });
  it('S4 completes three receipted phases and identical retry performs only result reads', async () => {
    await execute(await post('/v2/tasks', token), true);
    const [row] = await ownershipDbs[0]('appclaim_publisher_ownership');
    expect(row.state).toBe('completed');
    expect(phaseWrites).toHaveLength(3);
    expect(dispatchStates).toEqual([
      { phase: 'branch-created', state: 'uncertain:branch-created' },
      { phase: 'content-written', state: 'uncertain:content-written' },
      { phase: 'pr-created', state: 'uncertain:pr-created' },
    ]);
    expect(JSON.parse(row.receipt).map((r: any) => r.phase)).toEqual([
      'branch-created',
      'content-written',
      'pr-created',
    ]);
    const before = JSON.stringify(row);
    const mutations = ownershipMutations.length;
    const reads = inventoryReads.length;
    claimInventory = [{ name: 'fixture-app' }];
    await execute(await post('/v2/tasks', token), true);
    expect(writes).toHaveLength(1);
    expect(phaseWrites).toHaveLength(3);
    expect(verificationReads).toBe(1);
    expect(
      JSON.stringify(
        (await ownershipDbs[0]('appclaim_publisher_ownership'))[0],
      ),
    ).toBe(before);
    expect(ownershipMutations).toHaveLength(mutations);
    expect(inventoryReads).toHaveLength(reads);
  });
  it('S3 denies an existing AppClaim before transport', async () => {
    claimInventory = [{ name: 'fixture-app' }];
    const id = await post('/v2/tasks', token);
    await execute(id, false);
  });
  it.each([
    ['applications', 'claim:app-claims/fixture-app'],
    ['namespaces', 'name:fixture-app'],
    [
      'git-files',
      'path:claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
    ],
    ['git-branches', 'branch:appclaim/create/fixture-app'],
    ['git-prs', 'head:appclaim/create/fixture-app'],
    ['git-repositories', 'repository:DigiOrg/fixture-app'],
    ['harbor-projects', 'project:fixture-app'],
    ['producer-resources', 'name:fixture-app-gitea-repo'],
    ['routes', 'route:digiorg.local/apps/fixture-app/web'],
    ['registry', 'repository:fixture-app/web'],
    ['ci', 'repository:DigiOrg/fixture-app'],
    ['sonarqube', 'project:digiorg:gitea:DigiOrg:fixture-app'],
    ['dashboards', 'uid:app-dev-fixture-app'],
    ['messaging', 'stream:fixture-app-messaging-0'],
  ])(
    'S3 denies collision in %s even with owned metadata',
    async (scope, key) => {
      template.spec.steps[0].input.messaging = {
        enabled: true,
        subjects: ['fixture.events.>'],
      };
      pageFixture = query => ({
        ...defaultPage(query),
        ...(query.scope === scope
          ? {
              total: 1,
              items: [{ id: 'existing-owned', keys: [key], owner: USER }],
            }
          : {}),
      });
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
      expect(inventoryReads.some(q => q.scope === scope)).toBe(true);
    },
  );
  it.each([401, 403, 404, 429, 500, 503, 302])(
    'S3 denies HTTP inventory status %s without fallback absence',
    async status => {
      responseStatus = status;
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
      expect(inventoryReads).toHaveLength(1);
    },
  );
  it.each(['location', 'cursor'])(
    'S3 denies a page from the wrong %s',
    async field => {
      pageFixture = query => ({ ...defaultPage(query), [field]: 'wrong' });
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
    },
  );
  it.each(['fixture.events.created', 'fixture.>', 'fixture.*.created'])(
    'S3 denies overlapping NATS subject %s from another stream',
    async subject => {
      template.spec.steps[0].input.messaging = {
        enabled: true,
        subjects: ['fixture.events.>'],
      };
      pageFixture = query => ({
        ...defaultPage(query),
        ...(query.scope === 'messaging'
          ? {
              total: 1,
              items: [{ id: 'foreign-stream', keys: [`subject:${subject}`] }],
            }
          : {}),
      });
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
    },
  );
  it.each([
    'missing-next',
    'loop',
    'duplicate-id',
    'truncated',
    'total-mismatch',
    'changed-total',
    'missing-scope',
    'changed-revision',
    'wrong-binding',
    'empty-continuation',
    'complete-continuation',
    'missing-items',
    'invalid-total',
    'invalid-cursor',
    'malformed-item',
    'duplicate-key',
    'page-bound',
  ])('S3 denies incomplete inventory %s', async mode => {
    pageFixture = query => {
      const p: any = defaultPage(query);
      if (mode === 'missing-next') delete p.next;
      if (mode === 'truncated') p.complete = false;
      if (mode === 'total-mismatch') p.total = 1;
      if (mode === 'missing-scope') delete p.scope;
      if (mode === 'changed-revision') p.revision = 'different';
      if (mode === 'wrong-binding') p.binding = 'forged';
      if (mode === 'missing-items') delete p.items;
      if (mode === 'invalid-total') p.total = 0.5;
      if (mode === 'invalid-cursor') p.next = 42;
      if (mode === 'malformed-item') {
        p.total = 1;
        p.items = [{ id: 'x', keys: [] }];
      }
      if (mode === 'duplicate-key') {
        p.total = 1;
        p.items = [{ id: 'x', keys: ['appName:other', 'appName:other'] }];
      }
      if (
        [
          'loop',
          'duplicate-id',
          'changed-total',
          'empty-continuation',
          'complete-continuation',
          'page-bound',
        ].includes(mode)
      ) {
        p.total = mode === 'page-bound' ? 100 : 2;
        p.items = [
          { id: query.cursor ?? 'first', keys: ['appName:unrelated'] },
        ];
        p.next = query.cursor ? null : 'next';
        p.complete = query.cursor !== null;
        if (mode === 'loop') {
          p.next = 'next';
          p.complete = false;
        }
        if (mode === 'duplicate-id' && query.cursor) p.items[0].id = 'first';
        if (mode === 'changed-total' && query.cursor) p.total = 3;
        if (mode === 'empty-continuation') p.items = [];
        if (mode === 'complete-continuation') p.complete = true;
        if (mode === 'page-bound') {
          p.next = String(inventoryReads.length);
          p.complete = false;
        }
      }
      return p;
    };
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
    expect(inventoryReads.length).toBeGreaterThan(0);
  });
  it('S3 denies duplicate inventory IDs even when total equals unique IDs', async () => {
    pageFixture = query =>
      query.scope !== 'claims'
        ? defaultPage(query)
        : {
            ...defaultPage(query),
            total: 1,
            items: [{ id: 'same', keys: ['appName:unrelated'] }],
            next: query.cursor ? null : 'next',
            complete: query.cursor !== null,
          };
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
    expect(inventoryReads.map(q => q.cursor)).toEqual([null, 'next']);
  });
  it('S3 follows real HTTP continuation and catches a later-page unowned claim', async () => {
    pageFixture = query =>
      query.scope !== 'claims'
        ? defaultPage(query)
        : {
            ...defaultPage(query),
            total: 2,
            items: [
              {
                id: query.cursor ? 'conflict' : 'unrelated',
                keys: [query.cursor ? 'appName:fixture-app' : 'appName:other'],
              },
            ],
            next: query.cursor ? null : 'next',
            complete: query.cursor !== null,
          };
    await execute(await post('/v2/tasks', token), false);
    expect(inventoryReads.map(q => q.cursor)).toEqual([null, 'next']);
  });
  it('S3 allows unrelated valid pages and binds server-only fixed scopes to immutable bytes', async () => {
    pageFixture = query =>
      query.scope !== 'claims'
        ? defaultPage(query)
        : {
            ...defaultPage(query),
            total: 2,
            items: [
              { id: query.cursor ?? 'first', keys: ['appName:unrelated'] },
            ],
            next: query.cursor ? null : 'next',
            complete: query.cursor !== null,
          };
    await execute(await post('/v2/tasks', token), true);
    expect(
      inventoryReads.filter(q => q.scope === 'claims').map(q => q.cursor),
    ).toEqual([null, 'next']);
    const change = writes[0].body;
    const binding = createHash('sha256')
      .update(
        JSON.stringify({
          actor: change.actor,
          group: change.group,
          bytes: change.bytes,
          target: change.target,
        }),
      )
      .digest('hex');
    expect(new Set(inventoryReads.map(q => q.binding))).toEqual(
      new Set([binding]),
    );
    expect(inventoryReads.find(q => q.scope === 'git-files')).toMatchObject({
      location: 'https://digiorg.local/gitea/DigiOrg/app-config/tree/main',
      exact: [
        'path:claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
      ],
    });
  });
  it.each([
    'missing',
    'visibility',
    'currency',
    'exclusion',
    'uncontrolled',
    'exclusion-scope',
    'exclusion-binding',
    'revision',
    'binding',
  ])(
    'S3 denies insufficient %s evidence before privileged inventory',
    async mode => {
      evidenceFixture = value => {
        const e: any = structuredClone(value);
        if (mode === 'missing') return undefined;
        if (mode === 'visibility')
          e.visibility = e.visibility.filter((s: string) => s !== 'claims');
        if (mode === 'currency') e.currency = 'stale';
        if (mode === 'exclusion') delete e.exclusion;
        if (mode === 'uncontrolled') e.exclusion.controlled = false;
        if (mode === 'exclusion-scope') e.exclusion.scopes = [];
        if (mode === 'exclusion-binding') e.exclusion.binding = 'other';
        if (mode === 'revision') e.revision = '';
        if (mode === 'binding') e.binding = 'other';
        return e;
      };
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
      expect(inventoryReads).toHaveLength(0);
    },
  );
  it('S3 denies equal-length visibility with a wrong scope before transport', async () => {
    evidenceFixture = e => ({
      ...e,
      visibility: e.visibility.map(s => (s === 'claims' ? 'wrong-scope' : s)),
    });
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
    expect(inventoryReads).toHaveLength(0);
  });
  it.each(['source', 'exclusion', 'visibility', 'grant'])(
    'S3 denies %s changing during real reader I/O',
    async mode => {
      duringRead = async () => {
        if (mode === 'source') revision = 'fixture-2';
        if (mode === 'exclusion') exclusionRevision = 'fixture-exclusion-2';
        if (mode === 'visibility')
          evidenceFixture = e => ({ ...e, visibility: [] });
        if (mode === 'grant')
          await replacePolicy({ ...policy(), bindings: [] });
      };
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain(
        mode === 'grant' ? 'authorization denied' : 'collision evidence denied',
      );
      expect(inventoryReads.length).toBeGreaterThan(0);
    },
  );
  it.each(['source', 'exclusion'])(
    'S3 denies %s changing after preflight during writer preparation',
    async mode => {
      beforeDispatch = async () => {
        if (mode === 'source') revision = 'fixture-2';
        else exclusionRevision = 'fixture-exclusion-2';
      };
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('collision evidence denied');
      expect(inventoryReads.length).toBeGreaterThan(0);
    },
  );
  it('S3 authenticates before any privileged inventory read', async () => {
    await execute(await post('/v2/tasks'), false);
    expect(inventoryReads).toHaveLength(0);
  });
  it('S3 denies malformed HTTP inventory and redacts its raw private content', async () => {
    malformedResponse = true;
    const id = await post('/v2/tasks', token);
    const error = await execute(id, false);
    const events = JSON.stringify(
      await db('task_events').where({ task_id: id }),
    );
    expect(`${error} ${events}`).not.toContain('private-secret-not-json');
    expect(String(error)).toContain('collision evidence denied');
  });
  it('S3 bounds a stalled HTTP read without transport', async () => {
    stallResponse = true;
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
    expect(inventoryReads).toHaveLength(1);
  }, 20000);
  it.each([
    'unknown-kind',
    'empty-value',
    'bad-subject',
    'duplicate-visibility',
  ])('S3 denies malformed identifier evidence %s', async mode => {
    if (mode === 'duplicate-visibility')
      evidenceFixture = e => ({
        ...e,
        visibility: [...e.visibility, 'claims'],
      });
    else
      pageFixture = query => ({
        ...defaultPage(query),
        total: 1,
        items: [
          {
            id: 'existing',
            keys: [
              (
                {
                  'unknown-kind': 'unknown:value',
                  'empty-value': 'appName:',
                  'bad-subject': 'subject:bad.>.suffix',
                } as Record<string, string>
              )[mode],
            ],
          },
        ],
      });
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
  });
  it.each(['origin', 'initiator'])(
    'S3 denies %s expiring during inventory I/O',
    async which => {
      const shortExpiry = Math.floor(Date.now() / 1000) + 20;
      const proof =
        which === 'origin'
          ? await signed({
              [CLAIM]: { ...original[CLAIM], expiresAt: shortExpiry },
            })
          : token;
      const id = await post('/v2/tasks', proof);
      if (which === 'initiator') {
        const row = await db('tasks').where({ id }).first();
        const secrets = JSON.parse(row.secrets);
        const initiator = JSON.parse(secrets.__initiatorCredentials);
        initiator.expiresAt = new Date(shortExpiry * 1000).toISOString();
        secrets.__initiatorCredentials = JSON.stringify(initiator);
        await db('tasks')
          .where({ id })
          .update({ secrets: JSON.stringify(secrets) });
      }
      let clock: jest.SpyInstance | undefined;
      duringRead = async () => {
        clock ??= jest.spyOn(Date, 'now').mockReturnValue(shortExpiry * 1000);
      };
      try {
        const error = await execute(id, false);
        expect(String(error)).toContain('authorization denied');
        expect(inventoryReads.length).toBeGreaterThan(0);
      } finally {
        clock?.mockRestore();
      }
    },
  );
  it.each(['reader', 'writer', 'ownership'])(
    'S3 cannot activate with a missing server-only %s dependency',
    async missing => {
      const actions: any[] = [];
      registerPublisherActions(
        { addActions: (...a: any[]) => actions.push(...a) } as any,
        config,
        auth,
        missing === 'writer'
          ? undefined
          : {
              prepare: async () => ({
                send: async () => {
                  throw new Error('must not dispatch');
                },
              }),
              verify: async () => {
                throw new Error('must not verify');
              },
            },
        missing === 'reader'
          ? undefined
          : {
              current: evidence,
              page: async () => {
                throw new Error('must not read');
              },
            },
        missing === 'ownership' ? undefined : () => ownershipClients[0],
      );
      await expect(
        actions[0].handler({
          input: template.spec.steps[0].input,
          secrets: { publisherIdentityToken: token },
        }),
      ).rejects.toThrow('release dependencies');
      expect(writes).toHaveLength(0);
      expect(phaseWrites).toHaveLength(0);
      expect(inventoryReads).toHaveLength(0);
    },
  );
  it.each(['reader', 'evidence', 'exclusion', 'inventory', 'absent'])(
    'S3 denies forged task %s without inventory reads',
    async field => {
      template.spec.steps[0].input[field] = {
        absent: true,
        controlled: true,
        visibility: ['all'],
      };
      await execute(await post('/v2/tasks', token), false);
      expect(inventoryReads).toHaveLength(0);
    },
  );
  it.each([
    ['claims', 'claim:app-claims/fixture-app'],
    ['applications', 'appName:fixture-app'],
    ['applications', 'name:fixture-app'],
    ['namespace-resources', 'name:fixture-app-db'],
    ['namespace-resources', 'name:web-svc'],
    ['namespace-resources', 'name:fixture-app-messaging-0-consumer'],
    ['producer-resources', 'name:fixture-app-ss-j-an-unknown-hash'],
    ['producer-resources', 'name:fixture-app-service-web-deployment'],
    ['producer-resources', 'appName:fixture-app'],
    [
      'git-prs',
      'path:claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
    ],
    ['registry', 'robot:fixture-app/fixture-app-ci'],
    ['ci', 'identifier:DigiOrg/fixture-app/.gitea/workflows/ci.yaml'],
    ['sonarqube', 'job:fixture-app-sonarqube-v1'],
  ])('S3 denies derived alias in %s: %s', async (scope, key) => {
    template.spec.steps[0].input.database = {
      enabled: true,
      engine: 'postgresql',
    };
    template.spec.steps[0].input.messaging = {
      enabled: true,
      subjects: ['fixture.events.>'],
    };
    pageFixture = query => ({
      ...defaultPage(query),
      ...(query.scope === scope
        ? { total: 1, items: [{ id: 'foreign', keys: [key] }] }
        : {}),
    });
    const error = await execute(await post('/v2/tasks', token), false);
    expect(String(error)).toContain('collision evidence denied');
    expect(inventoryReads.some(q => q.scope === scope)).toBe(true);
  });
  it('S3 allows well-formed unrelated resources across global scopes', async () => {
    const unrelated: Record<string, string> = {
      claims: 'claim:other/other',
      applications: 'appName:other',
      namespaces: 'name:other',
      'git-files': 'path:claims/other.yaml',
      'git-branches': 'branch:appclaim/create/other',
      'git-prs': 'head:appclaim/create/other',
      'git-repositories': 'repository:DigiOrg/other',
      'harbor-projects': 'project:other',
      'producer-resources': 'name:other-gitea-repo',
      routes: 'route:digiorg.local/apps/other/web',
      registry: 'repository:other/web',
      ci: 'repository:DigiOrg/other',
      sonarqube: 'project:digiorg:gitea:DigiOrg:other',
      dashboards: 'uid:app-dev-other',
      messaging: 'subject:other.>',
    };
    template.spec.steps[0].input.messaging = {
      enabled: true,
      subjects: ['fixture.events.>'],
    };
    pageFixture = query => ({
      ...defaultPage(query),
      ...(unrelated[query.scope]
        ? {
            total: 1,
            items: [{ id: 'unrelated', keys: [unrelated[query.scope]] }],
          }
        : {}),
    });
    await execute(await post('/v2/tasks', token), true);
    expect(new Set(inventoryReads.map(q => q.scope))).toEqual(
      new Set([...Object.keys(unrelated), 'namespace-resources']),
    );
  });
  it('S3 keeps immutable validated bytes when the generated file changes after all reads', async () => {
    beforeDispatch = async change => {
      expect(Object.isFrozen(change)).toBe(true);
      expect(Object.isFrozen(change.target)).toBe(true);
      await fs.writeFile(change.filePath, 'attacker-changed-file');
      expect(() => {
        change.target.branch = 'attacker';
      }).toThrow();
      expect(() => {
        change.bytes = 'attacker';
      }).toThrow();
    };
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).spec.appName).toBe('fixture-app');
  });
  it.each([false, true])(
    'S3 maps pinned coverage for conditional capabilities enabled=%s with every service',
    async enabled => {
      template.spec.steps[0].input.database = { enabled, engine: 'postgresql' };
      template.spec.steps[0].input.messaging = {
        enabled,
        subjects: ['fixture.events.>', 'Second.events'],
      };
      template.spec.steps[0].input.services.push({
        name: 'api',
        port: 8081,
        image: 'external/image',
        build: { enabled: false },
      });
      await execute(await post('/v2/tasks', token), true);
      expect(inventoryReads.map(q => q.scope)).toEqual(
        coverage.scopeRows
          .filter(row => row.condition === 'always' || enabled)
          .map(row => row.scope),
      );
      expect(
        inventoryReads.find(q => q.scope === 'namespace-resources')?.location,
      ).toBe('digiorg-core-dev/namespaces/fixture-app/all-kinds');
      expect(inventoryReads.find(q => q.scope === 'messaging')?.exact).toEqual(
        enabled
          ? ['subject:fixture.events.>', 'subject:Second.events']
          : undefined,
      );
      expect(parse(writes[0].body.bytes).spec.services).toHaveLength(2);
      if (enabled && process.env.APPCLAIM_S3_RECEIPT)
        await fs.writeFile(
          process.env.APPCLAIM_S3_RECEIPT,
          JSON.stringify(
            {
              change: writes[0].body,
              queries: inventoryReads,
              fixtureEvidence: evidence(
                inventoryReads[0].binding,
                inventoryReads.map(q => q.scope),
              ),
              coverage,
            },
            null,
            2,
          ),
        );
    },
  );
  it('S2 prepares the real managed AppClaim bytes and fixed target through the registered HTTP SQL runner', async () => {
    await replacePolicy({ ...policy(), teams: { [GROUP]: 'platform-team' } });
    template.spec.steps[0].input = {
      appName: 'fixture-app',
      group: GROUP,
      size: 'S',
      services: [
        { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
      ],
    };
    const id = await post('/v2/tasks', token);
    await execute(id, true);
    expect(writes[0].body).toMatchObject({
      target: {
        server: 'https://digiorg.local/gitea',
        owner: 'DigiOrg',
        repository: 'app-config',
        base: 'main',
        branch: 'appclaim/create/fixture-app',
        path: 'claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
      },
    });
    expect(typeof writes[0].body.bytes).toBe('string');
    expect(writes[0].body.bytes).toContain('kind: AppClaim');
    expect(writes[0].body.bytes).toContain('team: platform-team');
    if (process.env.APPCLAIM_S2_RECEIPT)
      await fs.writeFile(
        process.env.APPCLAIM_S2_RECEIPT,
        JSON.stringify(writes[0].body, null, 2),
      );
  });
  it('S2-r2 preserves uppercase registry image through the registered real generator', async () => {
    const image = 'Registry.Example.com/x';
    template.spec.steps[0].input.services = [
      { name: 'web', port: 8080, image, build: { enabled: false } },
    ];
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).spec.services[0].image).toBe(image);
  });
  it('S5a serializes two replicas for omitted M through the registered publisher', async () => {
    template.spec.steps[0].input.size = 'M';
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).spec.services[0].replicas).toBe(2);
  });
  it.each([
    ['S', 1],
    ['M', 2],
    ['L', 3],
  ])(
    'S5a size %s materializes omitted and preserves mixed explicit values',
    async (size, expected) => {
      template.spec.steps[0].input.size = size;
      template.spec.steps[0].input.services = [
        { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
        {
          name: 'api',
          port: 8081,
          replicas: 1,
          image: 'registry/api',
          build: { enabled: false },
        },
        {
          name: 'job',
          port: 8082,
          replicas: 7,
          image: 'registry/job',
          build: { enabled: false },
        },
      ];
      await execute(await post('/v2/tasks', token), true);
      expect(
        parse(writes[0].body.bytes).spec.services.map((s: any) => s.replicas),
      ).toEqual([expected, 1, 7]);
    },
  );
  it.each([null, 0, -1, 1.5, '2', true])(
    'S5a rejects explicit invalid replica %p before writes',
    async replicas => {
      template.spec.steps[0].input.services[0].replicas = replicas;
      await execute(await post('/v2/tasks', token), false);
    },
  );
  it('S2-r2 publishes foo through the registered real generator', async () => {
    template.spec.steps[0].input.appName = 'foo';
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).metadata.name).toBe('foo');
    expect(writes[0].body.target.path).toContain('/foo.yaml');
    expect(parse(writes[0].body.bytes).spec.appName).toBe('foo');
  });
  it.each([
    '[::1]:5000/x',
    `x@sha512:${'a'.repeat(128)}`,
    'https://registry/image',
    'bad..registry/image:1',
    `${'a'.repeat(256)}:1`,
  ])('S2-r2 preserves structural external image %s verbatim', async image => {
    template.spec.steps[0].input.services = [
      { name: 'web', port: 8080, image, build: { enabled: false } },
    ];
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).spec.services[0].image).toBe(image);
  });
  it('S2-r2 preserves optional supplied build image without external grammar', async () => {
    const image = ' arbitrary build image ';
    template.spec.steps[0].input.services[0].image = image;
    await execute(await post('/v2/tasks', token), true);
    expect(parse(writes[0].body.bytes).spec.services[0].image).toBe(image);
  });
  it.each([
    'missing',
    'empty',
    'type',
    'space',
    'tab',
    'newline',
    'vertical-tab',
    'form-feed',
    'carriage-return',
  ])('S2-r2 denies external image %s with zero transport', async mode => {
    const values: Record<string, unknown> = {
      empty: '',
      type: 42,
      space: 'x y',
      tab: 'x\ty',
      newline: 'x\ny',
      'vertical-tab': 'x\vy',
      'form-feed': 'x\fy',
      'carriage-return': 'x\ry',
    };
    template.spec.steps[0].input.services = [
      {
        name: 'web',
        port: 8080,
        build: { enabled: false },
        ...(mode === 'missing' ? {} : { image: values[mode] }),
      },
    ];
    await execute(await post('/v2/tasks', token), false);
  });
  it('S2-r2 denies client supplied factory option with zero transport', async () => {
    template.spec.steps[0].input.allowFooAppName = true;
    await execute(await post('/v2/tasks', token), false);
  });
  it.each([
    ['malformed-label', 'Bad Team'],
    ['64-character-label', 'a'.repeat(64)],
  ])(
    'S2-r2 denies operator team %s with zero transport',
    async (_mode, team) => {
      await replacePolicy({ ...policy(), teams: { [GROUP]: team } });
      await execute(await post('/v2/tasks', token), false);
    },
  );
  it.each([
    ['default AppClaim', undefined, 'platform.digiorg.io/v1alpha1', 'AppClaim'],
    ['opted-in non-AppClaim', true, 'example.org/v1', 'OtherClaim'],
  ])(
    'S2-r2 retains legacy foo rejection for %s',
    async (_label, allowFooAppName, apiVersion, kind) => {
      const action = generator.createCrossplaneClaimAction({
        config: new ConfigReader({}),
        allowFooAppName,
      });
      await expect(
        action.handler({
          workspacePath: dir,
          logger: quiet,
          input: {
            apiVersion,
            kind,
            clusters: ['cluster'],
            nameParam: 'appName',
            namespaceParam: 'namespace',
            ownerParam: 'owner',
            excludeParams: [],
            removeEmptyParams: false,
            parameters: { appName: 'foo' },
          },
          output() {},
        } as any),
      ).rejects.toThrow("myParameter cannot be 'foo'");
    },
  );
  it('S2 denies invalid service port before any transport', async () => {
    await replacePolicy({ ...policy(), teams: { [GROUP]: 'platform-team' } });
    template.spec.steps[0].input = {
      appName: 'fixture-app',
      group: GROUP,
      size: 'S',
      services: [
        { name: 'web', port: 0, build: { enabled: true, context: '.' } },
      ],
    };
    await execute(await post('/v2/tasks', token), false);
  });
  it('S2 preserves external image verbatim, explicit replicas, optional capabilities and safe name boundary without size defaults', async () => {
    const image = `registry.example.invalid:5000/team/image:Release_1@sha256:${'a'.repeat(
      64,
    )}`;
    template.spec.steps[0].input = {
      appName: 'fixture-app',
      group: GROUP,
      size: 'L',
      services: [
        {
          name: 'x'.repeat(59),
          port: 65535,
          image,
          replicas: 4,
          build: { enabled: false },
        },
        {
          name: 'api',
          port: 1,
          build: { enabled: true, context: 'services/api' },
        },
      ],
      database: { enabled: true, engine: 'postgresql' },
      messaging: { enabled: true, subjects: ['fixture.events.>'] },
    };
    await execute(await post('/v2/tasks', token), true);
    const change = writes[0].body;
    const manifest = parse(change.bytes);
    expect(manifest.spec.services[0].image).toBe(image);
    expect(manifest.spec.services[0].replicas).toBe(4);
    expect(manifest.spec.services[1].replicas).toBe(3);
    expect(manifest.spec.services[1]).not.toHaveProperty('image');
    expect(manifest.spec.size).toBe('L');
    expect(change.actor).toBe(USER);
    expect(manifest.metadata.annotations['terasky.backstage.io/owner']).toBe(
      GROUP,
    );
    expect(
      manifest.metadata.annotations['terasky.backstage.io/source-file-url'],
    ).toBe(
      `https://digiorg.local/gitea/DigiOrg/app-config/src/branch/appclaim/create/fixture-app/${change.target.path}`,
    );
    expect(
      JSON.parse(
        manifest.metadata.annotations['terasky.backstage.io/source-info'],
      ),
    ).toEqual({
      pushToGit: true,
      gitBranch: change.target.branch,
      gitRepo: 'digiorg.local/gitea?owner=DigiOrg&repo=app-config',
      gitLayout: 'cluster-scoped',
      basePath: 'digiorg-core-dev/app-claims/AppClaim',
    });
  });
  it.each([
    'absent',
    'missing-selected',
    'malformed',
    'changed-during-preparation',
  ])(
    'S2 denies operator team mapping %s without granting rights',
    async mode => {
      const p: any = policy();
      if (mode === 'absent') delete p.teams;
      if (mode === 'missing-selected')
        p.teams = { 'group:default/other': 'other-team' };
      if (mode === 'malformed') p.teams[GROUP] = ['platform-team'];
      await replacePolicy(p);
      if (mode === 'changed-during-preparation')
        beforeDispatch = () =>
          replacePolicy({ ...p, teams: { [GROUP]: 'changed-team' } });
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain(
        mode === 'changed-during-preparation'
          ? 'authority changed'
          : 'authorization denied',
      );
    },
  );
  it('S2 denies team replacement before the genuine generator handler returns', async () => {
    const actual = generator.createCrossplaneClaimAction;
    const spy = jest
      .spyOn(generator, 'createCrossplaneClaimAction')
      .mockImplementation(options => {
        const action = actual(options);
        const handler = action.handler;
        return {
          ...action,
          async handler(ctx) {
            await handler(ctx);
            // Real generation has written its file; the handler is still in flight.
            await replacePolicy({
              ...policy(),
              teams: { [GROUP]: 'changed-team' },
            });
          },
        };
      });
    try {
      const error = await execute(await post('/v2/tasks', token), false);
      expect(String(error)).toContain('authority changed');
    } finally {
      spy.mockRestore();
    }
  });
  it('S2 denies ambiguous duplicate selected team keys in otherwise valid JSON policy', async () => {
    await replacePolicy(
      JSON.stringify(policy()).replace(
        '"platform-team"',
        '"first-team","group:default/team":"platform-team"',
      ),
    );
    await execute(await post('/v2/tasks', token), false);
  });
  it('S2-r2 denies semantically identical aliased real generator artifact with zero transport', async () => {
    const actual = generator.createCrossplaneClaimAction;
    const spy = jest
      .spyOn(generator, 'createCrossplaneClaimAction')
      .mockImplementation(options => {
        const action = actual(options);
        return {
          ...action,
          async handler(ctx) {
            await action.handler(ctx);
            const file = path.join(
              ctx.workspacePath,
              'digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
            );
            const originalBytes = await fs.readFile(file, 'utf8');
            const originalManifest = parse(originalBytes);
            const bytes = originalBytes
              .replace('enabled: true', 'enabled: &r2true true')
              .replace('cicd: true', 'cicd: *r2true');
            expect(bytes).toContain('*r2true');
            expect(parse(bytes)).toEqual(originalManifest);
            await fs.writeFile(file, bytes);
            ctx.output('manifest', bytes);
            ctx.output(
              'manifestEncoded',
              Buffer.from(bytes).toString('base64'),
            );
          },
        };
      });
    try {
      await execute(await post('/v2/tasks', token), false);
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    'missing-build',
    'truthy-build',
    'missing-context',
    'duplicate-context',
    'duplicate-service',
    'unknown-service',
    'empty-services',

    'unsafe-context',
    'downstream-service-name',
  ])('S2 denies strict business request %s with zero transport', async mode => {
    await replacePolicy({ ...policy(), teams: { [GROUP]: 'platform-team' } });
    const service: any = {
      name: 'web',
      port: 8080,
      build: { enabled: true, context: '.' },
    };
    const input: any = {
      appName: 'fixture-app',
      group: GROUP,
      size: 'S',
      services: [service],
    };
    if (mode === 'missing-build') {
      delete service.build;
      service.image = 'nginx:1.27';
    }
    if (mode === 'truthy-build') {
      service.build.enabled = 'true';
      service.image = 'nginx:1.27';
    }
    if (mode === 'missing-context') delete service.build.context;
    if (mode === 'duplicate-context')
      input.services.push({ ...service, name: 'api' });
    if (mode === 'duplicate-service')
      input.services.push({
        ...service,
        build: { enabled: true, context: 'api' },
      });
    if (mode === 'unknown-service') service.owner = 'attacker';
    if (mode === 'empty-services') input.services = [];

    if (mode === 'unsafe-context') service.build.context = '../outside';
    if (mode === 'downstream-service-name') service.name = 'x'.repeat(60);
    template.spec.steps[0].input = input;
    await execute(await post('/v2/tasks', token), false);
  });
  it.each([
    'extra-file',
    'symlink',
    'hardlink',
    'path',
    'output-path',
    'output-bytes',
    'multiple-documents',
    'duplicate-key',
    'namespace',
    'apiVersion',
    'kind',
    'owner',
    'source-url',
    'target',
    'branch',
    'root',
    'layout',
    'name',
    'spec-appName',
    'team',
    'private',
    'ci',
    'build',
    'schema-port',
    'unknown-field',
  ])(
    'S2 denies post-real-generator artifact drift %s before transport',
    async mode => {
      await replacePolicy({ ...policy(), teams: { [GROUP]: 'platform-team' } });
      template.spec.steps[0].input = {
        appName: 'fixture-app',
        group: GROUP,
        size: 'S',
        services: [
          { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
        ],
      };
      const actual = generator.createCrossplaneClaimAction;
      const spy = jest
        .spyOn(generator, 'createCrossplaneClaimAction')
        .mockImplementation(options => {
          const action = actual(options);
          const handler = action.handler;
          return {
            ...action,
            async handler(ctx) {
              await handler(ctx);
              const file = path.join(
                ctx.workspacePath,
                'digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
              );
              let bytes = await fs.readFile(file, 'utf8');
              const manifest = parse(bytes);
              const annotations = manifest.metadata.annotations;
              if (mode === 'extra-file')
                await fs.writeFile(
                  path.join(ctx.workspacePath, 'extra.yaml'),
                  bytes,
                );
              if (mode === 'symlink' || mode === 'hardlink') {
                const other = path.join(dir, `outside-${mode}.yaml`);
                await fs.writeFile(other, bytes);
                await fs.unlink(file);
                if (mode === 'symlink') await fs.symlink(other, file);
                else await fs.link(other, file);
              }
              if (mode === 'namespace') manifest.metadata.namespace = 'other';
              if (mode === 'apiVersion') manifest.apiVersion = 'attacker/v1';
              if (mode === 'kind') manifest.kind = 'Application';
              if (mode === 'owner')
                annotations['terasky.backstage.io/owner'] = USER;
              if (mode === 'source-url')
                annotations['terasky.backstage.io/source-file-url'] =
                  'https://other.invalid/file';
              if (['target', 'branch', 'root', 'layout'].includes(mode)) {
                const info = JSON.parse(
                  annotations['terasky.backstage.io/source-info'],
                );
                if (mode === 'target')
                  info.gitRepo = 'other.invalid?owner=bad&repo=bad';
                if (mode === 'branch') info.gitBranch = 'other';
                if (mode === 'root') info.basePath = 'other';
                if (mode === 'layout') info.gitLayout = 'custom';
                annotations['terasky.backstage.io/source-info'] =
                  JSON.stringify(info);
              }
              if (mode === 'name') manifest.metadata.name = 'other';
              if (mode === 'spec-appName') manifest.spec.appName = 'other';
              if (mode === 'team') manifest.spec.team = 'other';
              if (mode === 'private') manifest.spec.gitea.visibility = 'public';
              if (mode === 'ci') manifest.spec.gitea.cicd = false;
              if (mode === 'build')
                manifest.spec.services[0].build.enabled = false;
              if (mode === 'schema-port') manifest.spec.services[0].port = 0;
              if (mode === 'unknown-field')
                manifest.spec.compositionRef = { name: 'attacker' };
              bytes = stringify(manifest);
              if (mode === 'multiple-documents') bytes += '---\nkind: Secret\n';
              if (mode === 'duplicate-key') bytes += 'kind: Secret\n';
              if (mode === 'output-bytes')
                bytes += '# altered serialized bytes\n';
              await fs.writeFile(file, bytes);
              if (mode === 'path')
                await fs.rename(
                  file,
                  path.join(path.dirname(file), 'other.yaml'),
                );
              if (mode === 'output-path')
                ctx.output('filePaths', [
                  path.join(ctx.workspacePath, 'other.yaml'),
                ]);
              // Keep the generator's returned view consistent with tampered actual
              // bytes, so metadata/spec/schema guards (not output mismatch) are tested.
              if (mode !== 'output-bytes') {
                ctx.output('manifest', bytes);
                ctx.output(
                  'manifestEncoded',
                  Buffer.from(bytes).toString('base64'),
                );
              }
            },
          };
        });
      try {
        const error = await execute(await post('/v2/tasks', token), false);
        let expected = 'target metadata denied';
        if (['extra-file', 'symlink', 'hardlink', 'path'].includes(mode))
          expected = 'file denied';
        if (['output-path', 'output-bytes'].includes(mode))
          expected = 'generator output denied';
        if (['multiple-documents', 'duplicate-key'].includes(mode))
          expected = 'YAML denied';
        if (
          [
            'spec-appName',
            'team',
            'private',
            'ci',
            'build',
            'schema-port',
            'unknown-field',
          ].includes(mode)
        )
          expected = 'generated schema or intent denied';
        expect(String(error)).toContain(expected);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it('creates over real HTTP, persists in SQLite, survives reopening SQL, and runs registered action to loopback transport', async () => {
    const id = await post('/v2/tasks', token);
    const row = await db('tasks').where({ id }).first();
    expect(row.status).toBe('open');
    expect(JSON.parse(row.secrets).publisherIdentityToken).toBe(token);
    // Hand the broker a fresh store before destroying the old connection, so
    // its active cancellation pollers never select a destroyed client.
    const oldDb = db;
    await openSql();
    expect(db).not.toBe(oldDb);
    await oldDb.destroy();
    const reopened = await db('tasks').where({ id }).first();
    expect(reopened.status).toBe('open');
    expect(JSON.parse(reopened.secrets).publisherIdentityToken).toBe(token);
    await execute(id, true);
    expect(writes[0]).toEqual({
      method: 'POST',
      url: '/api/v1/repos/DigiOrg/app-config/pulls',
      body: {
        group: GROUP,
        actor: USER,
        filePath: expect.stringMatching(
          /\/digiorg-core-dev\/app-claims\/AppClaim\/fixture-app\.yaml$/,
        ),
        bytes: expect.any(String),
        target: {
          server: 'https://digiorg.local/gitea',
          owner: 'DigiOrg',
          repository: 'app-config',
          base: 'main',
          branch: 'appclaim/create/fixture-app',
          path: 'claims/digiorg-core-dev/app-claims/AppClaim/fixture-app.yaml',
        },
      },
    });
    expect(parse(writes[0].body.bytes).spec.appName).toBe('fixture-app');
  });
  it('retries through HTTP with explicit proof distinct from catalog-target transport and persists replacement secrets', async () => {
    const id = await post('/v2/tasks');
    await execute(id, false);
    await post(`/v2/tasks/${id}/retry`, token, true);
    const secrets = JSON.parse(
      (await db('tasks').where({ id }).first()).secrets,
    );
    expect(secrets.publisherIdentityToken).toBe(token);
    expect(secrets.backstageToken).not.toBe(token);
    expect(jose.decodeProtectedHeader(secrets.backstageToken).typ).toBe(
      'vnd.backstage.plugin',
    );
    expect(jose.decodeJwt(secrets.backstageToken).aud).toBe('catalog');
    await execute(id, true);
  });
  it('retry neither recovers omitted original proof nor renews an expired explicit proof', async () => {
    const id = await post('/v2/tasks', token);
    await execute(id, true);
    writes.length = 0;
    await post(`/v2/tasks/${id}/retry`, undefined, true);
    phaseWrites.length = 0;
    ownershipMutations.length = 0;
    await execute(id, false);
    const expired = await signed({ exp: Math.floor(Date.now() / 1000) - 1 });
    await post(`/v2/tasks/${id}/retry`, expired, true);
    await execute(id, false);
  });
  it.each([
    'missing',
    'forged',
    'wrong-user',
    'limited',
    'expired',
    'no-expiry',
    'bad-expiry',
    'issuer',
    'audience',
    'no-origin',
    'bad-origin',
    'origin-issuer',
    'origin-subject',
    'origin-expired',
  ])('denies %s full proof with zero real transport attempts', async mode => {
    let proof: string | undefined = token;
    const origin = original[CLAIM];
    if (mode === 'missing') proof = undefined;
    if (mode === 'forged') {
      const parts = token.split('.');
      proof = `${parts[0]}.${Buffer.from(
        JSON.stringify({ ...original, ent: ['group:default/forged'] }),
      ).toString('base64url')}.${parts[2]}`;
    }
    if (mode === 'wrong-user')
      proof = await signed({ sub: 'user:default/bob' });
    if (mode === 'limited')
      proof = (await auth.getLimitedUserToken(await auth.authenticate(token)))
        .token;
    if (mode === 'expired')
      proof = await signed({ exp: Math.floor(Date.now() / 1000) - 1 });
    if (mode === 'no-expiry') proof = await signed({ exp: undefined });
    if (mode === 'bad-expiry') proof = await signed({ exp: 'Infinity' });
    if (mode === 'issuer')
      proof = await signed({ iss: 'https://other.invalid' });
    if (mode === 'audience') proof = await signed({ aud: 'other' });
    if (mode === 'no-origin') proof = await signed({ [CLAIM]: undefined });
    if (mode === 'bad-origin') proof = await signed({ [CLAIM]: 'alice' });
    if (mode === 'origin-issuer')
      proof = await signed({
        [CLAIM]: { ...origin, issuer: 'https://other.invalid' },
      });
    if (mode === 'origin-subject')
      proof = await signed({ [CLAIM]: { ...origin, subject: 'other' } });
    if (mode === 'origin-expired')
      proof = await signed({
        [CLAIM]: { ...origin, expiresAt: Math.floor(Date.now() / 1000) - 1 },
      });
    const id = await post('/v2/tasks', proof);
    await execute(id, false);
  });
  it.each([
    'removed',
    'unavailable',
    'malformed',
    'duplicate',
    'empty-groups',
    'duplicate-group',
  ])('denies current local mapping %s before transport', async mode => {
    const id = await post('/v2/tasks', token);
    const p = policy();
    if (mode === 'removed') p.bindings = [];
    if (mode === 'duplicate') p.bindings.push(p.bindings[0]);
    if (mode === 'empty-groups') p.bindings[0].groups = [];
    if (mode === 'duplicate-group') p.bindings[0].groups.push(GROUP);
    if (mode === 'unavailable') await fs.unlink(mapping);
    else await replacePolicy(mode === 'malformed' ? '{broken' : p);
    await execute(id, false);
  });
  it('denies a mapping for the same issuer and subject with a different userRef', async () => {
    const id = await post('/v2/tasks', token);
    const p = policy();
    p.bindings[0].userRef = 'user:default/carol';
    await replacePolicy(p);
    await execute(id, false);
  });
  it('denies an otherwise valid mapping with unsupported policy version 2', async () => {
    const id = await post('/v2/tasks', token);
    await replacePolicy({ ...policy(), version: 2 });
    await execute(id, false);
  });
  it('denies a readable relative operator mapping path with zero writes', async () => {
    const relative = path.relative(process.cwd(), mapping);
    expect(path.isAbsolute(relative)).toBe(false);
    expect(JSON.parse(await fs.readFile(relative, 'utf8'))).toEqual(policy());
    const getString = config.getString.bind(config);
    const spy = jest
      .spyOn(config, 'getString')
      .mockImplementation(key =>
        key === 'appclaimPublisher.mappingFile' ? relative : getString(key),
      );
    try {
      const id = await post('/v2/tasks', token);
      await execute(id, false);
    } finally {
      spy.mockRestore();
    }
  });
  it('observes an operator add made after enqueue instead of caching an earlier denial', async () => {
    await replacePolicy({ version: 1, bindings: [] });
    const id = await post('/v2/tasks', token);
    await replacePolicy(policy());
    await execute(id, true);
  });
  it('denies policy removal during asynchronous preparation at the first real write boundary', async () => {
    const id = await post('/v2/tasks', token);
    beforeDispatch = () => replacePolicy({ version: 1, bindings: [] });
    await execute(id, false);
  });
  it.each(['origin', 'initiator'])(
    'denies %s expiry during the final mapping read',
    async which => {
      const now = Date.now();
      const shortExpiry = Math.floor(now / 1000) + 20;
      const proof =
        which === 'origin'
          ? await signed({
              [CLAIM]: { ...original[CLAIM], expiresAt: shortExpiry },
            })
          : token;
      const id = await post('/v2/tasks', proof);
      if (which === 'initiator') {
        // Public expiresAt fixture only: isolate initiator from proof lifetimes.
        const row = await db('tasks').where({ id }).first();
        const secrets = JSON.parse(row.secrets);
        const initiator = JSON.parse(secrets.__initiatorCredentials);
        initiator.expiresAt = new Date(shortExpiry * 1000).toISOString();
        secrets.__initiatorCredentials = JSON.stringify(initiator);
        await db('tasks')
          .where({ id })
          .update({ secrets: JSON.stringify(secrets) });
      }
      let reads = 0;
      let readSpy: jest.SpyInstance | undefined;
      let clockSpy: jest.SpyInstance | undefined;
      beforeDispatch = async () => {
        // Test-only seam: advance Date.now after real final policy bytes arrive.
        const realRead = fs.readFile.bind(fs);
        readSpy = jest
          .spyOn(fs, 'readFile')
          .mockImplementation(async (...args: any[]) => {
            const bytes = await (realRead as any)(...args);
            if (args[0] === mapping) {
              reads += 1;
              clockSpy = jest
                .spyOn(Date, 'now')
                .mockReturnValue(shortExpiry * 1000);
            }
            return bytes;
          });
      };
      try {
        await execute(id, false);
        expect(reads).toBe(1);
      } finally {
        clockSpy?.mockRestore();
        readSpy?.mockRestore();
      }
    },
  );
  it('denies a final mapping read permission failure without fallback or leakage', async () => {
    const id = await post('/v2/tasks', token);
    let attempts = 0;
    let readSpy: jest.SpyInstance | undefined;
    beforeDispatch = async () => {
      // Synthetic EACCES at final I/O; root chmod is not ACL evidence.
      const realRead = fs.readFile.bind(fs);
      readSpy = jest
        .spyOn(fs, 'readFile')
        .mockImplementation(async (...args: any[]) => {
          if (args[0] === mapping) {
            attempts += 1;
            throw Object.assign(
              new Error(`EACCES ${mapping} ${JSON.stringify(policy())}`),
              {
                code: 'EACCES',
              },
            );
          }
          return (realRead as any)(...args);
        });
    };
    try {
      const error = await execute(id, false);
      expect(attempts).toBe(1);
      const events = JSON.stringify(
        await db('task_events').where({ task_id: id }),
      );
      for (const sensitive of [mapping, JSON.stringify(policy()), token]) {
        expect(`${error} ${events}`).not.toContain(sensitive);
      }
    } finally {
      readSpy?.mockRestore();
    }
  });
  it('denies expiry while durably queued', async () => {
    const proof = await signed({
      [CLAIM]: {
        ...original[CLAIM],
        expiresAt: Math.floor(Date.now() / 1000) + 1,
      },
    });
    const id = await post('/v2/tasks', proof);
    await new Promise(r => setTimeout(r, 1200));
    await execute(id, false);
  });
  it('denies expiry between successful first check and the first write', async () => {
    const proof = await signed({
      [CLAIM]: {
        ...original[CLAIM],
        expiresAt: Math.floor(Date.now() / 1000) + 2,
      },
    });
    const id = await post('/v2/tasks', proof);
    beforeDispatch = () => new Promise(r => setTimeout(r, 2200));
    await execute(id, false);
  });
  it.each(['expired', 'missing', 'service', 'other'])(
    'denies %s persisted initiator with otherwise valid proof',
    async mode => {
      const id = await post('/v2/tasks', token);
      const row = await db('tasks').where({ id }).first();
      const secrets = JSON.parse(row.secrets);
      const i = JSON.parse(secrets.__initiatorCredentials);
      if (mode === 'expired') i.expiresAt = '2000-01-01T00:00:00Z';
      if (mode === 'missing') delete i.expiresAt;
      if (mode === 'service')
        i.principal = { type: 'service', subject: 'plugin:scaffolder' };
      if (mode === 'other')
        i.principal = { type: 'user', userEntityRef: 'user:default/bob' };
      secrets.__initiatorCredentials = JSON.stringify(i);
      await db('tasks')
        .where({ id })
        .update({ secrets: JSON.stringify(secrets) });
      await execute(id, false);
    },
  );
  it.each([
    'repoUrl',
    'owner',
    'team',
    'manifest',
    'targetPath',
    'target',
    'branch',
    'root',
    'manifestLayout',
    'namespace',
    'kind',
  ])(
    'denies raw template %s injection even with valid human proof',
    async field => {
      template.spec.steps[0].input[field] = 'attacker-chosen';
      const id = await post('/v2/tasks', token);
      await execute(id, false);
    },
  );
  it('does not let a client or Catalog-selected group add mapping authority', async () => {
    await replacePolicy({
      ...policy(),
      teams: {
        [GROUP]: 'platform-team',
        'group:default/admins': 'admins-team',
      },
    });
    template.spec.steps[0].input.group = 'group:default/admins';
    const id = await post('/v2/tasks', token);
    await execute(id, false);
  });
  it('registers nothing by default or when explicitly disabled', () => {
    for (const data of [{}, { appclaimPublisher: { enabled: false } }]) {
      const actions: any[] = [];
      registerPublisherActions(
        { addActions: (...a: any[]) => actions.push(...a) } as any,
        new ConfigReader(data),
        auth,
      );
      expect(actions).toHaveLength(0);
    }
  });
  it('cannot activate a production transport by setting enabled alone', async () => {
    const actions: any[] = [];
    registerPublisherActions(
      { addActions: (...a: any[]) => actions.push(...a) } as any,
      new ConfigReader({ appclaimPublisher: { enabled: true } }),
      auth,
    );
    await expect(
      actions[0].handler({
        input: { appName: 'fixture-app', group: GROUP },
        secrets: { publisherIdentityToken: token },
      }),
    ).rejects.toThrow('release dependencies');
    expect(writes).toHaveLength(0);
    expect(phaseWrites).toHaveLength(0);
  });
  it.each(['service', 'obo'])(
    'denies a genuinely signed and successfully authenticated %s plugin proof',
    async mode => {
      const credentials =
        mode === 'service'
          ? await auth.getOwnServiceCredentials()
          : await auth.authenticate(token);
      const proof = (
        await auth.getPluginRequestToken({
          onBehalfOf: credentials,
          targetPluginId: 'scaffolder',
        })
      ).token;
      const verified = await auth.authenticate(proof);
      expect(verified.principal.type).toBe(
        mode === 'service' ? 'service' : 'user',
      );
      const id = await post('/v2/tasks', proof);
      await execute(id, false);
    },
  );
  it('binds retries to the original task human, not a different newly mapped human', async () => {
    const id = await post('/v2/tasks');
    await execute(id, false);
    const bob = await signed({
      sub: 'user:default/bob',
      ent: ['user:default/bob'],
      [CLAIM]: { ...original[CLAIM], subject: 'bob-subject' },
    });
    requestToken = bob;
    await replacePolicy({
      version: 1,
      teams: { [GROUP]: 'platform-team' },
      bindings: [
        {
          issuer: ORIGIN,
          subject: 'bob-subject',
          userRef: 'user:default/bob',
          groups: [GROUP],
        },
      ],
    });
    await post(`/v2/tasks/${id}/retry`, bob, true);
    await execute(id, false);
  });
});
