import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Vite memuat .env dari envDir pada fase resolusi config, sebelum
  // tests/setup.ts dijalankan. envDir: false mematikan pembacaan backend/.env
  // sehingga kredensial produksi tidak pernah masuk ke proses unit test.
  envDir: false,
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    fileParallelism: false,
    restoreMocks: true,
  },
});
