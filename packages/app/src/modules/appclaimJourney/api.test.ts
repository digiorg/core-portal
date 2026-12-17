/** @jest-environment node */
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { JourneyClient } from './api';

it('uses discovery and the exact full bearer, then submits values and a separate proof secret once', async () => {
  const requests: any[] = [];
  const request = {
    appName: 'sample-app',
    group: 'group:default/team',
    size: 'M',
    services: [
      { name: 'web', port: 8080, build: { enabled: true, context: '.' } },
    ],
  };
  const responsePreview = {
    expectedPreviewDigest: `sha256:${'a'.repeat(64)}`,
    review: {
      actor: 'user:default/alice',
      group: request.group,
      team: 'platform-team',
      request,
    },
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({
      url: req.url,
      authorization: req.headers.authorization,
      body: body && JSON.parse(body),
    });
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify(
        req.url?.endsWith('/options')
          ? { groups: [{ ref: request.group, team: 'platform-team' }] }
          : responsePreview,
      ),
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const scaffold = jest.fn(async () => ({ taskId: 'task-1' }));
  const api = new JourneyClient({
    discovery: { getBaseUrl: async () => base } as any,
    fetchApi: { fetch },
    identity: {
      getCredentials: async () => ({ token: 'synthetic-full-proof' }),
      getBackstageIdentity: async () => ({
        userEntityRef: 'user:default/alice',
      }),
    } as any,
    scaffolder: { scaffold } as any,
  });
  try {
    await api.options();
    const preview = await api.preview(request as any);
    expect(await api.submit(preview)).toBe('task-1');
    expect(requests[0].authorization).toBe('Bearer synthetic-full-proof');
    expect(requests[1].body).toEqual({ request });
    expect(scaffold).toHaveBeenCalledWith({
      templateRef: 'template:default/appclaim-journey',
      values: {
        ...request,
        expectedPreviewDigest: responsePreview.expectedPreviewDigest,
      },
      secrets: { publisherIdentityToken: 'synthetic-full-proof' },
    });
    await expect(api.submit(preview)).rejects.toThrow();
    expect(scaffold).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close(error => (error ? reject(error) : resolve())),
    );
  }
});

it('accepts only bound phase receipts and a fixed destination link from real task event shape', async () => {
  let observer: any;
  const unsubscribe = jest.fn();
  const api = new JourneyClient({
    scaffolder: {
      getTask: async () => ({ status: 'completed' }),
      streamLogs: () => ({
        subscribe(value: any) {
          observer = value;
          return { unsubscribe };
        },
      }),
    },
  } as any);
  const update = jest.fn();
  const stop = api.observe('task-1', update);
  const binding = 'a'.repeat(64);
  const receipts = [
    { phase: 'branch-created', binding, id: 'appclaim/create/sample-app' },
    { phase: 'content-written', binding, id: 'b'.repeat(64) },
    { phase: 'pr-created', binding, id: '1' },
  ];
  observer.next({
    type: 'completion',
    body: {
      message: 'Run completed with status: completed',
      output: {
        publisher: {
          phase: 'pr-created',
          receipts,
          deployment: 'unknown',
          pullRequestUrl:
            'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
        },
      },
    },
  });
  await Promise.resolve();
  expect(update).toHaveBeenLastCalledWith({
    status: 'pr-created',
    pullRequestUrl: 'https://digiorg.local/gitea/DigiOrg/app-config/pulls/1',
  });
  stop();
  expect(unsubscribe).toHaveBeenCalled();
  const invalid = jest.fn();
  const stopInvalid = api.observe('task-2', invalid);
  observer.next({
    type: 'completion',
    body: {
      message: 'Run completed with status: completed',
      output: {
        publisher: {
          phase: 'pr-created',
          receipts,
          deployment: 'unknown',
          // eslint-disable-next-line no-script-url -- hostile receipt fixture, never navigated
          pullRequestUrl: 'javascript:alert(1)',
        },
      },
    },
  });
  await Promise.resolve();
  expect(invalid).toHaveBeenLastCalledWith({ status: 'unverified' });
  stopInvalid();
});
