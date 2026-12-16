# AppClaim publisher — S6 source adapters, activation withheld

The backend registers this module, but `appclaimPublisher.enabled` defaults to
false. S6 supplies a fixed-target Gitea writer and versioned ownership schema in
the existing Scaffolder plugin database. **No live credential, authoritative
collision reader, migration execution or activation is installed.** Enabled alone
still fails closed. Earlier local-stage descriptions below are historical;
the following S6 section supersedes their missing-adapter/storage statements.

## S6 native dependency wiring and transport (component verified only)

The shipping module consumes public `coreServices.database` and a backend-only
`publisherCollisionReaderExtensionPoint` (`setReader`, zero or one provider).
No provider is shipped. A provider must prove the unchanged ALL-scope contract:
complete private visibility, synchronous authoritative current revision and
controlled external-writer exclusion. Catalog, ordinary paginated inventories
and an empty list are not that proof. The next integration decision is the
source/permission/exclusion mechanism that can actually satisfy this existing
reader contract; grants or a global service are not authorized by this increment.

Only when enabled, a reader exists, and exactly one `integrations.gitea` entry
matches host `digiorg.local`, exact base URL `https://digiorg.local/gitea` and a
nonempty server token, may the module acquire the plugin DB client. A migration
skip setting, DB/schema failure or missing prerequisite leaves the action
unavailable without disrupting legacy Scaffolder. Disabled/missing-reader/missing-
credential paths do not acquire a DB, migrate, or contact the target. No new
frontend configuration is introduced. Existing publisher config stays private.

`initializeOwnershipStore` uses Knex's versioned migration source and separate
`appclaim_publisher_migrations` ledger inside the existing plugin database.
`001_ownership` creates only the publisher table; repeated initialization retains
rows. There is no production `createLocalSchema`, down/drop/delete, TTL or takeover
path. SQLite fixtures cover fresh/repeated initialization, file reopen, an
incompatible schema and stale-owner CAS denial. They do NOT establish PostgreSQL,
multiprocess, real schema privileges or deployed lifecycle/retention guarantees.

The Gitea transport issues only fixed-path REST-v1 GET and create-only POST
requests. Prepare captures repository/base and immutable intent without writes.
Each response including body-read is bounded to 10 seconds/64 KiB, redirects are
denied, errors redacted, and mutations are never retried/adopted/upserted. Branch
response/readback, content parent/path/file-type/canonical bytes, and PR repository
IDs/names/head/base/link/state/readback/one-added-file diff are checked before
receipts. Diff pagination must report exactly one result and no further page.
Completed verification reads target state again; closed/merged or mismatched
resources are conservative failures, not automatic recovery. Existing SQL
possible-dispatch and per-phase authority/collision fences remain unchanged.
There is no cross-system transaction: a mismatched/lost reply can leave an
external write whose state is uncertain and requires manual reconciliation.

`gitea*.test.ts` use a loopback REST-v1 contract server, not a Gitea installation.
The additive S6 integration cases use the actual backend module, native template,
registered HTTP task API, existing SQL queue/runner and strict trusted TEST
inventory to invoke the real source writer and migrated store. Test-only action
observation/transport redirection is not a shipping bypass. These prove component
composition, not live API compatibility, private visibility or governance.

Rollback before activation is reverting the bounded source changes. Any future
real migration/activation, data handling, PostgreSQL/multiprocess validation,
IdP/private API/exclusion/admission/Claim-to-XR/release, CI, merge and residual-risk
acceptance remain separate gates owned by Chris. This source is not published by
Scott; independent exact-candidate review precedes Simon updating draft PR #16.

## Identity and operator decision

Ordinary OIDC login and existing userEntityRefs are unchanged. Only the locked
OIDC authenticator's protocol-verified, subject-matching, finite-lived ID token
adds the signed `https://digiorg.io/appclaim/publisher-origin` claim
`{ issuer, subject, expiresAt }`. Supported refresh without ID-token evidence
keeps ordinary login but cannot add publisher authority.

