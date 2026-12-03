/**
 * Pure TTL decision for a session. Kept separate so the exact boundary
 * semantics can be unit-tested with a controlled clock.
 *
 * - Absolute expiry applies when the decision time *reaches* expires_at.
 * - Idle expiry applies only when the idle duration *exceeds* the limit;
 *   exactly at the limit the session is still idle-valid.
 */
export type SessionTtlDecision = 'VALID' | 'ABSOLUTE_EXPIRED' | 'IDLE_EXPIRED';

export function decideSessionTtl(
  expiresAt: Date,
  lastSeenAt: Date,
  now: Date,
  idleMs: number,
): SessionTtlDecision {
  if (expiresAt.getTime() <= now.getTime()) return 'ABSOLUTE_EXPIRED';
  if (now.getTime() - lastSeenAt.getTime() > idleMs) return 'IDLE_EXPIRED';
  return 'VALID';
}
