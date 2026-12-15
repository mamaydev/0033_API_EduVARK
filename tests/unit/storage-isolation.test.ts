import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolateStorage } from '../setup-storage';

const MANAGED_ENV = [
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'LOCAL_STORAGE_DIR',
  'DATABASE_URL',
] as const;

const originalEnv = Object.fromEntries(
  MANAGED_ENV.map((key) => [key, process.env[key]]),
) as Record<(typeof MANAGED_ENV)[number], string | undefined>;

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  for (const key of MANAGED_ENV) {
    const value = originalEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  vi.resetModules();
});

describe('isolasi storage tes', () => {
  it('mengabaikan konfigurasi R2 warisan sebelum env dibaca', async () => {
    process.env.DATABASE_URL ??= 'postgresql://localhost:5432/eduvark_test';
    process.env.R2_ENDPOINT = 'https://inherited.r2.cloudflarestorage.com';
    process.env.R2_ACCESS_KEY_ID = 'inherited-key';
    process.env.R2_SECRET_ACCESS_KEY = 'inherited-secret';
    process.env.R2_BUCKET = 'inherited-bucket';
    process.env.LOCAL_STORAGE_DIR = path.join(process.cwd(), 'inherited-storage');

    // Bukti bahwa konfigurasi warisan benar-benar terbaca sebelum isolasi.
    vi.resetModules();
    const inheritedEnv = await import('../../src/config/env');
    const inheritedStorage = await import('../../src/lib/storage');
    expect(inheritedEnv.getEnv().R2_BUCKET).toBe('inherited-bucket');
    expect(inheritedStorage.storageMode()).toBe('r2');

    const root = isolateStorage();
    tempRoots.push(root);

    // Modul dimuat ulang agar cache getEnv() tidak mempertahankan R2 warisan.
    vi.resetModules();
    const isolatedEnv = await import('../../src/config/env');
    const isolatedStorage = await import('../../src/lib/storage');

    expect(isolatedEnv.getEnv().R2_BUCKET).toBeUndefined();
    expect(isolatedEnv.getEnv().LOCAL_STORAGE_DIR).toBe(root);
    expect(isolatedStorage.storageMode()).toBe('local');

    const key = 'materials/isolated.txt';
    await isolatedStorage.putObject(key, Buffer.from('lokal'), 'text/plain');
    expect(existsSync(path.join(root, key))).toBe(true);
  });
});