Creation AND retry require an explicit full user `publisherIdentityToken` secret.
Public `AuthService.authenticate` verifies that exact string before its claims
are decoded. Service/plugin/OBO/limited proofs are not accepted. The configured
issuer, audience, type, finite token/upstream/initiator lifetime, current human
initiator and original task actor must match. Retry's catalog-target transport
token is not this proof and cannot recover or renew it.

`appclaimPublisher.mappingFile` must be a backend-controlled absolute path. Each
check reopens current bytes without caching. Operator replacement should be
atomic. This is an example SHAPE, **not an access grant**:

```json
{
  "version": 1,
  "bindings": [
    {
      "issuer": "https://idp.example.invalid/realms/example",
      "subject": "immutable-oidc-subject",
      "userRef": "user:default/example",
      "groups": ["group:default/example"]
    }
  ],
  "teams": { "group:default/example": "example-team" }
}
```

The additive optional `teams` map does not authorize groups: bindings still do.
Old v1 policies remain valid for ordinary authority checks. S2 creation requires
one valid selected team from the SAME checked snapshot; absent, malformed or
duplicate JSON team keys deny. Human `authority.owner` remains the task actor;
the manifest owner is the selected authorized Group. After all asynchronous
preparation, the action rechecks grant, lifetimes and the exact derived
human/group/team decision immediately before its injected dispatch.

This proves only locally read projected bytes. Source provenance, deployed ACLs,
projection delay, live clock and real TTL are not measured. Catalog cannot add
rights; restricting Catalog integration remains a live gate. Removal after the
final read and IdP-only disablement before verified expiry are not instantaneous
revocation. There is no cross-system transaction or live fencing guarantee.

## Strict creation and actual generator

The request contains `appName`, `group`, size S/M/L and one-or-more distinct
services (`name`, integer port 1–65535, explicit boolean `build.enabled`, optional
image/positive replicas), plus XRD-supported database/messaging. Build-enabled
services require explicit safe distinct contexts; image omission is preserved and
an optional supplied string is retained. Build-disabled services require a
nonempty image string without ASCII whitespace, retained verbatim. This is only
structural validation, not a complete Docker/OCI grammar or a registry existence
check. Unknown business fields, submitted owner/team, targets, layouts and manifests deny.
Managed Gitea enabled/private/CI flags are server-owned. The shared pure producer
snapshots the accepted #390 per-service S/M/L presets as 1/2/3 replicas when the
raw property is absent. An explicit positive integer, including 1, is preserved;
there is no new cap or client-side sizing engine. The review records size-vs-explicit provenance.

## S5 journey (local, default off)

The native page `page:app/appclaim-journey` and its inferred navigation item are
disabled by default. A future operator opt-in would need both native extension
enablement and the narrow frontend-visible `appclaimPublisher.journey.enabled`
leaf; no configuration is activated by this change. Backend options/preview and
the owned catalog template additionally require `appclaimPublisher.enabled`.
The existing action remains publisher-flag controlled and still has no live writer.

Within the scaffolder plugin, GET `/appclaim-journey/options` lists only current
subject groups/teams; POST `/appclaim-journey/preview` accepts exactly
`{request: CreationRequest}`. Both remain behind stock request authentication and
reverify the SAME full raw bearer and current operator policy. They set no-store,
return bounded errors, and never reserve SQL ownership, generate files or contact
the publication target. Preview and preparation share `normalizeClaim`.

`expectedPreviewDigest` is untrusted review-to-task consistency, never authority.
The versioned complete review is encoded by recursively sorting object keys,
preserving array order and optional presence, ECMAScript JSON encoding without
whitespace, UTF-8 SHA-256, prefixed `sha256:`. This includes actor/group/team,
accepted request/image/dependencies, effective replicas/provenance, fixed managed
intent and target. Missing/malformed/stale values fail PREVIEW_STALE before
factory output or ownership lookup. Proof stays exclusively in
`secrets.publisherIdentityToken`. Existing currentness/collision/fencing and
uncertain-write barriers still run; retries never renew proof.

