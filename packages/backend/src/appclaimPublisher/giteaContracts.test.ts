import assert from 'node:assert/strict';
import { createGiteaBranchTransport, type PhaseReceipt } from './phases';
import { baseSha, fixtureChange, giteaFixture } from './fixtures/gitea.fixture';

test.each([
  'content-parent',
  'content-type',
  'pr-link',
  'pr-repo-id',
  'pr-merged',
  'file-total',
  'file-more',
])(
  'refuses a semantically mismatched successful phase response: %s',
  async mutation => {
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
      fixture.state.mutate = (m, p, v) => {
        if (m === 'POST' && p.includes('/contents/')) {
          if (mutation === 'content-parent')
            return {
              ...v,
              commit: { ...v.commit, parents: [{ sha: 'f'.repeat(40) }] },
            };
          if (mutation === 'content-type')
            return { ...v, content: { ...v.content, type: 'symlink' } };
        }
        if (p === '/pulls' && mutation === 'pr-link')
          return { ...v, html_url: 'https://other.invalid/pulls/42' };
        if (p === '/pulls' && mutation === 'pr-repo-id')
          return { ...v, head: { ...v.head, repo_id: 8 } };
        if (p === '/pulls' && mutation === 'pr-merged')
          return { ...v, merged: true };
        return v;
      };
      if (mutation.startsWith('content-')) {
        await assert.rejects(
          prepared.send('content-written', [branch]),
          /outcome uncertain/,
        );
      } else {
        const content = (await prepared.send('content-written', [
          branch,
        ])) as PhaseReceipt;
        if (mutation === 'file-total')
          fixture.state.headers['x-total-count'] = '2';
        if (mutation === 'file-more')
          fixture.state.headers['x-hasmore'] = 'true';
        await assert.rejects(
          prepared.send('pr-created', [branch, content]),
          /outcome uncertain/,
        );
      }
      expect(baseSha).not.toBe('f'.repeat(40));
    } finally {
      await fixture.close();
    }
  },
);

test.each(['path', 'bytes', 'encoding', 'symlink', 'noncanonical-base64'])(
  'content readback is exact, not a permissive success: %s',
  async mutation => {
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
      fixture.state.mutate = (m, p, v) => {
        if (m !== 'GET' || !p.includes('/contents/')) return v;
        if (mutation === 'path') return { ...v, path: 'other' };
        if (mutation === 'encoding') return { ...v, encoding: 'utf8' };
        if (mutation === 'symlink') return { ...v, type: 'symlink' };
        return {
          ...v,
          content:
            mutation === 'bytes'
              ? Buffer.from('other').toString('base64')
              : `${v.content}!`,
        };
      };
      await expect(prepared.send('content-written', [branch])).rejects.toThrow(
        'outcome uncertain',
      );
      expect(fixture.calls.filter(c => c.method === 'POST')).toHaveLength(2);
    } finally {
      await fixture.close();
    }
  },
);
