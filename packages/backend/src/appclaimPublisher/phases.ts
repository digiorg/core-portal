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
/** Trusted LOCAL seam: prepare is non-writing; send performs exactly one phase.
 * No production transport is provided. A void response never proves success.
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
