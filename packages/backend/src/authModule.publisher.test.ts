/* The factory capture exercises the registered resolver, not OIDC cryptography. */
let mockModule: any;
let mockResolver: any;
jest.mock('@backstage/backend-plugin-api', () => ({
  createBackendModule: (spec: any) => {
    mockModule = spec;
    return spec;
  },
  coreServices: { rootConfig: {} },
}));
jest.mock('@backstage/plugin-auth-node', () => ({
  authProvidersExtensionPoint: {},
  createOAuthProviderFactory: (options: any) => {
    mockResolver = options.signInResolver;
    return options;
  },
}));
jest.mock('@backstage/plugin-auth-backend-module-oidc-provider', () => ({
  oidcAuthenticator: {},
}));
require('./authModule');

describe('registered OIDC publisher origin resolver', () => {
  async function resolve(enabled: boolean, userinfo: any, idClaims?: any) {
    let init: any;
    mockModule.register({
      registerInit: (options: any) => {
        init = options.init;
      },
    });
    await init({
      providers: { registerProvider: () => undefined },
      config: { getOptionalBoolean: () => enabled },
    });
    let issued: any;
    await mockResolver(
      {
        result: {
          fullProfile: {
            userinfo,
            tokenset: {
              id_token: idClaims
                ? 'validated-by-oidc-authenticator'
                : undefined,
              claims: () => idClaims,
            },
          },
        },
      },
      {
        issueToken: async (value: any) => {
          issued = value.claims;
          return value;
        },
      },
    );
    return issued;
  }

  it.each([
    [
      false,
      { preferred_username: 'alice', sub: 'subject-1' },
      { iss: 'https://idp.example.test', sub: 'subject-1' },
      'alice',
    ],
    [
      true,
      { email: 'alice@example.test', sub: 'subject-1' },
      undefined,
      'alice',
    ],
    [
      true,
      { sub: 'subject-1' },
      { iss: 'https://idp.example.test', sub: 'someone-else' },
      'subject-1',
    ],
  ])(
    'keeps ordinary login for disabled or missing/mismatched evidence',
    async (enabled, info, id, name) => {
      const claims = await resolve(enabled, info, id);
      expect(claims.sub).toBe(`user:default/${name}`);
      expect(claims.ent).toEqual([`user:default/${name}`]);
      expect(
        claims['https://digiorg.io/appclaim/publisher-origin'],
      ).toBeUndefined();
    },
  );

  it('preserves login refs and signs the verified issuer and subject when enabled', async () => {
    const claims = await resolve(
      true,
      { preferred_username: 'alice', sub: 'subject-1' },
      {
        iss: 'https://idp.example.test',
        sub: 'subject-1',
        exp: Math.floor(Date.now() / 1000) + 180,
      },
    );
    expect(claims.sub).toBe('user:default/alice');
    expect(claims.ent).toEqual(['user:default/alice']);
    expect(claims['https://digiorg.io/appclaim/publisher-origin']).toEqual({
      issuer: 'https://idp.example.test',
      subject: 'subject-1',
      expiresAt: expect.any(Number),
    });
  });
});
