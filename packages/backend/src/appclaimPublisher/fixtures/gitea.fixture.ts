// Test-only REST-v1 contract server; NOT a real Gitea/authoritative inventory.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PreparedChange } from '../prepare';

export const baseSha = '0123456789012345678901234567890123456789';
export const contentSha = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
export const fixtureChange = (): PreparedChange => ({
  actor: 'user:default/alice',
  group: 'group:default/team',
  filePath: 'never-read',
  bytes: 'claim\n',
  target: {
    server: 'https://digiorg.local/gitea',
    owner: 'DigiOrg',
    repository: 'app-config',
    base: 'main',
    branch: 'appclaim/create/demo',
    path: 'claims/digiorg-core-dev/app-claims/AppClaim/demo.yaml',
  },
});
export async function giteaFixture(change = fixtureChange()) {
  const calls: Array<{
    method: string;
    path: string;
    body: any;
    auth?: string;
  }> = [];
  let content = false;
  const state = {
    bytes: change.bytes,
    mutate: (_method: string, _path: string, value: any): any => value,
    status: (_method: string, _path: string): number | undefined => undefined,
    headers: {} as Record<string, string>,
    lost: false,
  };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = req.method!;
    const pathname = req.url!;
    calls.push({
      method,
      path: pathname,
      body: body ? JSON.parse(body) : undefined,
      auth: req.headers.authorization,
    });
    let value: any;
    const suffix = pathname.replace(
      '/gitea/api/v1/repos/DigiOrg/app-config',
      '',
    );
    if (!suffix)
      value = {
        id: 7,
        full_name: 'DigiOrg/app-config',
        default_branch: 'main',
        html_url: 'https://digiorg.local/gitea/DigiOrg/app-config',
      };
    else if (suffix === '/branches/main')
      value = { name: 'main', commit: { id: baseSha } };
    else if (suffix.startsWith('/branches'))
      value = {
        name: change.target.branch,
        commit: { id: content ? contentSha : baseSha },
      };
    else if (suffix.startsWith('/contents/')) {
      if (method === 'POST') {
        content = true;
        state.bytes = Buffer.from(JSON.parse(body).content, 'base64').toString(
          'utf8',
        );
      }
      value =
        method === 'POST'
          ? {
              content: { path: change.target.path, type: 'file' },
              commit: { sha: contentSha, parents: [{ sha: baseSha }] },
            }
          : {
              path: change.target.path,
              type: 'file',
              encoding: 'base64',
              content: Buffer.from(state.bytes).toString('base64'),
            };
    } else if (suffix.startsWith('/pulls/42/files')) {
      value = [{ filename: change.target.path, status: 'added' }];
      res.setHeader('x-total-count', '1');
      res.setHeader('x-hasmore', 'false');
    } else if (suffix.startsWith('/pulls'))
      value = {
        number: 42,
        state: 'open',
        merged: false,
        html_url: 'https://digiorg.local/gitea/DigiOrg/app-config/pulls/42',
        head: {
          ref: change.target.branch,
          sha: contentSha,
          repo_id: 7,
          repo: { id: 7, full_name: 'DigiOrg/app-config' },
        },
        base: {
          ref: 'main',
          sha: baseSha,
          repo_id: 7,
          repo: { id: 7, full_name: 'DigiOrg/app-config' },
        },
      };
    const result = state.mutate(method, suffix, value);
    if (state.lost && method === 'POST') {
      req.socket.destroy();
      return;
    }
    res.writeHead(
      state.status(method, suffix) ?? (method === 'POST' ? 201 : 200),
      { 'content-type': 'application/json', ...state.headers },
    );
    res.end(JSON.stringify(result));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const realFetch = global.fetch;
  const transport: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    if (
      url.origin !== 'https://digiorg.local' ||
      !url.pathname.startsWith('/gitea/api/v1/repos/DigiOrg/app-config')
    )
      throw new Error('test target escaped');
    return realFetch(
      `http://127.0.0.1:${port}${url.pathname}${url.search}`,
      init,
    );
  };
  return {
    calls,
    state,
    transport,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(e => (e ? reject(e) : resolve())),
      ),
  };
}
