import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const R2_ENV_KEYS = [
  'R2_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
] as const;

/**
 * Memaksa seluruh tes memakai storage lokal sementara.
 *
 * Proses tes dapat mewarisi `R2_*` dari shell/CI. `getEnv()` membaca
 * `process.env` sekali lalu menyimpannya di cache modul; oleh karena itu
 * pembersihan harus terjadi sebelum modul aplikasi pertama kali diimpor.
 * `tests/setup.ts` memanggil fungsi ini sebagai setup file Vitest.
 */
export function isolateStorage(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'eduvark-test-storage-'));
  process.env.LOCAL_STORAGE_DIR = root;
  // Backlog deletion tidak boleh berjalan otomatis di tengah tes.
  process.env.STORAGE_DELETION_INTERVAL_MS = '0';
  for (const key of R2_ENV_KEYS) {
    delete process.env[key];
  }
  return root;
}