The compiled owned template `template:default/appclaim-journey` is registered by
`journeyTemplateModule` through the public catalog provider extension. Typed
`${{ parameters.services }}` preserves blank omission vs explicit numeric 1.
Validated phase receipts produce only a fixed-target PR URL and deployment
`unknown`. The page consumes public Scaffolder task events and confirms task
status separately: native completion events have no `body.status`. A queued or
completed task alone is never a deployment or PR receipt. Real publication,
production SQL/dialect/multiprocess/API/admission/CI and release gates stay open.
The retained-browser proof is an explicit separate `.proof.ts` invocation with
the declared Chrome adaptation, not part of the default unit-test discovery or
a bundled-browser compatibility claim.

`prepare.ts` imports the genuine locked TeraSky-utils 2.7.0 factory from its
maintained **public root export**, not a private-dist renderer or replacement
engine. Its context contains only isolated workspace, business/server parameters,
logger and outputs: no integration config, credentials or identity proof. The
same-version Yarn patch adds the typed export and optional server-only
`sourceFileUrl` and `allowFooAppName`; omission preserves legacy/default behavior.
The latter permits `foo` only for this fixed AppClaim API/kind, not other claims.
Neither option is task input. No global legacy registration or generic publisher is changed.

One actual regular, singly linked file is required. Directory/file enumeration,
`O_NOFOLLOW` open/fstat, UTF-8 roundtrip, generator output/path/base64 equality,
one YAML document with unique keys/no aliases, exact envelope/annotations and
XRD schema plus canonical managed-spec equality precede transport preparation.
No unknown fields/defaults/coercion are accepted. Target:

- `https://digiorg.local/gitea`, `DigiOrg/app-config`, base `main`;
- branch `appclaim/create/<appName>`;
- repository path `claims/digiorg-core-dev/app-claims/AppClaim/<appName>.yaml`;
- generator-relative path omits only the server-owned `claims/` prefix;
- API `platform.digiorg.io/v1alpha1`, kind `AppClaim`, namespace `app-claims`.

