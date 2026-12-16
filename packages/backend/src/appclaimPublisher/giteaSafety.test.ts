import { createGiteaBranchTransport, type PhaseReceipt } from './phases';
import { fixtureChange, giteaFixture } from './fixtures/gitea.fixture';

test('prepare captures validated repository and base without mutation before dispatch', async () => {
  const fixture = await giteaFixture();
  try {
    const writer = createGiteaBranchTransport(
      'fixture-token',
      fixture.transport,
    );
    await writer.prepare(fixtureChange());
    expect(fixture.calls.map(c => c.method)).toEqual(['GET', 'GET']);
    expect(fixture.calls[0].path).toBe(
      '/gitea/api/v1/repos/DigiOrg/app-config',
    );
    fixture.state.mutate = (_m, p, v) =>
      p === '' ? { ...v, full_name: 'Other/app-config' } : v;
    await expect(writer.prepare(fixtureChange())).rejects.toThrow(
      'unavailable',
    );
    expect(fixture.calls.every(c => c.method === 'GET')).toBe(true);
  } finally {
    await fixture.close();
  }
});

test('a prepared phase cannot be replayed after an attempted write', async () => {
  const fixture = await giteaFixture();
  try {
    const prepared = await createGiteaBranchTransport(
      'fixture-token',
      fixture.transport,
    ).prepare(fixtureChange());
    await prepared.send('branch-created', []);
    const before = fixture.calls.length;
    await expect(prepared.send('branch-created', [])).rejects.toThrow();
    expect(fixture.calls).toHaveLength(before);
  } finally {
    await fixture.close();
  }
});

test.each([
  'head-repo',
  'base-repo',
  'extra-file',
  'wrong-link',
  'closed',
  'wrong-head',
  'wrong-base',
  'merged',
  'repo-id',
  'base-sha',
  'symlink',
])(
  'completed verification rejects changed PR identity/diff: %s',
  async mutation => {
    const change = fixtureChange();
    const fixture = await giteaFixture(change);
    try {
      const writer = createGiteaBranchTransport(
        'fixture-token',
        fixture.transport,
      );
      const prepared = await writer.prepare(change);
      const receipts: PhaseReceipt[] = [];
      for (const phase of [
        'branch-created',
        'content-written',
        'pr-created',
      ] as const)
        receipts.push((await prepared.send(phase, receipts)) as PhaseReceipt);
      await expect(writer.verify(change, receipts)).resolves.toMatchObject({
        outcome: 'verified',
      });
      fixture.state.mutate = (_m, p, v) => {
        if (p.includes('/files') && mutation === 'extra-file')
          return [...v, { filename: 'foreign', status: 'added' }];
        if (p.startsWith('/contents/') && mutation === 'symlink')
          return { ...v, type: 'symlink' };
        if (!p.startsWith('/pulls') || p.includes('/files')) return v;
        if (mutation === 'merged') return { ...v, merged: true };
        if (mutation === 'repo-id')
          return { ...v, head: { ...v.head, repo_id: 8 } };
        if (mutation === 'base-sha')
          return { ...v, base: { ...v.base, sha: 'f'.repeat(40) } };
        if (mutation === 'symlink') return v;
        if (mutation === 'wrong-link')
          return { ...v, html_url: 'https://other.invalid/pulls/42' };
        if (mutation === 'closed') return { ...v, state: 'closed' };
        if (mutation === 'extra-file') return v;
        const side =
          mutation.startsWith('base') || mutation === 'wrong-base'
            ? 'base'
            : 'head';
        return {
          ...v,
          [side]: {
            ...v[side],
            ...(mutation.endsWith('repo')
              ? { repo: { ...v[side].repo, full_name: 'Other/app-config' } }
              : { ref: 'other' }),
          },
        };
      };
      await expect(writer.verify(change, receipts)).rejects.toThrow(
        'verification denied',
      );
      expect(fixture.calls.filter(c => c.method === 'POST')).toHaveLength(3);
    } finally {
      await fixture.close();
    }
  },
);

test('prepared payload and receipt binding never reread mutable caller data or workspace', async () => {
  const change = fixtureChange();
  const fixture = await giteaFixture();
  try {
    const writer = createGiteaBranchTransport(
      'fixture-token',
      fixture.transport,
    );
    const prepared = await writer.prepare(change);
    change.bytes = 'tampered';
    change.target.branch = 'other';
    change.filePath = '/does-not-exist';
    const branch = (await prepared.send('branch-created', [])) as PhaseReceipt;
    await expect(
      prepared.send('content-written', [branch]),
    ).resolves.toMatchObject({ phase: 'content-written' });
    expect(fixture.state.bytes).toBe('claim\n');
  } finally {
    await fixture.close();
  }
});

test('PR dispatch refuses a base revision moved since prepare before creating the PR', async () => {
  const fixture = await giteaFixture();
  try {
    const prepared = await createGiteaBranchTransport(
      'fixture-token',
      fixture.transport,
    ).prepare(fixtureChange());
    const branch = (await prepared.send('branch-created', [])) as PhaseReceipt;
    const content = (await prepared.send('content-written', [
      branch,
    ])) as PhaseReceipt;
    fixture.state.mutate = (_m, p, v) =>
      p === '/branches/main' ? { ...v, commit: { id: 'f'.repeat(40) } } : v;
    await expect(
      prepared.send('pr-created', [branch, content]),
    ).rejects.toThrow('outcome uncertain');
    expect(fixture.calls.filter(c => c.method === 'POST')).toHaveLength(2);
  } finally {
    await fixture.close();
  }
});
