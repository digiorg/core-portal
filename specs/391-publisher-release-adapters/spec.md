# S6 release adapters contract

Medium risk: server credentials and durable SQL ownership. Base `6ef1e0be7bf1e56f5c455af14c3f636abd83bf6f`. Scope: AppClaim publisher only; default disabled.

The existing handler authenticates the actor, checks preview digest and authoritative all-scope collision evidence, reserves SQL ownership, then fences each of branch, content, and PR phases as uncertain before dispatch. Gitea API v1 targets only `https://digiorg.local/gitea`, `DigiOrg/app-config`, base `main`, generated branch and claim path. Branch, content, and PR must be create-only; existing resources, ambiguous replies and mismatches are not adopted or retried. Immutable prepared bytes and exact phase receipts bind the intent; completed results require real readback. Credential is trusted server-side integration configuration, never task input.

The registered module must reuse the Backstage plugin database with versioned schema and the existing CAS store; absent reader, credentials or schema prevents every write. No database or network mutation when disabled. Existing all-scope private visibility, currentness and controlled exclusion are not established by API listing or fabricated flags. Trusted fixture evidence is component-only, not a live reader. No live target, grant, migration, deployment or residual-risk acceptance is authorized.
