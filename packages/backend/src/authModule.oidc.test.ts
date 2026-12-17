import http from 'node:http';
import { AddressInfo } from 'node:net';
import { ConfigReader } from '@backstage/config';
import { oidcAuthenticator } from '@backstage/plugin-auth-backend-module-oidc-provider';
import path from 'node:path';

const jose = require('jose');

const P = path.resolve(__dirname, '../../../node_modules');
const {
  TokenFactory,
} = require(`${P}/@backstage/plugin-auth-backend/dist/identity/TokenFactory.cjs.js`);
const {
  UserTokenHandler,
} = require(`${P}/@backstage/backend-defaults/dist/entrypoints/auth/user/UserTokenHandler.cjs.js`);
const {
  DefaultAuthService,
} = require(`${P}/@backstage/backend-defaults/dist/entrypoints/auth/DefaultAuthService.cjs.js`);
let mockModule: any;
let mockResolver: any;
jest.mock('@backstage/backend-plugin-api', () => ({
  ...jest.requireActual('@backstage/backend-plugin-api'),
  createBackendModule: (spec: any) => {
    if (spec.moduleId === 'custom-oidc-provider') mockModule = spec;
    return jest
      .requireActual('@backstage/backend-plugin-api')
      .createBackendModule(spec);
  },
  coreServices: { rootConfig: {} },
}));
jest.mock('@backstage/plugin-auth-node', () => ({
  ...jest.requireActual('@backstage/plugin-auth-node'),
  createOAuthProviderFactory: (options: any) => {
    mockResolver = options.signInResolver;
    return jest
      .requireActual('@backstage/plugin-auth-node')
      .createOAuthProviderFactory(options);
  },
}));
require('./authModule');

const CLAIM = 'https://digiorg.io/appclaim/publisher-origin';

