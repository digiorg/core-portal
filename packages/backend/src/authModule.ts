import {
  createBackendModule,
  coreServices,
} from '@backstage/backend-plugin-api';
import {
  authProvidersExtensionPoint,
  createOAuthProviderFactory,
} from '@backstage/plugin-auth-node';
import { oidcAuthenticator } from '@backstage/plugin-auth-backend-module-oidc-provider';
import {
  stringifyEntityRef,
  DEFAULT_NAMESPACE,
} from '@backstage/catalog-model';

/**
 * Custom OIDC auth module that creates user identity from OIDC claims
 * without requiring pre-existing User entities in the catalog.
 */
export const customOidcAuthModule = createBackendModule({
  pluginId: 'auth',
  moduleId: 'custom-oidc-provider',
  register(reg) {
    reg.registerInit({
      deps: {
        providers: authProvidersExtensionPoint,
        config: coreServices.rootConfig,
      },
      async init({ providers, config }) {
        providers.registerProvider({
          providerId: 'oidc',
          factory: createOAuthProviderFactory({
            authenticator: oidcAuthenticator,
            async signInResolver(info, ctx) {
              // Get user info from OIDC claims
              const { result } = info;
              const { userinfo } = result.fullProfile;

              // Try to get username from various OIDC claims
              const username =
                userinfo.preferred_username ||
                userinfo.email?.split('@')[0] ||
                userinfo.sub;

              const userRef = stringifyEntityRef({
                kind: 'User',
                name: username,
                namespace: DEFAULT_NAMESPACE,
              });

              // The locked OIDC authenticator validates ID tokens in both callback
              // and refresh. Without one, ordinary sign-in remains unchanged.
              let origin:
                | { issuer: string; subject: string; expiresAt: number }
                | undefined;
              if (
                config.getOptionalBoolean('appclaimPublisher.enabled') &&
                result.fullProfile.tokenset.id_token
              ) {
                try {
                  const id = result.fullProfile.tokenset.claims();
                  if (
                    typeof id.iss === 'string' &&
                    id.iss &&
                    typeof id.sub === 'string' &&
                    id.sub &&
                    id.sub === userinfo.sub &&
                    typeof id.exp === 'number' &&
                    Number.isFinite(id.exp) &&
                    id.exp * 1000 > Date.now()
                  ) {
                    origin = {
                      issuer: id.iss,
                      subject: id.sub,
                      expiresAt: id.exp,
                    };
                  }
                } catch {
                  // Missing or malformed origin is not a global login failure.
                }
              }
              return ctx.issueToken({
                claims: {
                  sub: userRef,
                  ent: [userRef],
                  ...(origin
                    ? { 'https://digiorg.io/appclaim/publisher-origin': origin }
                    : {}),
                },
              });
            },
          }),
        });
      },
    });
  },
});
