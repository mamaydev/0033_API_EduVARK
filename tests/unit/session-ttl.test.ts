import { describe, expect, it } from 'vitest';
import { decideSessionTtl } from '../../src/modules/auth/session-ttl';

const IDLE_MS = 8 * 60 * 60 * 1000;
const NOW = new Date('2026-11-26T12:00:00.000Z');

function at(offsetMs: number): Date {
  return new Date(NOW.getTime() + offsetMs);
}

describe('decideSessionTtl', () => {
  it('rejects exactly at the absolute expiry boundary', () => {
    expect(decideSessionTtl(NOW, at(-1000), NOW, IDLE_MS)).toBe('ABSOLUTE_EXPIRED');
  });

  it('accepts just before absolute expiry with fresh activity', () => {
    expect(decideSessionTtl(at(1), NOW, NOW, IDLE_MS)).toBe('VALID');
  });

  it('accepts exactly at the idle boundary (duration equals the limit)', () => {
    expect(decideSessionTtl(at(60_000), at(-IDLE_MS), NOW, IDLE_MS)).toBe('VALID');
  });

  it('rejects one millisecond past the idle boundary', () => {
    expect(decideSessionTtl(at(60_000), at(-IDLE_MS - 1), NOW, IDLE_MS)).toBe(
      'IDLE_EXPIRED',
    );
  });

  it('prefers absolute expiry when both windows are closed', () => {
    expect(decideSessionTtl(NOW, at(-IDLE_MS - 1), NOW, IDLE_MS)).toBe(
      'ABSOLUTE_EXPIRED',
    );
  });
});