describe('real locked OIDC callback and refresh, loopback IdP only', () => {
  let server: http.Server;
  let issuer: string;
  let key: any;
  let otherKey: any;
  let jwk: any;
  let nonce = '';
  let mode = 'valid';
  let exp: number;
  let userinfo: any;
  let ctx: any;
  beforeAll(async () => {
    ({ privateKey: key, publicKey: jwk } = await jose.generateKeyPair('RS256'));
    otherKey = (await jose.generateKeyPair('RS256')).privateKey;
    jwk = {
      ...(await jose.exportJWK(jwk)),
      kid: 'fixture',
      alg: 'RS256',
      use: 'sig',
    };
    server = http.createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/.well-known/openid-configuration') {
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            userinfo_endpoint: `${issuer}/userinfo`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          }),
        );
      } else if (req.url === '/jwks') res.end(JSON.stringify({ keys: [jwk] }));
      else if (req.url === '/userinfo') res.end(JSON.stringify(userinfo));
      else if (req.url === '/token') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const isRefresh =
          new URLSearchParams(body).get('grant_type') === 'refresh_token';
        const payload = {
          iss: mode === 'issuer' ? `${issuer}/wrong` : issuer,
          sub: 'subject-1',
          aud: mode === 'audience' ? 'other' : 'portal-fixture',
          iat: Math.floor(Date.now() / 1000),
          exp: mode === 'expired' ? Math.floor(Date.now() / 1000) - 10 : exp,
          ...(!isRefresh ? { nonce } : {}),
        };
        const id_token =
          mode === 'missing'
            ? undefined
            : await new jose.SignJWT(payload)
                .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
                .sign(mode === 'forged' ? otherKey : key);
        res.end(
          JSON.stringify({
            access_token: 'fixture-access-only',
            token_type: 'Bearer',
            refresh_token: 'fixture-refresh-only',
            expires_in: 300,
            id_token,
          }),
        );
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    ctx = await oidcAuthenticator.initialize({
      callbackUrl: `${issuer}/callback`,
      config: new ConfigReader({
        clientId: 'portal-fixture',
        clientSecret: 'noncredential-fixture',
        metadataUrl: `${issuer}/.well-known/openid-configuration`,
      }),
    } as any);
    let init: any;
    mockModule.register({
      registerInit: (v: any) => {
        init = v.init;
      },
    });
    await init({
      providers: { registerProvider() {} },
      config: new ConfigReader({ appclaimPublisher: { enabled: true } }),
    });
  });
  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  beforeEach(() => {
    mode = 'valid';
    exp = Math.floor(Date.now() / 1000) + 180;
    userinfo = { sub: 'subject-1', preferred_username: 'alice' };
  });
  async function callback() {
    const session = {};
    const start = await oidcAuthenticator.start(
      {
        req: { method: 'GET', url: '/start', headers: {}, session },
        scope: 'openid profile email',
        state: 'fixture-state',
      } as any,
      ctx,
    );
    nonce = new URL(start.url).searchParams.get('nonce')!;
    return oidcAuthenticator.authenticate(
      {
        req: {
          method: 'GET',
          url: '/callback?code=fixture-code&state=fixture-state',
          headers: {},
          session,
        },
      } as any,
      ctx,
    );
  }
  async function refresh() {
    return oidcAuthenticator.refresh(
      { refreshToken: 'fixture-refresh-only', scope: 'openid' } as any,
      ctx,
    );
  }
  async function resolveIdentity(result: any) {
    const keys: any[] = [];
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    const factory = new TokenFactory({
      issuer: 'https://backstage.fixture.invalid',
      logger,
      keyDurationSeconds: 300,
      keyStore: {
        async addKey(k: any) {
          keys.push(k);
        },
        async listKeys() {
          return {
            items: keys.map(publicKey => ({
              key: publicKey,
              createdAt: new Date(),
            })),
          };
        },
      },
    });
    const issued = await mockResolver(
      { result },
      { issueToken: (v: any) => factory.issueToken(v) },
    );
    const jwks = {
      async refreshKeyStore() {},
      getKey: jose.createLocalJWKSet({ keys }),
    };
    const deny = { async verifyToken() {} };
    const auth = new DefaultAuthService(
      new UserTokenHandler(jwks, logger),
      deny,
      deny,
      'scaffolder',
      false,
      {},
    );
    expect(
      (await auth.authenticate(issued.token, { allowLimitedAccess: false }))
        .principal.type,
    ).toBe('user');
    return (
      await jose.jwtVerify(issued.token, jwks.getKey, {
        issuer: 'https://backstage.fixture.invalid',
        audience: 'backstage',
      })
    ).payload;
  }
  it.each(['callback', 'refresh'])(
    'carries protocol verified origin and upstream lifetime from %s',
    async route => {
      const claims = await resolveIdentity(
        await (route === 'callback' ? callback() : refresh()),
      );
      expect(claims.sub).toBe('user:default/alice');
      expect(claims.ent).toEqual(['user:default/alice']);
      expect(claims[CLAIM]).toEqual({
        issuer,
        subject: 'subject-1',
        expiresAt: exp,
      });
    },
  );
  it.each(['callback', 'refresh'])(
    'omits publisher origin when disabled with a valid %s ID token',
    async route => {
      let init: any;
      mockModule.register({
        registerInit: (v: any) => {
          init = v.init;
        },
      });
      const providers = { registerProvider() {} };
      await init({
        providers,
        config: new ConfigReader({ appclaimPublisher: { enabled: false } }),
      });
      try {
        const claims = await resolveIdentity(
          await (route === 'callback' ? callback() : refresh()),
        );
        expect(exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
        expect(claims.sub).toBe('user:default/alice');
        expect(claims.ent).toEqual(['user:default/alice']);
        expect(claims[CLAIM]).toBeUndefined();
      } finally {
        await init({
          providers,
          config: new ConfigReader({ appclaimPublisher: { enabled: true } }),
        });
      }
    },
  );
  it.each(['forged', 'issuer', 'audience', 'expired'])(
    'rejects %s ID token cryptographically on callback and refresh',
    async value => {
      mode = value;
      await expect(callback()).rejects.toThrow();
      await expect(refresh()).rejects.toThrow();
    },
  );
  it('rejects a callback without ID token; refresh retains ordinary login but cannot publish', async () => {
    mode = 'missing';
    await expect(callback()).rejects.toThrow();
    const claims = await resolveIdentity(await refresh());
    expect(claims.sub).toBe('user:default/alice');
    expect(claims[CLAIM]).toBeUndefined();
  });
  it('does not trust mismatched userinfo subject on refresh', async () => {
    userinfo.sub = 'other';
    const claims = await resolveIdentity(await refresh());
    expect(claims.sub).toBe('user:default/alice');
    expect(claims[CLAIM]).toBeUndefined();
    await expect(callback()).rejects.toThrow();
  });
  it.each([
    { email: 'unmapped@example.test', sub: 'subject-1' },
    { sub: 'subject-1' },
  ])('preserves ordinary fallback refs for %j', async info => {
    userinfo = info;
    const claims = await resolveIdentity(await callback());
    const name = info.email ? 'unmapped' : 'subject-1';
    expect(claims.sub).toBe(`user:default/${name}`);
    expect(claims.ent).toEqual([`user:default/${name}`]);
  });
});
