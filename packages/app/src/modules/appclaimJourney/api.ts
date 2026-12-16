import type {
  DiscoveryApi,
  FetchApi,
  IdentityApi,
} from '@backstage/core-plugin-api';
import type { ScaffolderApi } from '@backstage/plugin-scaffolder-common';
import type { JourneyApi, JourneyPreview, JourneyRequest } from './Journey';

type Dependencies = {
  discovery: DiscoveryApi;
  fetchApi: FetchApi;
  identity: IdentityApi;
  scaffolder: ScaffolderApi;
};
export class JourneyClient implements JourneyApi {
  private previews = new WeakMap<
    JourneyPreview,
    { token: string; actor: string; request: string }
  >();
  private consumed = new WeakSet<JourneyPreview>();
  constructor(private readonly deps: Dependencies) {}
  private async current() {
    const identity = await this.deps.identity.getBackstageIdentity();
    const { token } = await this.deps.identity.getCredentials();
    if (!token || !identity.userEntityRef) throw new Error('AUTH_REQUIRED');
    return { token, actor: identity.userEntityRef };
  }
  private async call(
    path: string,
    session: { token: string; actor: string },
    request?: JourneyRequest,
  ) {
    const base = await this.deps.discovery.getBaseUrl('scaffolder');
    const response = await this.deps.fetchApi.fetch(
      `${base}/appclaim-journey/${path}`,
      {
        method: request ? 'POST' : 'GET',
        redirect: 'error',
        cache: 'no-store',
        headers: {
          authorization: `Bearer ${session.token}`,
          ...(request ? { 'content-type': 'application/json' } : {}),
        },
        ...(request ? { body: JSON.stringify({ request }) } : {}),
      },
    );
    const now = await this.current();
    if (now.actor !== session.actor || now.token !== session.token)
      throw new Error('AUTH_CHANGED');
    if (!response.ok) throw new Error(`JOURNEY_DENIED_${response.status}`);
    return response.json();
  }
  async options(): Promise<{ groups: Array<{ ref: string; team: string }> }> {
    const value = await this.call('options', await this.current());
    if (
      !value ||
      !Array.isArray(value.groups) ||
      value.groups.some(
        (g: any) => typeof g.ref !== 'string' || typeof g.team !== 'string',
      )
    )
      throw new Error('UNAVAILABLE');
    return value;
  }
  async preview(request: JourneyRequest): Promise<JourneyPreview> {
    const session = await this.current();
    const value = (await this.call(
      'preview',
      session,
      request,
    )) as JourneyPreview;
    if (
      !value ||
      !/^sha256:[a-f0-9]{64}$/.test(value.expectedPreviewDigest) ||
      value.review?.actor !== session.actor ||
      JSON.stringify(value.review.request) !== JSON.stringify(request)
    )
      throw new Error('INVALID_PREVIEW');
    this.previews.set(value, { ...session, request: JSON.stringify(request) });
    return value;
  }
  observe(
    taskId: string,
    update: (value: { status: string; pullRequestUrl?: string }) => void,
  ): () => void {
    let active = true;
    let terminal = false;
    const emit = (value: { status: string; pullRequestUrl?: string }) => {
      if (active) update(value);
    };
    const subscription = this.deps.scaffolder.streamLogs({ taskId }).subscribe({
      next: event => {
        if (terminal) return;
        if (event.type !== 'completion') return;
        terminal = true;
        const body = event.body as unknown as { output?: { publisher?: any } };
        void this.deps.scaffolder
          .getTask(taskId)
          .then(task => {
            if (task.status !== 'completed') {
              emit({
                status: task.status === 'failed' ? 'failed' : 'unverified',
              });
              return;
            }
            const result = body.output?.publisher;
            const receipts = result?.receipts;
            if (
              result?.phase !== 'pr-created' ||
              result?.deployment !== 'unknown' ||
              !Array.isArray(receipts) ||
              receipts.length !== 3 ||
              receipts.some(
                (r: any, i: number) =>
                  !r ||
                  r.phase !==
                    ['branch-created', 'content-written', 'pr-created'][i] ||
                  !/^[a-f0-9]{64}$/.test(r.binding) ||
                  r.binding !== receipts[0].binding ||
                  typeof r.id !== 'string',
              ) ||
              !/^appclaim\/create\/[a-z][a-z0-9-]*$/.test(receipts[0].id) ||
              !/^[a-f0-9]{64}$/.test(receipts[1].id) ||
              !/^[1-9][0-9]{0,15}$/.test(receipts[2].id) ||
              result.pullRequestUrl !==
                `https://digiorg.local/gitea/DigiOrg/app-config/pulls/${receipts[2].id}`
            ) {
              emit({ status: 'unverified' });
              return;
            }
            emit({
              status: 'pr-created',
              pullRequestUrl: result.pullRequestUrl,
            });
          })
          .catch(() => emit({ status: 'unavailable' }));
      },
      error() {
        terminal = true;
        emit({ status: 'unavailable' });
      },
    });
    void this.deps.scaffolder
      .getTask(taskId)
      .then(task => {
        if (!terminal)
          emit({
            status:
              task.status === 'completed' ? 'awaiting-receipt' : task.status,
          });
      })
      .catch(() => {
        if (!terminal) emit({ status: 'unavailable' });
      });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }
  async submit(preview: JourneyPreview): Promise<string> {
    const original = this.previews.get(preview);
    if (
      !original ||
      this.consumed.has(preview) ||
      JSON.stringify(preview.review.request) !== original.request
    )
      throw new Error('NEW_REVIEW_REQUIRED');
    // Consume on attempted submission too: a timeout is not proof of no task.
    this.consumed.add(preview);
    const current = await this.current();
    if (current.actor !== original.actor || current.token !== original.token)
      throw new Error('NEW_REVIEW_REQUIRED');
    const { groups } = await this.options();
    if (
      !groups.some(
        g => g.ref === preview.review.group && g.team === preview.review.team,
      )
    )
      throw new Error('NEW_REVIEW_REQUIRED');
    const after = await this.current();
    if (after.actor !== original.actor || after.token !== original.token)
      throw new Error('NEW_REVIEW_REQUIRED');
    const result = await this.deps.scaffolder.scaffold({
      templateRef: 'template:default/appclaim-journey',
      values: {
        ...preview.review.request,
        expectedPreviewDigest: preview.expectedPreviewDigest,
      },
      secrets: { publisherIdentityToken: original.token },
    });
    return result.taskId;
  }
}
