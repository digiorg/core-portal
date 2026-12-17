import {
  coreServices,
  createBackendModule,
  createExtensionPoint,
  type AuthService,
} from '@backstage/backend-plugin-api';
import type { Config } from '@backstage/config';
import {
  createTemplateAction,
  scaffolderActionsExtensionPoint,
  type ScaffolderActionsExtensionPoint,
} from '@backstage/plugin-scaffolder-node';
import { authorizePublisher } from './authorize';
import { journeyRouter } from './journey';
import { prepareClaim, normalizeClaim, type PreparedChange } from './prepare';
import { previewDigest } from './consistency';
import { checkCollisions, type CollisionReader } from './conflicts';
import {
  SqlOwnershipStore,
  ownershipIdentity,
  initializeOwnershipStore,
} from './ownership';
import {
  PHASES,
  createGiteaBranchTransport,
  completedReceipts,
  validateReceipt,
  validateVerification,
  type PhaseReceipt,
  type PublisherWriter,
} from './phases';

export type { PublisherWriter } from './phases';

export type PublisherIntent = PreparedChange;

export function registerPublisherActions(
  scaffolder: ScaffolderActionsExtensionPoint,
  config: Config,
  auth: AuthService,
  writer?: PublisherWriter,
  reader?: CollisionReader,
  ownership?: () => SqlOwnershipStore,
): void {
  if (config.getOptionalBoolean('appclaimPublisher.enabled') !== true) return;
  scaffolder.addActions(
    createTemplateAction({
      id: 'appclaim:publish',
      description:
        'Proof-bound AppClaim preparation; live publication unavailable pending release gates.',
      supportsDryRun: false,
      schema: {
        input: {
          expectedPreviewDigest: z => z.unknown().optional(),
          appName: z =>
            z.string().regex(/^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/),
          group: z => z.string(),
          size: z => z.enum(['S', 'M', 'L']),
          services: z =>
            z
              .array(
                z
                  .object({
                    name: z.string(),
                    port: z.number(),
                    image: z.string().optional(),
                    replicas: z.number().optional(),
                    build: z
                      .object({
                        enabled: z.boolean(),
                        context: z.string().optional(),
                      })
                      .strict(),
                  })
                  .strict(),
              )
              .min(1),
          database: z =>
            z
              .object({
                enabled: z.boolean().optional(),
                engine: z.literal('postgresql').optional(),
              })
              .strict()
              .optional(),
          messaging: z =>
            z
              .object({
                enabled: z.boolean().optional(),
                subjects: z.array(z.string()).optional(),
              })
              .strict()
              .optional(),
        },
        output: {
          result: z =>
            z.object({
              phase: z.literal('pr-created'),
              receipts: z.array(
                z.object({
                  phase: z.string(),
                  binding: z.string(),
                  id: z.string(),
                }),
              ),
              pullRequestUrl: z.string(),
              deployment: z.literal('unknown'),
            }),
        },
      },
      async handler(ctx) {
        if (ctx.isDryRun || !writer || !reader || !ownership)
          throw new Error(
            'AppClaim publisher unavailable: release dependencies are not installed',
          );
        if (
          Object.keys(ctx.input).some(
            k =>
              ![
                'appName',
                'group',
                'size',
                'services',
                'database',
                'messaging',
                'expectedPreviewDigest',
              ].includes(k),
          )
        )
          throw new Error('AppClaim publisher input denied');
        const proof = ctx.secrets?.publisherIdentityToken;
        const initiator = await ctx.getInitiatorCredentials();
        const authority = await authorizePublisher(
          auth,
          config,
          proof,
          initiator,
          ctx.input.group,
          true,
        );
        if (ctx.user?.ref !== authority.owner)
          throw new Error('AppClaim publisher task actor denied');
        const { expectedPreviewDigest, ...request } = ctx.input;
        const review = normalizeClaim(request, authority);
        if (
          typeof expectedPreviewDigest !== 'string' ||
          !/^sha256:[a-f0-9]{64}$/.test(expectedPreviewDigest) ||
          expectedPreviewDigest !== previewDigest(review)
        )
          throw new Error('PREVIEW_STALE');
        const prepared = await prepareClaim(
          { ...ctx, input: request },
          authority,
        );
        Object.freeze(prepared.target);
        Object.freeze(prepared);
        const outputResult = (receipts: PhaseReceipt[]) => {
          const checked = completedReceipts(JSON.stringify(receipts), prepared);
          ctx.output('result', {
            phase: 'pr-created',
            receipts: checked,
            pullRequestUrl: `https://digiorg.local/gitea/DigiOrg/app-config/pulls/${checked[2].id}`,
            deployment: 'unknown',
          });
        };
        const assertAuthorityCurrent = async () => {
          const current = await authorizePublisher(
            auth,
            config,
            proof,
            initiator,
            ctx.input.group,
            true,
          );
          if (JSON.stringify(current) !== JSON.stringify(authority))
            throw new Error('AppClaim publisher authority changed');
          if (ctx.user?.ref !== authority.owner)
            throw new Error('AppClaim publisher task actor denied');
        };
        await assertAuthorityCurrent();
        const sql = ownership();
        const identity = ownershipIdentity(prepared);
        const existing = await sql.lookup(identity.key);
        await assertAuthorityCurrent();
        if (existing) {
          if (existing.intent !== identity.intent)
            throw new Error('AppClaim publisher ownership conflict');
          if (existing.state === 'completed') {
            const receipts = completedReceipts(existing.receipt, prepared);
            const result = await writer.verify(prepared, receipts);
            await assertAuthorityCurrent();
            validateVerification(result, receipts);
            outputResult(receipts);
            return;
          }
          if (existing.state !== 'aborted-no-external-write')
            throw new Error(
              'AppClaim publisher ownership pending or uncertain',
            );
        }
        const assertEvidenceCurrent = await checkCollisions(prepared, reader);
        const transport = await writer.prepare(prepared);
        const assertCurrent = async () => {
          await assertAuthorityCurrent();
          assertEvidenceCurrent();
        };
        await assertCurrent();
        let reservation = await sql.reserve(identity.key, identity.intent);
        try {
          await assertCurrent();
        } catch (error) {
          // This CAS is proof of no attempted external request: only reserved
          // can abort; an old owner can no longer cross a dispatch barrier.
          await sql.transition(reservation, 'aborted-no-external-write');
          throw error;
        }
        const receipts: PhaseReceipt[] = [];
        for (const phase of PHASES) {
          // Commit possible-dispatch BEFORE send. No automatic uncertain retry.
          reservation = await sql.transition(reservation, `uncertain:${phase}`);
          await assertCurrent();
          const value = await transport.send(
            phase,
            Object.freeze([...receipts]),
          );
          const receipt = validateReceipt(value, phase, prepared);
          await assertCurrent();
          receipts.push(receipt);
          reservation = await sql.transition(
            reservation,
            phase === 'pr-created' ? 'completed' : phase,
            JSON.stringify(receipts),
          );
          await assertCurrent();
        }
        outputResult(receipts);
      },
    }),
  );
}
// Trusted backend-only capability. Installing a provider does not confer any
// visibility/currentness/exclusion proof: the unchanged checker validates it.
export const publisherCollisionReaderExtensionPoint = createExtensionPoint<{
  setReader(reader: CollisionReader): void;
}>({ id: 'appclaim.publisher.collisions' });

