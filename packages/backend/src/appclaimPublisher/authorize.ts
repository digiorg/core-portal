import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type {
  AuthService,
  BackstageCredentials,
} from '@backstage/backend-plugin-api';
import type { Config } from '@backstage/config';
import { parseDocument } from 'yaml';

export const publisherOriginClaim =
  'https://digiorg.io/appclaim/publisher-origin';
const deny = (): never => {
  throw new Error('AppClaim publisher authorization denied');
};
const record = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const live = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v * 1000 > Date.now();
const ref = (v: unknown, kind: string): v is string =>
  text(v) &&
  new RegExp(`^${kind}:[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_.-]*$`).test(v);

/** Read only the SAME token accepted by public AuthService. Never inspect credentials internals. */
async function evaluatePublisher(
  auth: AuthService,
  config: Config,
  raw: unknown,
  initiator: BackstageCredentials,
  requireTeam: boolean,
) {
  try {
    if (!text(raw)) return deny();
    const credentials = await auth.authenticate(raw, {
      allowLimitedAccess: false,
    });
    if (!auth.isPrincipal(credentials, 'user')) return deny();
    const parts = raw.split('.');
    if (parts.length !== 3) return deny();
    const header = JSON.parse(
      Buffer.from(parts[0], 'base64url').toString('utf8'),
    );
    const claims = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    );
    if (
      header.typ !== 'vnd.backstage.user' ||
      claims.iss !== config.getString('appclaimPublisher.backstageIssuer') ||
      claims.aud !== 'backstage' ||
      !live(claims.exp)
    )
      return deny();
    const origin = claims[publisherOriginClaim];
    if (
      !record(origin) ||
      !text(origin.issuer) ||
      !text(origin.subject) ||
      !live(origin.expiresAt)
    )
      return deny();
    const owner = credentials.principal.userEntityRef;
    if (
      !ref(owner, 'user') ||
      claims.sub !== owner ||
      !auth.isPrincipal(initiator, 'user') ||
      initiator.principal.userEntityRef !== owner
    )
      return deny();
    const expiry = new Date(initiator.expiresAt ?? NaN).getTime();
    if (!Number.isFinite(expiry) || expiry <= Date.now()) return deny();
    // Operator-owned file replaced atomically by the operator. No cache, Catalog
    // marker or lease is invented; this proves only the bytes read at this check.
    const mappingFile = config.getString('appclaimPublisher.mappingFile');
    if (!isAbsolute(mappingFile)) return deny();
    const policyBytes = await readFile(mappingFile, 'utf8');
    const policy = JSON.parse(policyBytes);
    // JSON.parse alone silently keeps the last duplicate key. An S2 team
    // decision must not choose one of two operator values implicitly.
    if (
      requireTeam &&
      parseDocument(policyBytes, { uniqueKeys: true, strict: true }).errors
        .length
    )
      return deny();
    if (
      !record(policy) ||
      policy.version !== 1 ||
      !Array.isArray(policy.bindings)
    )
      return deny();
    const seen = new Set<string>();
    for (const b of policy.bindings) {
      if (
        !record(b) ||
        !text(b.issuer) ||
        !text(b.subject) ||
        !ref(b.userRef, 'user') ||
        !Array.isArray(b.groups) ||
        b.groups.length === 0 ||
        !b.groups.every((g: unknown) => ref(g, 'group')) ||
        new Set(b.groups).size !== b.groups.length
      )
        return deny();
      const id = JSON.stringify([b.issuer, b.subject]);
      if (seen.has(id)) return deny();
      seen.add(id);
    }
    const binding = policy.bindings.find(
      (b: any) =>
        b.issuer === origin.issuer &&
        b.subject === origin.subject &&
        b.userRef === owner,
    );
    if (!binding) return deny();
    // Recheck after the asynchronous policy read; it must not extend lifetimes.
    if (!live(claims.exp) || !live(origin.expiresAt) || expiry <= Date.now())
      return deny();
    return { owner, binding, policy };
  } catch {
    // Do not leak tokens, source bytes, file paths or verifier errors to task logs.
    return deny();
  }
}

function mappedTeam(policy: Record<string, any>, group: string): string {
  if (!record(policy.teams) || !Object.hasOwn(policy.teams, group))
    return deny();
  const team = policy.teams[group];
  if (
    !text(team) ||
    !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(team) ||
    team.length > 63
  )
    return deny();
  return team;
}

export async function authorizePublisher(
  auth: AuthService,
  config: Config,
  raw: unknown,
  initiator: BackstageCredentials,
  group: string,
  requireTeam = false,
): Promise<{ owner: string; group: string; team?: string }> {
  const { owner, binding, policy } = await evaluatePublisher(
    auth,
    config,
    raw,
    initiator,
    requireTeam,
  );
  if (!ref(group, 'group') || !binding.groups.includes(group)) return deny();
  return requireTeam
    ? { owner, group, team: mappedTeam(policy, group) }
    : { owner, group };
}

export async function publisherGroups(
  auth: AuthService,
  config: Config,
  raw: unknown,
  initiator: BackstageCredentials,
): Promise<Array<{ ref: string; team: string }>> {
  const { binding, policy } = await evaluatePublisher(
    auth,
    config,
    raw,
    initiator,
    true,
  );
  if (!record(policy.teams)) return deny();
  for (const group of Object.keys(policy.teams)) {
    if (!ref(group, 'group')) return deny();
    mappedTeam(policy, group);
  }
  for (const entry of policy.bindings) {
    for (const group of entry.groups) mappedTeam(policy, group);
  }
  return binding.groups.map((group: string) => ({
    ref: group,
    team: mappedTeam(policy, group),
  }));
}
