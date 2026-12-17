import type {
  AuthService,
  HttpAuthService,
} from '@backstage/backend-plugin-api';
import type { Config } from '@backstage/config';
import { Router, json, type ErrorRequestHandler } from 'express';
import { publisherGroups, authorizePublisher } from './authorize';
import { normalizeClaim } from './prepare';
import { previewDigest } from './consistency';

/** Behind the stock plugin credentials barrier; no additional auth policy. */
export function journeyRouter(
  config: Config,
  auth: AuthService,
  httpAuth: HttpAuthService,
) {
  const router = Router();
  router.get('/appclaim-journey/options', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (
      config.getOptionalBoolean('appclaimPublisher.enabled') !== true ||
      config.getOptionalBoolean('appclaimPublisher.journey.enabled') !== true
    ) {
      res.status(503).json({ error: 'UNAVAILABLE' });
      return;
    }
    try {
      const initiator = await httpAuth.credentials(req, {
        allow: ['user'],
        allowLimitedAccess: false,
      });
      const header = req.headers.authorization;
      if (!header || !/^Bearer [^\s]+$/i.test(header)) {
        res.status(401).json({ error: 'AUTH_REQUIRED' });
        return;
      }
      const groups = await publisherGroups(
        auth,
        config,
        header.substring(7),
        initiator,
      );
      res.json({ groups });
    } catch {
      res.status(403).json({ error: 'NOT_AUTHORIZED' });
    }
  });
  router.post(
    '/appclaim-journey/preview',
    json({ limit: '64kb', strict: true }),
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (
        config.getOptionalBoolean('appclaimPublisher.enabled') !== true ||
        config.getOptionalBoolean('appclaimPublisher.journey.enabled') !== true
      ) {
        res.status(503).json({ error: 'UNAVAILABLE' });
        return;
      }
      let authority;
      try {
        const initiator = await httpAuth.credentials(req, {
          allow: ['user'],
          allowLimitedAccess: false,
        });
        const header = req.headers.authorization;
        if (!header || !/^Bearer [^\s]+$/i.test(header)) {
          res.status(401).json({ error: 'AUTH_REQUIRED' });
          return;
        }
        await publisherGroups(auth, config, header.substring(7), initiator);
        if (
          !req.is('application/json') ||
          !req.body ||
          Array.isArray(req.body) ||
          Object.keys(req.body).length !== 1 ||
          !Object.hasOwn(req.body, 'request') ||
          typeof req.body.request?.group !== 'string'
        ) {
          res.status(400).json({ error: 'INVALID_INPUT' });
          return;
        }
        authority = await authorizePublisher(
          auth,
          config,
          header.substring(7),
          initiator,
          req.body.request.group,
          true,
        );
      } catch {
        res.status(403).json({ error: 'NOT_AUTHORIZED' });
        return;
      }
      try {
        if (
          !req.is('application/json') ||
          !req.body ||
          Object.keys(req.body).length !== 1 ||
          !Object.hasOwn(req.body, 'request')
        )
          throw new Error('INVALID_INPUT');
        const review = normalizeClaim(req.body.request, authority);
        res.json({ review, expectedPreviewDigest: previewDigest(review) });
      } catch {
        res.status(400).json({ error: 'INVALID_INPUT' });
      }
    },
  );
  const inputError: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(400).json({ error: 'INVALID_INPUT' });
  };
  router.use('/appclaim-journey', inputError);
  return router;
}
