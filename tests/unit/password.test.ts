import { describe, expect, it } from 'vitest';
import {
  assertStrongPassword,
  hashPassword,
  verifyPassword,
} from '../../src/lib/password';
import { AppError } from '../../src/lib/errors';

describe('password policy', () => {
  it('rejects passwords shorter than 6 characters', () => {
    expect(() => assertStrongPassword('12345')).toThrowError(AppError);
  });

  it('accepts exactly 6 characters without composition rules', () => {
    expect(() => assertStrongPassword('aaaaaa')).not.toThrow();
    expect(() => assertStrongPassword('password')).not.toThrow();
    expect(() => assertStrongPassword('123456')).not.toThrow();
  });

  it('accepts a 6-character password and verifies its hash', async () => {
    const password = 'abc123';
    assertStrongPassword(password);

    const hash = await hashPassword(password);
    await expect(verifyPassword(hash, password)).resolves.toBe(true);
    await expect(verifyPassword(hash, 'wrong1')).resolves.toBe(false);
  });

  it('accepts exactly 200 characters and rejects 201', () => {
    expect(() => assertStrongPassword('a'.repeat(200))).not.toThrow();

    try {
      assertStrongPassword('a'.repeat(201));
      throw new Error('assertStrongPassword seharusnya menolak 201 karakter');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe('WEAK_PASSWORD');
    }
  });
});
