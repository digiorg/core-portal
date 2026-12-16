import { createHash } from 'node:crypto';
import type { PreparedChange } from './prepare';
import { ownershipIdentity } from './ownership';

export const PHASES = [
  'branch-created',
  'content-written',
  'pr-created',
] as const;
export type Phase = (typeof PHASES)[number];
export type PhaseReceipt = { phase: Phase; binding: string; id: string };
/** Trusted writer seam: prepare is non-writing; send performs exactly one phase.
 * A void response never proves success. Native dependencies remain default-off.
 */
export type PublisherWriter = {
  prepare(change: PreparedChange): Promise<{
    send(phase: Phase, receipts: readonly PhaseReceipt[]): Promise<unknown>;
  }>;
  verify(
    change: PreparedChange,
    receipts: readonly PhaseReceipt[],
  ): Promise<unknown>;
};
const ENDPOINT = 'https://digiorg.local/gitea/api/v1/repos/DigiOrg/app-config';
async function giteaRequest(
  transport: typeof fetch,
  token: string,
  path: string,
  method: 'GET' | 'POST' = 'GET',
  payload?: unknown,
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await transport(`${ENDPOINT}${path}`, {
      method,
      redirect: 'error',
      signal: controller.signal,
      headers: {
        Authorization: `token ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    if (response.status !== (method === 'POST' ? 201 : 200) || !response.body)
      throw new Error();
    const reader = response.body.getReader();
    if (
      path.includes('/files?') &&
      (response.headers.get('x-total-count') !== '1' ||
        response.headers.get('x-hasmore') !== 'false')
    ) {
      await reader.cancel();
      throw new Error();
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      let next = await reader.read();
      while (!next.done) {
        size += next.value.length;
        if (size > 65536) throw new Error();
        chunks.push(next.value);
        next = await reader.read();
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    clearTimeout(timer);
  }
}

// Fixed-target create-only transport; no adoption, cleanup or automatic retry.
export function createGiteaBranchTransport(
  token: string,
  transport: typeof fetch = fetch,
) {
  return {
    async prepare(input: PreparedChange) {
      const target = Object.freeze({ ...input.target });
      const change = Object.freeze({ ...input, target });
      const match =
        /^appclaim\/create\/([a-z](?:[a-z0-9-]{0,30}[a-z0-9])?)$/.exec(
          target.branch,
        );
      if (
        !token ||
        !match ||
        target.server !== 'https://digiorg.local/gitea' ||
        target.owner !== 'DigiOrg' ||
        target.repository !== 'app-config' ||
        target.base !== 'main' ||
        target.path !==
          `claims/digiorg-core-dev/app-claims/AppClaim/${match[1]}.yaml`
      )
        throw new Error('AppClaim publisher transport unavailable');
      let baseCommit: string;
      let repositoryId: number;
      try {
        const repository = await giteaRequest(transport, token, '');
        if (
          repository.full_name !== 'DigiOrg/app-config' ||
          !Number.isSafeInteger(repository.id) ||
          repository.id <= 0 ||
          repository.default_branch !== 'main'
        )
          throw new Error();
        const base = await giteaRequest(transport, token, '/branches/main');
        if (base.name !== 'main' || !/^[a-f0-9]{40}$/.test(base.commit?.id))
          throw new Error();
        baseCommit = base.commit.id;
        repositoryId = repository.id;
      } catch {
        throw new Error('AppClaim publisher transport unavailable');
      }
      const binding = receiptBinding(change);
      const bytes = change.bytes;
      let branchCommit: string | undefined;
      let contentCommit: string | undefined;
      const attempted = new Set<Phase>();
      return {
        async send(phase: Phase, receipts: readonly PhaseReceipt[]) {
          if (attempted.has(phase))
            throw new Error('AppClaim publisher phase replay denied');
          attempted.add(phase);
          if (
            !PHASES.includes(phase) ||
            (phase === 'branch-created' && receipts.length !== 0) ||
            (phase === 'content-written' &&
              (receipts.length !== 1 || !branchCommit)) ||
            (phase === 'pr-created' &&
              (receipts.length !== 2 || !contentCommit))
          )
            throw new Error('AppClaim publisher transport unavailable');
          if (phase !== 'branch-created')
            validateReceipt(receipts[0], 'branch-created', change);
          if (phase === 'pr-created')
            validateReceipt(receipts[1], 'content-written', change);
          try {
            const request = (
              path: string,
              method: 'GET' | 'POST',
              payload?: unknown,
            ) => giteaRequest(transport, token, path, method, payload);
            if (phase === 'pr-created') {
              const observedBase = await request('/branches/main', 'GET');
              if (
                observedBase.name !== 'main' ||
                observedBase.commit?.id !== baseCommit
              )
                throw new Error();
              const observedBranch = await request(
                `/branches/${encodeURIComponent(target.branch)}`,
                'GET',
              );
              if (
                observedBranch.name !== target.branch ||
                observedBranch.commit?.id !== contentCommit
              )
                throw new Error();
              const check = (pr: any) =>
                Number.isSafeInteger(pr.number) &&
                pr.number > 0 &&
                pr.state === 'open' &&
                pr.merged === false &&
                pr.html_url ===
                  `https://digiorg.local/gitea/DigiOrg/app-config/pulls/${pr.number}` &&
                pr.head?.repo_id === repositoryId &&
                pr.base?.repo_id === repositoryId &&
                pr.head?.repo?.id === repositoryId &&
                pr.base?.repo?.id === repositoryId &&
                pr.head?.ref === target.branch &&
                pr.head?.sha === contentCommit &&
                pr.head?.repo?.full_name === 'DigiOrg/app-config' &&
                pr.base?.repo?.full_name === 'DigiOrg/app-config' &&
                pr.base?.sha === branchCommit &&
                pr.base?.ref === target.base;
              const created = await request('/pulls', 'POST', {
                head: target.branch,
                base: target.base,
                title: `Create AppClaim ${target.branch}`,
              });
              if (!check(created)) throw new Error();
              const observed = await request(`/pulls/${created.number}`, 'GET');
              if (!check(observed) || observed.number !== created.number)
                throw new Error();
              const files = await request(
                `/pulls/${created.number}/files?limit=2&page=1`,
                'GET',
              );
              if (
                !Array.isArray(files) ||
                files.length !== 1 ||
                files[0]?.filename !== target.path ||
                files[0]?.status !== 'added'
              )
                throw new Error();
              return { phase, binding, id: String(created.number) };
            }
            if (phase === 'content-written') {
              const observedBranch = await request(
                `/branches/${encodeURIComponent(target.branch)}`,
                'GET',
              );
              if (
                observedBranch.name !== target.branch ||
                observedBranch.commit?.id !== branchCommit
              )
                throw new Error();
              const path = `/contents/${target.path
                .split('/')
                .map(encodeURIComponent)
                .join('/')}`;
              const created = await request(path, 'POST', {
                branch: target.branch,
                content: Buffer.from(bytes).toString('base64'),
                message: `Create AppClaim ${target.branch}`,
              });
              if (
                created.content?.path !== target.path ||
                created.content?.type !== 'file' ||
                !Array.isArray(created.commit?.parents) ||
                created.commit.parents.length !== 1 ||
                created.commit.parents[0]?.sha !== branchCommit ||
                !/^[a-f0-9]{40}$/i.test(created.commit?.sha)
              )
                throw new Error();
              const observed = await request(
                `${path}?ref=${encodeURIComponent(created.commit.sha)}`,
                'GET',
              );
              if (
                observed.path !== target.path ||
                observed.type !== 'file' ||
                observed.encoding !== 'base64' ||
                typeof observed.content !== 'string' ||
                observed.content !== Buffer.from(bytes).toString('base64')
              )
                throw new Error();
              contentCommit = created.commit.sha;
              return {
                phase,
                binding,
                id: createHash('sha256').update(bytes).digest('hex'),
              };
            }
            const base = await request(
              `/branches/${encodeURIComponent(target.base)}`,
              'GET',
            );
            if (base.name !== target.base || base.commit?.id !== baseCommit)
              throw new Error();
            const commit = base.commit.id;
            const body = await request('/branches', 'POST', {
              new_branch_name: target.branch,
              old_ref_name: commit,
            });
            if (body.name !== target.branch || body.commit?.id !== commit)
              throw new Error();
            const observed = await request(
              `/branches/${encodeURIComponent(target.branch)}`,
              'GET',
            );
            if (
              observed.name !== target.branch ||
              observed.commit?.id !== commit
            )
              throw new Error();
            branchCommit = commit;
            return { phase, binding, id: target.branch };
          } catch {
            throw new Error('AppClaim publisher phase outcome uncertain');
          }
        },
      };
    },
    async verify(change: PreparedChange, receipts: readonly PhaseReceipt[]) {
      await this.prepare(change);
      if (receipts.length !== 3)
        throw new Error('AppClaim publisher verification denied');
      PHASES.forEach((phase, i) => validateReceipt(receipts[i], phase, change));
      const target = change.target;
      try {
        const get = (path: string) => giteaRequest(transport, token, path);
        const repository = await get('');
        const base = await get('/branches/main');
        const branch = await get(
          `/branches/${encodeURIComponent(target.branch)}`,
        );
        const pr = await get(`/pulls/${receipts[2].id}`);
        const sha = branch.commit?.id;
        if (
          branch.name !== target.branch ||
          !/^[a-f0-9]{40}$/i.test(sha) ||
          String(pr.number) !== receipts[2].id ||
          pr.state !== 'open' ||
          pr.merged !== false ||
          pr.head?.repo_id !== repository.id ||
          pr.base?.repo_id !== repository.id ||
          pr.head?.repo?.id !== repository.id ||
          pr.base?.repo?.id !== repository.id ||
          base.name !== 'main' ||
          pr.base?.sha !== base.commit?.id ||
          pr.head?.ref !== target.branch ||
          pr.head?.sha !== sha ||
          pr.head?.repo?.full_name !== 'DigiOrg/app-config' ||
          pr.base?.repo?.full_name !== 'DigiOrg/app-config' ||
          pr.html_url !==
            `https://digiorg.local/gitea/DigiOrg/app-config/pulls/${receipts[2].id}` ||
          pr.base?.ref !== target.base
        )
          throw new Error();
        const path = target.path.split('/').map(encodeURIComponent).join('/');
        const content = await get(
          `/contents/${path}?ref=${encodeURIComponent(sha)}`,
        );
        if (
          content.path !== target.path ||
          content.type !== 'file' ||
          content.encoding !== 'base64' ||
          typeof content.content !== 'string' ||
          content.content !== Buffer.from(change.bytes).toString('base64')
        )
          throw new Error();
        const files = await get(
          `/pulls/${receipts[2].id}/files?limit=2&page=1`,
        );
        if (
          !Array.isArray(files) ||
          files.length !== 1 ||
          files[0]?.filename !== target.path ||
          files[0]?.status !== 'added'
        )
          throw new Error();
        return { outcome: 'verified', receipts };
      } catch {
        throw new Error('AppClaim publisher verification denied');
      }
    },
  };
}

