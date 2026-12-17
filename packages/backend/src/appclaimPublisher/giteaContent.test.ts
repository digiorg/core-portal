import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createGiteaBranchTransport,
  receiptBinding,
  type PhaseReceipt,
} from './phases';
import { fixtureChange, giteaFixture } from './fixtures/gitea.fixture';

test.each(['valid', 'wrong-head-repo', 'wrong-base-repo', 'extra-file'])(
  'creates immutable content and rejects mismatched PR scope: %s',
  async mode => {
    const change = fixtureChange();
    const fixture = await giteaFixture(change);
    try {
      const writer = createGiteaBranchTransport(
        'fixture-token',
        fixture.transport,
      );
      const prepared = await writer.prepare(change);
      const branch = (await prepared.send(
        'branch-created',
        [],
      )) as PhaseReceipt;
      const content = (await prepared.send('content-written', [
        branch,
      ])) as PhaseReceipt;
      expect(content).toEqual({
        phase: 'content-written',
        binding: receiptBinding(change),
        id: createHash('sha256').update(change.bytes).digest('hex'),
      });
      const writes = fixture.calls.filter(c => c.method === 'POST');
      expect(writes).toHaveLength(2);
      expect(writes[1].path).toBe(
        `/gitea/api/v1/repos/DigiOrg/app-config/contents/${change.target.path}`,
      );
      expect(writes[1].body).toMatchObject({
        branch: change.target.branch,
        content: Buffer.from(change.bytes).toString('base64'),
      });
      fixture.state.mutate = (_m, p, v) => {
        if (
          p.startsWith('/pulls') &&
          !p.includes('/files') &&
          mode.startsWith('wrong-')
        ) {
          const side = mode === 'wrong-head-repo' ? 'head' : 'base';
          return {
            ...v,
            [side]: {
              ...v[side],
              repo: { ...v[side].repo, full_name: 'Other/app-config' },
            },
          };
        }
        if (p.includes('/files') && mode === 'extra-file')
          return [...v, { filename: 'unrelated.yaml', status: 'added' }];
        return v;
      };
      if (mode !== 'valid') {
        await assert.rejects(
          prepared.send('pr-created', [branch, content]),
          /outcome uncertain/,
        );
        return;
      }
      const pr = (await prepared.send('pr-created', [
        branch,
        content,
      ])) as PhaseReceipt;
      expect(pr).toEqual({
        phase: 'pr-created',
        binding: receiptBinding(change),
        id: '42',
      });
      expect(
        fixture.calls.filter(
          c => c.method === 'POST' && c.path.endsWith('/pulls'),
        ),
      ).toHaveLength(1);
      const receipts = [branch, content, pr];
      const count = fixture.calls.length;
      await expect(writer.verify(change, receipts)).resolves.toEqual({
        outcome: 'verified',
        receipts,
      });
      expect(fixture.calls.slice(count).every(c => c.method === 'GET')).toBe(
        true,
      );
      expect(
        fixture.calls.slice(count).some(c => c.path.endsWith('/pulls/42')),
      ).toBe(true);
      fixture.state.bytes = 'wrong\n';
      await expect(writer.verify(change, receipts)).rejects.toThrow(
        'verification denied',
      );
    } finally {
      await fixture.close();
    }
  },
);
