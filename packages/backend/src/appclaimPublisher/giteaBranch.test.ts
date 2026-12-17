import { createGiteaBranchTransport, receiptBinding } from './phases';
import { baseSha, fixtureChange, giteaFixture } from './fixtures/gitea.fixture';

test('creates the fixed branch with a Gitea v1 request and bound receipt', async () => {
  const change = fixtureChange();
  const fixture = await giteaFixture(change);
  try {
    const writer = createGiteaBranchTransport(
      'fixture-token',
      fixture.transport,
    );
    const prepared = await writer.prepare(change);
    expect(fixture.calls.every(c => c.method === 'GET')).toBe(true);
    const receipt = await prepared.send('branch-created', []);
    expect(receipt).toEqual({
      phase: 'branch-created',
      binding: receiptBinding(change),
      id: change.target.branch,
    });
    const mutations = fixture.calls.filter(c => c.method === 'POST');
    expect(mutations).toEqual([
      {
        path: '/gitea/api/v1/repos/DigiOrg/app-config/branches',
        method: 'POST',
        auth: 'token fixture-token',
        body: { new_branch_name: change.target.branch, old_ref_name: baseSha },
      },
    ]);
    const another = await writer.prepare(change);
    fixture.state.mutate = (m, p, v) =>
      m === 'GET' && p.includes('/branches/') && !p.endsWith('/main')
        ? { ...v, commit: { id: 'f'.repeat(40) } }
        : v;
    await expect(another.send('branch-created', [])).rejects.toThrow(
      'outcome uncertain',
    );
  } finally {
    await fixture.close();
  }
});
