import { createApp } from './app';
import { getEnv } from './config/env';
import { closePool, validateDatabaseTlsConfig } from './db/client';
import { logger } from './lib/logger';
import { startFileReplacementReconciliationWorker } from './modules/materials/file-replacements.service';
import { startObjectDeletionWorker } from './modules/materials/object-deletions.service';

/**
 * Entry point backend yang dapat diuji: validasi TLS berjalan sebelum
 * `listen()`, dan modul ini tidak melakukan startup saat diimpor.
 */
export async function main(): Promise<void> {
  const env = getEnv();
  // Validasi TLS produksi sebelum listen; tidak ada koneksi/handshake database.
  validateDatabaseTlsConfig();
  const app = createApp();

  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT, env: env.NODE_ENV }, 'EduVARK backend listening');
  });

  // Worker hanya mengolah antrean penghapusan objek yang tercatat oleh fitur
  // hapus/ganti berkas. Soft delete lama (backlog) tidak pernah dimasukkan ke
  // antrean ini, sehingga restart/aktivasi backend tidak memicu pembersihan
  // backlog secara otomatis.
  const stopDeletionWorker = startObjectDeletionWorker();
  // Niat Ganti File yang tertinggal (mis. proses berhenti setelah unggahan
  // tetapi sebelum metadata commit) diselesaikan dari state database, bukan
  // dari respons yang hilang.
  const stopReplacementWorker = startFileReplacementReconciliationWorker();

  const shutdown = (signal: string): void => {
    logger.info({ signal }, 'Shutting down');
    stopDeletionWorker();
    stopReplacementWorker();
    server.close(() => {
      void closePool().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Hanya jalankan startup bila berkas ini adalah entry point proses
// (node dist/server.js). Pemeriksaan memakai global CJS dengan guard typeof agar
// impor modul dari test ESM tidak memicu listen.
const isDirectRun =
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module;

if (isDirectRun) {
  void main().catch((error: unknown) => {
    logger.error({ err: error }, 'Failed to start backend');
    process.exit(1);
  });
}