export function receiptBinding(change: PreparedChange): string {
  return createHash('sha256')
    .update(ownershipIdentity(change).intent)
    .digest('hex');
}
export function validateReceipt(
  value: unknown,
  phase: Phase,
  change: PreparedChange,
): PhaseReceipt {
  const r = value as PhaseReceipt;
  const content = createHash('sha256').update(change.bytes).digest('hex');
  if (
    !r ||
    typeof r !== 'object' ||
    Array.isArray(r) ||
    Object.keys(r).sort().join(',') !== 'binding,id,phase' ||
    r.phase !== phase ||
    r.binding !== receiptBinding(change) ||
    typeof r.id !== 'string' ||
    (phase === 'branch-created' && r.id !== change.target.branch) ||
    (phase === 'content-written' && r.id !== content) ||
    (phase === 'pr-created' && !/^[1-9][0-9]{0,15}$/.test(r.id))
  )
    throw new Error('AppClaim publisher receipt denied; outcome uncertain');
  return Object.freeze({ phase: r.phase, binding: r.binding, id: r.id });
}
export function completedReceipts(
  value: string | null,
  change: PreparedChange,
): PhaseReceipt[] {
  const receipts: unknown = JSON.parse(value ?? 'null');
  if (!Array.isArray(receipts) || receipts.length !== PHASES.length)
    throw new Error('AppClaim publisher completed receipts denied');
  return PHASES.map((phase, i) => validateReceipt(receipts[i], phase, change));
}
export function validateVerification(
  value: unknown,
  receipts: readonly PhaseReceipt[],
): void {
  const result = value as { outcome: string; receipts: unknown };
  if (
    !result ||
    typeof result !== 'object' ||
    Array.isArray(result) ||
    Object.keys(result).sort().join(',') !== 'outcome,receipts' ||
    result.outcome !== 'verified' ||
    JSON.stringify(result.receipts) !== JSON.stringify(receipts)
  )
    throw new Error('AppClaim publisher completed result verification denied');
}
