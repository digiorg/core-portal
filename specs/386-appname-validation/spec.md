# Core #386: validate AppClaim appName

Status: APPROVED — Chris approved the specification and two-patch plan on 2026-11-27 ("ok - freigegeben"; original approved hashes in task evidence). Owner: core-portal; classification medium, standard lane. Source: https://github.com/digiorg/core/issues/386 (open, read 2026-11-27); portal base a21f3e787250c9199e7a4ab7e9495fe1a1f424ac.

## Problem and outcome
The generated form loses top-level XRD spec requiredness, and the pinned claim action can emit a claim lacking `spec.appName`. Reject incomplete AppClaims clearly before a Git branch, commit, PR or publish-success output; retain admission as defense in depth. The observed #386 incident's precise cause remains unknown.

## Requirements and verification
| ID | Requirement | Verification |
| --- | --- | --- |
| R1 | Actual AppClaim form marks appName required and actionable for missing/empty input, without inventing name rules. | Real generated template against XRD with required spec fields; RJSF validation of absent/empty and a valid control. |
| R2 | Server rejects missing, null, empty, whitespace-only appName with field-specific error before any publish side effect. | Real installed provider-generated step and pinned action, test negatives and no publish with isolated mock transport. |
| R3 | The generated AppClaim manifest contains supplied `spec.appName`, is schema valid, preserves `metadata.namespace: app-claims`, and reaches existing publisher for a valid input. | Render real action and validate against actual XRD schema; run valid-control publisher/namespace regression. |
| R4 | Preserve Gitea token/transport, v1/v2 and dynamic XRD behavior, existing naming constraints and admission protections. | Existing plus focused regressions, scope/diff/security checks. |

## Boundaries
No Core or Catalog production edit, consumer pin, deployment, repair or deletion of old claims; no general schema engine. Do not silently trim or rename values. No new credentials or transport changes. The pinned Core XRD `crossplane/xrds/application.yaml` at 96cf2431123a63a997d58e64896070a27775bfa3 requires appName, team and size and constrains appName by `^[a-z0-9][a-z0-9-]{0,31}$`; preserve that exact existing rule, do not silently normalize input. User flow validation after separately approved producer delivery remains pending.

## Dependencies, risks, rollout and rollback
Patched ingestor 3.15.0 and utils 2.7.0 generate the wizard/action; compatibility across dynamically ingested XRDs is material. Local producer work only; later independent exact-candidate review, separate PR/CI/Chris merge, then verified image digest before any consumer change. Rollback through a reviewed producer revert and separately approved pin rollback. No runtime action is authorized here. The approved implementation is recorded in plan.md; any material alternative requires a separate decision.
