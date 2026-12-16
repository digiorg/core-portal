import {
  createGiteaBranchTransport,
  PHASES,
  type PhaseReceipt,
} from './phases';
import { fixtureChange, giteaFixture } from './fixtures/gitea.fixture';

test.each(
  PHASES.flatMap(phase =>
    [409, 422, 401, 403, 302, 'lost', 'malformed'].map(
      fault => [phase, fault] as const,
    ),
  ),
)(
  'never adopts, retries or continues after %s mutation failure %s',
  async (phase, fault) => {
    const fixture = await giteaFixture();
    try {
      const prepared = await createGiteaBranchTransport(
        'fixture-token',
        fixture.transport,
      ).prepare(fixtureChange());
      const receipts: PhaseReceipt[] = [];
      for (const previous of PHASES.slice(0, PHASES.indexOf(phase)))
        receipts.push(
          (await prepared.send(previous, receipts)) as PhaseReceipt,
        );
      if (typeof fault === 'number')
        fixture.state.status = m => (m === 'POST' ? fault : undefined);
      else if (fault === 'lost') fixture.state.lost = true;
      else fixture.state.mutate = (m, _p, v) => (m === 'POST' ? null : v);
      const before = fixture.calls.filter(c => c.method === 'POST').length;
      await expect(prepared.send(phase, receipts)).rejects.toThrow(
        'outcome uncertain',
      );
      await expect(prepared.send(phase, receipts)).rejects.toThrow();
      expect(fixture.calls.filter(c => c.method === 'POST')).toHaveLength(
        before + 1,
      );
      expect(
        fixture.calls.every(c => c.method === 'GET' || c.method === 'POST'),
      ).toBe(true);
    } finally {
      await fixture.close();
    }
  },
);

test.each(['server', 'owner', 'repository', 'base', 'branch', 'path'] as const)(
  'rejects wrong fixed target %s before network',
  async field => {
    const change = fixtureChange();
    change.target[field] = 'other';
    const transport = jest.fn();
    await expect(
      createGiteaBranchTransport('fixture-token', transport).prepare(change),
    ).rejects.toThrow('unavailable');
    expect(transport).not.toHaveBeenCalled();
  },
);

test('rejects an empty credential before network', async () => {
  const transport = jest.fn();
  await expect(
    createGiteaBranchTransport('', transport).prepare(fixtureChange()),
  ).rejects.toThrow('unavailable');
  expect(transport).not.toHaveBeenCalled();
});

test('bounds body-read timeout and redacts private transport errors', async () => {
  jest.useFakeTimers();
  let received: RequestInit | undefined;
  const transport = jest.fn(async (_input, init: RequestInit | undefined) => {
    received = init;
    return new Response(
      new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () =>
            controller.error(new Error('private-fixture-token')),
          );
        },
      }),
    );
  });
  try {
    const result = createGiteaBranchTransport(
      'fixture-token',
      transport,
    ).prepare(fixtureChange());
    const assertion = result.catch(error => error);
    await jest.advanceTimersByTimeAsync(10000);
    expect(await assertion).toEqual(
      new Error('AppClaim publisher transport unavailable'),
    );
    expect(received?.redirect).toBe('error');
    expect(received?.signal?.aborted).toBe(true);
    expect(transport).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test.each(['invalid-json', 'oversized-body'])(
  'bounded preparation rejects %s without exposing response content',
  async mode => {
    const transport = jest.fn(
      async () =>
        new Response(
          mode === 'invalid-json'
            ? 'private-secret'
            : JSON.stringify({ secret: 'private'.repeat(10000) }),
        ),
    );
    await expect(
      createGiteaBranchTransport('fixture-token', transport).prepare(
        fixtureChange(),
      ),
    ).rejects.toThrow('transport unavailable');
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

test.each(['binding', 'id', 'extra'])(
  'a malformed prior receipt cannot dispatch content: %s',
  async field => {
    const fixture = await giteaFixture();
    try {
      const prepared = await createGiteaBranchTransport(
        'fixture-token',
        fixture.transport,
      ).prepare(fixtureChange());
      const branch = (await prepared.send(
        'branch-created',
        [],
      )) as PhaseReceipt;
      const count = fixture.calls.length;
      await expect(
        prepared.send('content-written', [{ ...branch, [field]: 'other' }]),
      ).rejects.toThrow();
      expect(fixture.calls).toHaveLength(count);
    } finally {
      await fixture.close();
    }
  },
);
