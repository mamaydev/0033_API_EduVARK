import { rmSync } from 'node:fs';
import { afterAll } from 'vitest';
import { isolateStorage } from './setup-storage';

// Unit test tidak boleh memuat backend/.env asli; dotenv/config membaca path ini
// saat src/config/env.ts diimpor. Isolasi juga diverifikasi lewat perintah env.
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'silent';
process.env.MAX_UPLOAD_BYTES = process.env.MAX_UPLOAD_BYTES ?? '1048576';
process.env.JWT_ACCESS_SECRET =
  process.env.JWT_ACCESS_SECRET ?? 'test-access-secret-at-least-32-characters';

// Harus berjalan sebelum test file mengimpor src/config/env.ts atau
// src/lib/storage.ts, termasuk saat proses mewarisi konfigurasi R2.
const storageRoot = isolateStorage();

afterAll(() => {
  rmSync(storageRoot, { recursive: true, force: true });
});