Source-info records the actual creation branch and generator-relative basePath;
source-file-url includes Gitea's `/gitea` prefix and full repository `claims/` path.
`fixtures/application.xrd.yaml` and `schema.generated.json` pin Core XRD SHA-256
`3223222da27ce70864117f59253d7bdaa7d0dd3be20f049725b0bf742df19f29`.
The schema was natively transcribed and is equality/hash-tested, including defaults
that Ajv deliberately does NOT apply. No sibling Core checkout is needed in CI.
`fixtures/catalog-pipeline.yaml` pins Catalog revision
`14bed077beb3da068454775869f5e5009b5fc21c`, SHA-256
`7902c7a2cf5658248676fe07867df9238adb81e7929adfdcb22c310b303c8b41`.
Its Service `${svc.name}-svc` requires a DNS-1035 label of at most 63 characters,
so the service name permits at most 59, with an explicit positive boundary test.
This static validation is not collision absence, KCL execution or admission proof.
No Composition selection/update/revision policy is silently inserted (#393 gate).

## S3-local collision gate (partial P5, not production enforcement)

`module.ts` requires a server-injected `CollisionReader`, SQL ownership store and writer.
Backend init installs **none**. Task inputs cannot supply readers, evidence,
exclusion, targets or an `absent` flag. Authentication and the task actor check
precede inventory reads; current grant/team/lifetimes and task actor are checked
after awaited preflight/writer preparation. A final synchronous evidence check
immediately precedes dispatch. The prepared object and target are frozen. Binding
is SHA-256 over actor, group, validated serialized bytes and fixed target; the gate
parses those bytes, never rereads the generated file path.

The reader is an **internal typed contract**, not a new public service or a
Kubernetes/Gitea/Harbor API. Query `location` values are exact coverage labels, not
implemented endpoints. A fixture-only loopback HTTP mapper supplies pages and
synthetic authoritative evidence. No live private visibility, rights, currency
or writer governance is inferred from those assertions.

- `current(binding, scopes)` must synchronously expose an authoritative coherent
  revision bundle, exact visible scopes and controlled external-writer exclusion
  bound to that intent. Missing/unknown/stale evidence denies. It must invalidate
  on any relevant source/visibility/exclusion change, including between page
  reads and dispatch. A timestamp or cached `current: true` cannot establish it.
  A production reader unable to supply this contract must remain uninstalled.
- `page(query, signal)` returns `outcome: ok` only after a successful complete-read
  operation, and echoes binding, scope, location, cursor and revision. It returns
  unique stable resource IDs, **all** relevant canonical identity/alias keys,
  explicit stable total, continuation and terminal completeness. Readers must
  map actual claimRef/appName, branch/PR path aliases, orphaned objects, private
  records and overlapping regex routes, not only convenient visible selectors.
  Actual adapter/schema/API/alias validation is an open activation gate.
- The gate, not a reader success flag, follows continuation and derives absence
  from complete no-match inventories. Duplicate IDs/keys, loops, malformed pages,
  inconsistent totals/revisions/scopes, truncation and read failures deny. The
  bounded local resource budget is 64 pages per scope, 1,000 records per page,
  10,000 total records and 10 seconds per awaited page; these are fail-closed
  processing limits, **not** a product freshness SLA. Cancellation is forwarded.
  Unknown/non-success outcomes (including concealed 404), redirects, parse errors
  and timeouts never become empty inventories. Raw adapter content is redacted.
- `fixtures/collision-coverage.json` source-traces the pinned XRD/Catalog/fixed
  target families. Complete exact application-namespace inventories cover all
  service/DB/messaging children; separate global producer-prefix/route/registry/
  CI/Sonar/Grafana/NATS inventories include orphaned and cross-namespace names.
  Prefix checks deliberately reject conservative app-prefix collisions without
  reimplementing hashes/rendering. NATS subject wildcard intersections conflict.
  Well-formed unrelated resources may coexist; matching owned resources deny too.

The fixture exercises actual HTTP reads, SQLite, registry, full runner, genuine
generator and loopback send. A passing fixture is **not** a distributed atomic
check-to-write guarantee or evidence of live ACLs. No reader/writer adapter,
production reservation, lease, fencing, store, retention policy or S4 retry semantics is
installed. The approved S4-local mechanism below is injectable only. External-writer governance, actual complete kind/account discovery,
canonical route/identity projection and authoritative invalidation must be
independently proven before any production installation. New/uncovered producer
scopes remain unknown, not silently authorized by this local ledger.

## Approved S4-local ownership and phase protocol (not production storage)

`ownership.ts` takes an existing public Knex client; it opens no connections and
performs no automatic migration. Only new temporary file-backed SQLite fixtures
call `createLocalSchema`. One table uses the validated fixed cluster/appName path
as its primary key. Immutable intent is exact validated target/bytes/actor/group,
not workspace path, task ID, proof or credentials. A random technical owner and
monotonic generation do not change the human/group identity. Unique insert and
atomic key/intent/owner/generation/state CAS exclude duplicate/stale dispatch.
There is no JavaScript mutex, TTL, lease expiry, takeover, cleanup or production
database integration. Enabled alone remains closed, without even a DB dependency.

Authorization, generated-file validation and new-publication collision evidence
precede reservation mutations. SQL lookup follows current authority; identical
completed state is routed to strict result verification instead of absence checks
against its own resources. Each asynchronous SQL/preparation/phase operation is
followed by current proof/grant/team/actor checks and, for new publication, captured
source/visibility/exclusion checks. These are local check boundaries, not atomic
revocation or protection from independent external writers.

The fixed sequence is `branch-created`, `content-written`, `pr-created`. Before
each single write-capable `send`, SQL commits `uncertain:<phase>`. Successful
receipts must have exactly phase/binding/id: SHA-256 canonical intent binding,
exact branch identity, exact serialized content SHA-256, or positive PR identifier.
Prior validated receipts are passed frozen to the next phase. Only a validated
receipt advances durable last-confirmed stage; final `completed` means a validated
`pr-created` receipt. Void success, malformed/foreign/missing receipt and lost
response never prove completion. Confirmed partial stages remain blocked, too.
This trusted injected seam must implement one phase per call; no real Gitea API
adapter or permission evidence is supplied. ALL loopback receipts are synthetic.

Only `reserved` can CAS to `aborted-no-external-write`, on a failed post-reservation
check before any dispatch barrier. Retry of that identical intent must re-run full
preflight and CAS to a new owner/generation. Tests pause the old owner before its
barrier, prove no attempted send, advance generation and pause the new owner in
the SAME reserved state, then show the resumed old owner emits zero writes. Crash,
time passage, possible dispatch, partial publication or lost response are not safe
abort proof; no uncertain state is automatically reopened/adopted/overwritten.

Completed identical retries reauthenticate, validate stored phase receipts, perform
trusted read-only exact result verification and recheck authority after that I/O.
Missing/hidden404/changed/private-unknown result denies, never repairs. This route
makes zero SQL mutation attempts and zero external writes. It does not merely
trust a stored `completed` flag or successful void callback.

Tests use two independently pooled Knex ownership clients against one temporary
SQLite file, real registered HTTP/queue/full-runner/generator and loopback phase
writes. This is multi-client concurrency in ONE Node process, not multi-process,
production-dialect, distributed-transaction or live-API proof. SQL triggers exercise
actual failed inserts/updates and zero-row CAS. Authority invalidation hooks await
REAL SQL operations, not fake stores; connection reopen affects ownership clients
only and preserves the reviewed queue poller lifecycle discipline. Prior write
assertions continue to count PR POSTs; separate phase counters additionally assert
zero ALL-phase writes on pre-dispatch denial and no FURTHER writes after dispatch.

## Reproducible tests and remaining gates

Use the repository-pinned Yarn with approved Node 22:

```sh
node .yarn/releases/yarn-4.4.1.cjs workspace backend test \
  src/authModule.publisher.test.ts src/authModule.oidc.test.ts \
  src/appclaimPublisher --runInBand --watch=false --detectOpenHandles
node .yarn/releases/yarn-4.4.1.cjs tsc
node .yarn/releases/yarn-4.4.1.cjs build:backend
```

Tests exercise real loopback OIDC/JWKS, Backstage issuance/verification, HTTP create
and retry, reopened file-backed SQLite, broker/TaskManager, action registry and
complete secure Nunjucks runner. Genuine generator positives reach an injected
loopback POST with validated exact bytes/path/target, not just intent. Artifact
negatives run the real factory THEN tamper only test-owned files/returned output;
they assert intended errors and zero transport. Permission/Catalog/IdP/policy and
transport fixtures do not prove live privileges. Natural selected suites need no
forceExit; any broad legacy forceExit result is separately labelled in evidence.

S0/r2, S1-local, S2-r3 and S3-r2 have independent scoped reviews. This S4-local candidate
needs its separate exact-snapshot review. Retain NB3 ledger range binding, NB4 conservative prefix availability,
NB5 synthetic mapper, S1 NB-A's unbound post-read token-expiry
term granularity and the reviewed r3 SQL lifecycle nonblocking limits; no risk is accepted. Keep disabled. Credential isolation,
generic/direct writer exclusion, complete authoritative collision reads, production storage,
production concurrency/fencing/recovery/retention, Composition/#390/#392/#393 integration,
remote CI, publication/merge and separately authorized runtime activation remain
open. Rollback is reverting the bounded source changes; no production data or
runtime migration has occurred.
