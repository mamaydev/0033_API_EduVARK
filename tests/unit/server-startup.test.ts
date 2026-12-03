import { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Regresi startup: entry point server yang asli dipanggil dengan env runtime
 * Render dan konfigurasi lemah. Validator TLS asli harus menghentikan proses
 * sebelum `listen()` dipanggil, tanpa koneksi database.
 */
const BASE_ENV = {
  NODE_ENV: 'development',
  JWT_ACCESS_SECRET: 'test-access-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdef',
  LOG_LEVEL: 'silent',
} as const;

const LOCAL_URL = 'postgresql://eduvark:eduvark@localhost:5432/eduvark';
const SUPABASE_URL =
  'postgresql://postgres.abcdefghijkl:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require';

async function loadServer(overrides: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  // Nilai negosiasi TLS dibaca driver dari process.env; isolasi dari environment host.
  delete process.env.PGSSLNEGOTIATION;
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...overrides })) {
    vi.stubEnv(key, value);
  }
  return import('../../src/server');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('startup backend gagal sebelum listen', () => {
  it('RENDER=true + NODE_ENV=development + TLS lemah: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      NODE_ENV: 'development',
      DATABASE_URL: LOCAL_URL,
    });

    await expect(main()).rejects.toThrowError(/DATABASE_SSL=require/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('RENDER=true dengan verifikasi TLS dilemahkan: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '0',
    });

    await expect(main()).rejects.toThrowError(/REJECT_UNAUTHORIZED=1/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('NODE_ENV=production dengan TLS lemah: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      NODE_ENV: 'production',
      DATABASE_URL: LOCAL_URL,
    });

    await expect(main()).rejects.toThrowError(/DATABASE_SSL=require/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('PGSSLNEGOTIATION tidak valid: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
      PGSSLNEGOTIATION: 'direct-and-postgres',
    });

    await expect(main()).rejects.toThrowError(/PGSSLNEGOTIATION/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('skema non-PostgreSQL: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: 'mysql://eduvark:secret@localhost:3306/eduvark',
    });

    await expect(main()).rejects.toThrowError(/skema postgres/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('host unix socket: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL:
        'postgresql://eduvark@%2Fvar%2Frun%2Fpostgresql/eduvark',
    });

    await expect(main()).rejects.toThrowError(/unix socket/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('modul server tidak memulai listen saat diimpor', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    await loadServer({ DATABASE_URL: LOCAL_URL });

    expect(listen).not.toHaveBeenCalled();
  });

  it('query host berisi hostname dan port: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: `${LOCAL_URL}?host=localhost:5432`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(
      /menggabungkan hostname dan port/,
    );
    expect(listen).not.toHaveBeenCalled();
  });

  it('query host dengan karakter kontrol: listen tidak dipanggil dan pesan tersanitasi', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: `${LOCAL_URL}?host=local%00host`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    const error = await main().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/karakter kontrol/);
    expect((error as Error).message).not.toContain('local');
    expect(listen).not.toHaveBeenCalled();
  });

  it('query host kosong setelah normalisasi: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: `${LOCAL_URL}?host=.`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(/kosong setelah normalisasi/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('authority hostname dengan karakter terlarang: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: 'postgresql://eduvark@bad_host:5432/eduvark',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(/hostname atau alamat IP TCP/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('escape persen rusak di path: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: 'postgresql://eduvark@localhost:5432/eduvark%2',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    const error = await main().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/escape persen/);
    expect((error as Error).message).not.toContain('%2');
    expect(listen).not.toHaveBeenCalled();
  });

  it('escape rusak yang mengubah host driver: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL:
        'postgresql://eduvark@localhost:5432/eduvark%zz?host=%3A%3A1',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(/escape persen/);
    expect(listen).not.toHaveBeenCalled();
  });

  it('literal IPv6 dengan trailing dot: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL:
        'postgresql://eduvark@localhost:5432/eduvark?host=::1.',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(
      /literal IPv6 dengan trailing dot/,
    );
    expect(listen).not.toHaveBeenCalled();
  });

  it('escape heksadesimal valid namun UTF-8 rusak: listen tidak dipanggil', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const { main } = await loadServer({
      RENDER: 'true',
      DATABASE_URL: 'postgresql://eduvark@localhost:5432/eduvark%E0%A4',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    await expect(main()).rejects.toThrowError(
      /tidak dapat diparse secara konsisten/,
    );
    expect(listen).not.toHaveBeenCalled();
  });
});
