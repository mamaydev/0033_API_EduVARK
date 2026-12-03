import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import viteConfig from '../../vitest.config.mts';

interface ProbeResult {
  realEnvDir: unknown;
  realReads: string[];
  blockedControl: string;
  blockedReads: string[];
  blockedDir: string;
  fixtureDir: string;
  fixtureEnvDir: unknown;
  fixtureReads: string[];
  fixtureMarker: string | undefined;
}

/**
 * Bukti isolasi kredensial pada FASE CONFIG Vite, bukan hanya lewat
 * DOTENV_CONFIG_PATH di tests/setup.ts: config dimuat ulang oleh proses
 * terpisah dengan pencegat operasi baca .env yang aktif sebelum vite diimpor.
 */
function runProbe(): ProbeResult {
  const backendRoot = process.cwd();
  const stdout = execFileSync(
    process.execPath,
    [join(backendRoot, 'tests', 'fixtures', 'r5-vite-env-probe.mjs')],
    {
      cwd: backendRoot,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'test',
        DOTENV_CONFIG_PATH: '/dev/null',
      },
    },
  );
  return JSON.parse(stdout) as ProbeResult;
}

describe('isolasi env produksi pada fase config Vite', () => {
  it('config vitest memakai envDir: false dan tetap memasang setup isolasi', () => {
    expect(viteConfig.envDir).toBe(false);
    expect(viteConfig.test?.setupFiles).toContain('tests/setup.ts');
  });

  it('Vite tidak pernah mencoba membaca backend/.env saat config dimuat', () => {
    const backendRoot = process.cwd();
    expect(existsSync(join(backendRoot, 'package.json'))).toBe(true);

    const probe = runProbe();

    // Jalur asli (envDir: false): tidak ada percobaan baca .env sama sekali.
    expect(probe.realEnvDir).toBe(false);
    expect(probe.realReads).toEqual([]);

    // Kontrol negatif: config tanpa envDir pada root sintetis berisi .env
    // memicu percobaan baca yang dicegat. Tidak bergantung pada backend/.env
    // yang gitignored dan tidak ada di runner CI.
    expect(probe.blockedControl).toBe('BLOCKED_ENV_READ');
    expect(probe.blockedReads).toContain(join(probe.blockedDir, '.env'));

    // Kontrol pembanding: envDir default pada fixture sintetis memang membaca .env.
    expect(probe.fixtureEnvDir).toBe(probe.fixtureDir);
    expect(probe.fixtureReads).toContain(join(probe.fixtureDir, '.env'));
    expect(probe.fixtureMarker).toBe('synthetic-control');
  });
});
