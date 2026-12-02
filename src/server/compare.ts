import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Constant-time string equality via SHA-256 digests. Lives outside auth.ts so
 * non-Next entry points (the standalone CF worker) can import it without
 * pulling in next/headers.
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time string equality via SHA-256 digests. */
export function constantTimeEqual(a: string, b: string): boolean {
  return timingSafeEqual(Buffer.from(sha256Hex(a), 'hex'), Buffer.from(sha256Hex(b), 'hex'));
}
