/* global process */
// Probe isolasi env pada fase resolusi config Vite.
//
// Dijalankan sebagai proses terpisah oleh tests/unit/vite-env-isolation.test.ts:
// 1. Pencegat operasi baca .env dipasang SEBELUM vite diimpor; pencegat mencatat
//    setiap percobaan dan menghentikan akses ke backend/.env (file asli tidak
//    pernah dibuka).
// 2. Config backend yang asli dimuat lewat resolveConfig, fase yang sama dengan
//    pembacaan config oleh vitest (sebelum tests/setup.ts berjalan).
// 3. Kontrol negatif: config tanpa envDir yang berakar di backend harus memicu
//    percobaan baca backend/.env yang diblokir.
// 4. Kontrol pembanding: fixture sintetis berisi .env harus terbaca.
import fsMod from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const backendRoot = process.cwd();
const realEnv = path.resolve(backendRoot, '.env');
const reads = [];
const originalReadFileSync = fsMod.readFileSync;

fsMod.readFileSync = function (target, ...rest) {
  const file = typeof target === 'string' ? target : String(target);
  const base = path.basename(file);
  if (base === '.env' || base.startsWith('.env.')) {
    reads.push(path.resolve(file));
    if (path.resolve(file) === realEnv) {
      const error = new Error('BLOCKED_ENV_READ');
      error.code = 'BLOCKED_ENV_READ';
      throw error;
    }
  }
  return originalReadFileSync.call(this, target, ...rest);
};

const requireFromBackend = createRequire(path.join(backendRoot, 'package.json'));
const vite = await import(pathToFileURL(requireFromBackend.resolve('vite')).href);

const result = {};

const real = await vite.resolveConfig(
  { configFile: path.join(backendRoot, 'vitest.config.mts'), mode: 'test' },
  'serve',
);
result.realEnvDir = real.envDir;
result.realReads = reads.slice();

const blockedBefore = reads.length;
let blockedCode;
let blockedDir = null;
try {
  blockedDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'eduvark-vite-blocked-'));
  fsMod.writeFileSync(
    path.join(blockedDir, 'vite.config.mjs'),
    'export default { root: ' + JSON.stringify(backendRoot) + ' }',
  );
  await vite.resolveConfig(
    { configFile: path.join(blockedDir, 'vite.config.mjs'), mode: 'test' },
    'serve',
  );
  blockedCode = 'NOT_BLOCKED';
} catch (error) {
  blockedCode = error && error.code ? error.code : 'UNEXPECTED_ERROR';
}
result.blockedControl = blockedCode;
result.blockedReads = reads.slice(blockedBefore);
if (blockedDir !== null) fsMod.rmSync(blockedDir, { recursive: true, force: true });

const fixtureDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'eduvark-vite-fixture-'));
// macOS: /tmp adalah symlink ke /private/tmp; Vite menormalkan path, jadi probe
// memakai path realpath agar pembandingan tetap deterministik.
const fixtureRoot = fsMod.realpathSync(fixtureDir);
try {
  fsMod.writeFileSync(path.join(fixtureRoot, '.env'), 'VITE_R5_PROBE=synthetic-control');
  fsMod.writeFileSync(path.join(fixtureRoot, 'vite.config.mjs'), 'export default {}');
  const fixtureBefore = reads.length;
  const fixture = await vite.resolveConfig(
    {
      configFile: path.join(fixtureRoot, 'vite.config.mjs'),
      root: fixtureRoot,
      mode: 'test',
    },
    'serve',
  );
  result.fixtureDir = fixtureRoot;
  result.fixtureEnvDir = fixture.envDir;
  result.fixtureReads = reads.slice(fixtureBefore);
  result.fixtureMarker =
    fixture.env === undefined ? undefined : fixture.env.VITE_R5_PROBE;
} finally {
  fsMod.rmSync(fixtureDir, { recursive: true, force: true });
}

process.stdout.write(JSON.stringify(result));