export const appclaimPublisherModule = createBackendModule({
  pluginId: 'scaffolder',
  moduleId: 'appclaim-publisher',
  register({ registerInit, registerExtensionPoint }) {
    let reader: CollisionReader | undefined;
    registerExtensionPoint(publisherCollisionReaderExtensionPoint, {
      setReader(value) {
        if (reader)
          throw new Error('AppClaim publisher requires at most one reader');
        if (
          !value ||
          typeof value.current !== 'function' ||
          typeof value.page !== 'function'
        )
          throw new Error('AppClaim publisher reader unavailable');
        reader = value;
      },
    });
    registerInit({
      deps: {
        scaffolder: scaffolderActionsExtensionPoint,
        config: coreServices.rootConfig,
        auth: coreServices.auth,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        database: coreServices.database,
        logger: coreServices.logger,
      },
      async init({
        scaffolder,
        config,
        auth,
        httpRouter,
        httpAuth,
        database,
        logger,
      }) {
        let store: SqlOwnershipStore | undefined;
        let writer: PublisherWriter | undefined;
        if (
          config.getOptionalBoolean('appclaimPublisher.enabled') === true &&
          reader
        ) {
          try {
            const matches = (
              config.getOptionalConfigArray('integrations.gitea') ?? []
            ).filter(
              entry => entry.getOptionalString('host') === 'digiorg.local',
            );
            if (
              matches.length !== 1 ||
              matches[0].getOptionalString('baseUrl') !==
                'https://digiorg.local/gitea' ||
              database.migrations?.skip
            )
              throw new Error();
            const token = matches[0].getOptionalString('token');
            if (!token?.trim() || /[\r\n]/.test(token)) throw new Error();
            store = await initializeOwnershipStore(await database.getClient());
            writer = createGiteaBranchTransport(token);
          } catch {
            // No target operation occurred. Do not break legacy scaffolder or
            // disclose DB/credential/config values through the error or logs.
            logger.warn('AppClaim publisher release dependencies unavailable');
          }
        }
        registerPublisherActions(
          scaffolder,
          config,
          auth,
          writer,
          reader,
          store ? () => store! : undefined,
        );
        httpRouter.use(journeyRouter(config, auth, httpAuth));
      },
    });
  },
});
