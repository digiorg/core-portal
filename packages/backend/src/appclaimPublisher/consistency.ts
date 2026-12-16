import { createHash } from 'node:crypto';
import { normalizeClaim } from './prepare';

// v1 JSON encoding: sorted object keys; array order and presence are material.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('INVALID_INPUT');
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',')}}`;
}

export function previewDigest(
  review: ReturnType<typeof normalizeClaim>,
): string {
  return `sha256:${createHash('sha256')
    .update(canonicalJson(review), 'utf8')
    .digest('hex')}`;
}
