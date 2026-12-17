import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import type { PreparedChange } from './prepare';

/** Internal server dependency, NOT a Kubernetes/Gitea/Harbor wire protocol. */
export type InventoryQuery = {
  readonly binding: string;
  readonly scope: string;
  readonly location: string;
  readonly exact: readonly string[];
  readonly prefixes: readonly string[];
  readonly cursor: string | null;
};
export type InventoryPage = {
  outcome: 'ok' | 'unknown';
  location: string;
  cursor: string | null;
  binding: string;
  scope: string;
  revision: string;
  total: number;
  items: Array<{ id: string; keys: string[] }>;
  next: string | null;
  complete: boolean;
};
export type InventoryEvidence = {
  binding: string;
  revision: string;
  currency: 'authoritative';
  visibility: string[];
  exclusion: {
    binding: string;
    revision: string;
    scopes: string[];
    controlled: true;
  };
};
export type CollisionReader = {
  /** Synchronous current authoritative dependency state, not timestamp freshness.
   * A real adapter unable to establish this MUST be absent/fail closed. */
  current(binding: string, scopes: readonly string[]): InventoryEvidence;
  page(query: InventoryQuery, signal: AbortSignal): Promise<unknown>;
};
function denied(): never {
  throw new Error('AppClaim publisher collision evidence denied');
}
function text(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 4096;
}
export function collisionQueries(
  change: PreparedChange,
): readonly InventoryQuery[] {
  // Only immutable validated serialized bytes; NEVER reread filePath or task input.
  const manifest = parse(change.bytes);
  const app = manifest.spec.appName as string;
  const binding = createHash('sha256')
    .update(
      JSON.stringify({
        actor: change.actor,
        group: change.group,
        bytes: change.bytes,
        target: change.target,
      }),
    )
    .digest('hex');
  const cluster = 'digiorg-core-dev';
  const git = `${change.target.server}/${change.target.owner}/${change.target.repository}`;
  const query = (
    scope: string,
    location: string,
    exact: string[],
    prefixes: string[] = [],
  ): InventoryQuery =>
    Object.freeze({
      binding,
      scope,
      location,
      exact: Object.freeze(exact),
      prefixes: Object.freeze(prefixes),
      cursor: null,
    });
  const claims = [`appName:${app}`, `claim:app-claims/${app}`];
  const queries = [
    query(
      'claims',
      `${cluster}/platform.digiorg.io/v1alpha1/appclaims/all-namespaces`,
      claims,
    ),
    query(
      'applications',
      `${cluster}/platform.digiorg.io/v1alpha1/applications`,
      [...claims, `name:${app}`],
    ),
    query('namespaces', `${cluster}/v1/namespaces`, [`name:${app}`]),
    // These are ALL names in the exact new application namespace, not global
    // names: existing children are relevant even when their parent read is empty.
    query(
      'namespace-resources',
      `${cluster}/namespaces/${app}/all-kinds`,
      [],
      ['name:'],
    ),
    query('git-files', `${git}/tree/${change.target.base}`, [
      `path:${change.target.path}`,
    ]),
    query('git-branches', `${git}/branches`, [
      `branch:${change.target.branch}`,
    ]),
    query('git-prs', `${git}/pulls/all-states`, [
      `head:${change.target.branch}`,
      `path:${change.target.path}`,
    ]),
    query('git-repositories', `${change.target.server}/DigiOrg/repositories`, [
      `repository:DigiOrg/${app}`,
    ]),
    query('harbor-projects', 'https://digiorg.local/api/v2.0/projects', [
      `project:${app}`,
    ]),
    // All producer wrappers and cross-namespace jobs, including orphaned objects.
    // Prefix coverage is deliberately conservative; no hash/rendering engine.
    query(
      'producer-resources',
      `${cluster}/all-producer-kinds/all-scopes`,
      [`appName:${app}`],
      [`name:${app}-`],
    ),
    query(
      'routes',
      `${cluster}/ingresses/all-namespaces`,
      [],
      [`route:digiorg.local/apps/${app}/`],
    ),
    query(
      'registry',
      'digiorg.local/all-projects/repositories-and-robots',
      [`project:${app}`],
      [`repository:${app}/`, `robot:${app}/`],
    ),
    query(
      'ci',
      `${change.target.server}/all-repositories/actions`,
      [`repository:DigiOrg/${app}`],
      [`identifier:DigiOrg/${app}/`],
    ),
    query(
      'sonarqube',
      'digiorg-core-dev/sonarqube/projects-and-enrollment-jobs',
      [`project:digiorg:gitea:DigiOrg:${app}`],
      [`job:${app}-sonarqube-`],
    ),
    query('dashboards', 'digiorg-core-dev/grafana/all-folders', [
      `uid:app-dev-${app}`,
    ]),
  ];
  if (
    manifest.spec.messaging?.enabled &&
    manifest.spec.messaging.subjects?.length
  ) {
    queries.push(
      query(
        'messaging',
        `${cluster}/messaging/nats-account/all-streams-and-consumers`,
        (manifest.spec.messaging.subjects as string[]).map(s => `subject:${s}`),
        [`stream:${app}-messaging-`, `consumer:${app}-messaging-`],
      ),
    );
  }
  return Object.freeze(queries);
}
// Intersection of NATS token patterns: '*' matches one token and terminal '>'
// matches one or more. This checks identifiers only, not a second renderer.
function subjectsOverlap(a: string, b: string): boolean {
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] === '>' || right[i] === '>') return true;
    if (left[i] !== '*' && right[i] !== '*' && left[i] !== right[i])
      return false;
  }
  return left.length === right.length;
}
function matches(key: string, query: InventoryQuery): boolean {
  return (
    query.exact.includes(key) ||
    query.prefixes.some(prefix => key.startsWith(prefix)) ||
    (query.scope === 'messaging' &&
      key.startsWith('subject:') &&
      query.exact.some(
        expected =>
          expected.startsWith('subject:') &&
          subjectsOverlap(key.slice(8), expected.slice(8)),
      ))
  );
}
const keyKinds: Record<string, readonly string[]> = {
  claims: ['appName', 'claim'],
  applications: ['appName', 'claim', 'name'],
  namespaces: ['name'],
  'namespace-resources': ['name'],
  'git-files': ['path'],
  'git-branches': ['branch'],
  'git-prs': ['head', 'path'],
  'git-repositories': ['repository'],
  'harbor-projects': ['project'],
  'producer-resources': ['appName', 'name'],
  routes: ['route'],
  registry: ['project', 'repository', 'robot'],
  ci: ['repository', 'identifier'],
  sonarqube: ['project', 'job'],
  dashboards: ['uid'],
  messaging: ['stream', 'consumer', 'subject'],
};
function validKey(key: unknown, scope: string): key is string {
  if (!text(key)) return false;
  const colon = key.indexOf(':');
  const kind = key.slice(0, colon);
  const value = key.slice(colon + 1);
  if (
    colon < 1 ||
    !value ||
    /\s/.test(value) ||
    !keyKinds[scope]?.includes(kind)
  )
    return false;
  if (kind === 'subject') {
    const tokens = value.split('.');
    return tokens.every(
      (token, i) =>
        /^[A-Za-z0-9_-]+$/.test(token) ||
        token === '*' ||
        (token === '>' && i === tokens.length - 1),
    );
  }
  return true;
}
function state(
  reader: CollisionReader,
  binding: string,
  scopes: readonly string[],
): string {
  // Snapshot primitive values: the reader cannot mutate a retained object in place.
  const e = reader.current(binding, scopes);
  if (
    !e ||
    e.binding !== binding ||
    !text(e.revision) ||
    e.currency !== 'authoritative' ||
    !Array.isArray(e.visibility) ||
    e.visibility.length !== scopes.length ||
    new Set(e.visibility).size !== e.visibility.length ||
    scopes.some(s => !e.visibility.includes(s)) ||
    !e.exclusion ||
    e.exclusion.binding !== binding ||
    !text(e.exclusion.revision) ||
    e.exclusion.controlled !== true ||
    !Array.isArray(e.exclusion.scopes) ||
    scopes.some(s => !e.exclusion.scopes.includes(s))
  )
    denied();
  return JSON.stringify(e);
}
export async function checkCollisions(
  change: PreparedChange,
  reader: CollisionReader,
): Promise<() => void> {
  try {
    const queries = collisionQueries(change);
    const scopes = Object.freeze(queries.map(q => q.scope));
    const binding = queries[0].binding;
    const initial = state(reader, binding, scopes);
    const revision = JSON.parse(initial).revision;
    const assertCurrent = () => {
      if (state(reader, binding, scopes) !== initial) denied();
    };
    for (const query of queries) {
      const cursors = new Set<string>();
      const ids = new Set<string>();
      let cursor: string | null = null;
      let total: number | undefined;
      for (let pages = 0; ; pages += 1) {
        if (pages >= 64) denied();
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let raw: unknown;
        try {
          raw = await Promise.race([
            reader.page(Object.freeze({ ...query, cursor }), controller.signal),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new Error('inventory read budget'));
              }, 10000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        assertCurrent();
        const p = raw as InventoryPage;
        if (
          !p ||
          p.location !== query.location ||
          p.cursor !== cursor ||
          p.outcome !== 'ok' ||
          p.binding !== binding ||
          p.scope !== query.scope ||
          p.revision !== revision ||
          !Number.isSafeInteger(p.total) ||
          p.total < 0 ||
          p.total > 10000 ||
          !Array.isArray(p.items) ||
          p.items.length > 1000 ||
          typeof p.complete !== 'boolean' ||
          !(p.next === null || text(p.next))
        )
          denied();
        if (total !== undefined && total !== p.total) denied();
        total = p.total;
        for (const item of p.items) {
          if (
            !item ||
            !text(item.id) ||
            ids.has(item.id) ||
            !Array.isArray(item.keys) ||
            item.keys.length === 0 ||
            item.keys.some(k => !validKey(k, query.scope)) ||
            new Set(item.keys).size !== item.keys.length
          )
            denied();
          ids.add(item.id);
          if (item.keys.some(k => matches(k, query))) denied();
        }
        if (ids.size > total) denied();
        if (p.next === null) {
          if (!p.complete || ids.size !== total) denied();
          break;
        }
        if (p.complete || p.items.length === 0 || cursors.has(p.next)) denied();
        cursors.add(p.next);
        cursor = p.next;
      }
    }
    assertCurrent();
    // Called after ALL awaited writer preparation and authority work, immediately
    // before dispatch. Not a lease, transaction or cross-system atomic exclusion.
    return () => {
      try {
        assertCurrent();
      } catch {
        denied();
      }
    };
  } catch {
    // No raw inventory, credentials, private paths or adapter errors in task logs.
    return denied();
  }
}
