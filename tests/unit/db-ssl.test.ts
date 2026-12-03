import { Client } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

const LOCAL_URL = 'postgresql://eduvark:eduvark@localhost:5432/eduvark';
const SUPABASE_URL =
  'postgresql://postgres.abcdefghijkl:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require';
const SUPABASE_DIRECT_URL =
  'postgresql://postgres.abcdefghijkl:secret@db.abcdefghijkl.supabase.co:5432/postgres';
const BASE_ENV = {
  NODE_ENV: 'test',
  JWT_ACCESS_SECRET: 'test-access-secret-0123456789abcdef',
  JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdef',
} as const;

async function loadClient(overrides: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  // Nilai negosiasi TLS dibaca driver dari process.env; isolasi dari environment host.
  delete process.env.PGSSLNEGOTIATION;
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...overrides })) {
    vi.stubEnv(key, value);
  }
  return import('../../src/db/client');
}

/** Memuat getPool() produksi dan membaca opsi efektif pg.Client tanpa koneksi DB. */
async function effectiveClient(overrides: Record<string, string>) {
  const mod = await loadClient(overrides);
  const pool = mod.getPool();
  const client = new Client(pool.options);
  const options = {
    ssl: client.connectionParameters.ssl,
    host: client.connectionParameters.host,
    sslnegotiation: client.connectionParameters.sslnegotiation,
    connectionString: pool.options.connectionString,
    max: pool.options.max,
  };
  await mod.closePool();
  return options;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('getPool TLS (jalur produksi)', () => {
  it('Render: DATABASE_SSL=require + verifikasi=1 menghasilkan TLS terverifikasi penuh', async () => {
    const result = await effectiveClient({
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
    expect(result.max).toBe(10);
    expect(new URL(result.connectionString!).searchParams.has('sslmode')).toBe(
      false,
    );
  });

  it('meneruskan string koneksi tanpa parameter TLS ke driver', async () => {
    const result = await effectiveClient({
      DATABASE_URL:
        'postgresql://postgres.ref:secret@db.ref.supabase.co:5432/postgres?sslmode=require&application_name=eduvark',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    const url = new URL(result.connectionString!);
    expect(url.searchParams.get('application_name')).toBe('eduvark');
    expect(url.searchParams.has('sslmode')).toBe(false);
  });

  it('URL lokal biasa pada mode auto tetap tanpa TLS', async () => {
    const result = await effectiveClient({
      DATABASE_URL: LOCAL_URL,
      DATABASE_SSL: 'auto',
    });

    expect(result.ssl).toBe(false);
  });

  it('mode disable mematikan TLS walau PGSSLMODE dari environment driver meminta TLS', async () => {
    const result = await effectiveClient({
      DATABASE_URL: LOCAL_URL,
      DATABASE_SSL: 'disable',
      PGSSLMODE: 'require',
    });

    expect(result.ssl).toBe(false);
  });

  it('host Supabase pada mode auto memakai TLS tanpa verifikasi bila verifikasi=0', async () => {
    const result = await effectiveClient({
      DATABASE_URL: SUPABASE_DIRECT_URL,
      DATABASE_SSL: 'auto',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('host Supabase pada mode auto memakai verifikasi penuh bila verifikasi=1', async () => {
    const result = await effectiveClient({
      DATABASE_URL: SUPABASE_DIRECT_URL,
      DATABASE_SSL: 'auto',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('sslmode=require eksplisit pada host lokal mengaktifkan TLS', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=require`,
      DATABASE_SSL: 'auto',
    });

    // pg 8.23.1/pg-connection-string 2.14.x memakai semantik verify-full untuk require.
    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('sslmode=no-verify memakai TLS tanpa verifikasi', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=no-verify`,
      DATABASE_SSL: 'auto',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('mode require memaksa TLS pada host lokal', async () => {
    const result = await effectiveClient({
      DATABASE_URL: LOCAL_URL,
      DATABASE_SSL: 'require',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('mode require dengan verifikasi=0 dapat dipersempit URL verify-full', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=verify-full`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '0',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('menolak sslmode=disable yang bertentangan dengan DATABASE_SSL=require', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=disable`,
      DATABASE_SSL: 'require',
    });

    expect(() => mod.getPool()).toThrowError(/sslmode=disable/);
    expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
  });

  it('menolak sslmode=no-verify saat verifikasi penuh diminta', async () => {
    const mod = await loadClient({
      DATABASE_URL: 'postgresql://postgres.abcdefghijkl:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=no-verify',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
  });

  it('menolak parameter TLS lain di URL, mis. sslrootcert', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?sslrootcert=/tmp/ca.pem`,
      DATABASE_SSL: 'require',
    });

    expect(() => mod.getPool()).toThrowError(/sslrootcert/);
  });

  it('menolak kombinasi libpq uselibpqcompat di URL', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=require&uselibpqcompat=true`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(() => mod.getPool()).toThrowError(/uselibpqcompat/);
  });

  it('menolak sslmode tidak dikenal', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=allow`,
      DATABASE_SSL: 'auto',
    });

    expect(() => mod.getPool()).toThrowError(/sslmode tidak dikenal/);
  });

  it('menolak sslmode=disable untuk host Supabase', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?sslmode=disable`,
      DATABASE_SSL: 'auto',
    });

    expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
  });

  it('menolak DATABASE_SSL=disable untuk host Supabase', async () => {
    const mod = await loadClient({
      DATABASE_URL: SUPABASE_DIRECT_URL,
      DATABASE_SSL: 'disable',
    });

    expect(() => mod.getPool()).toThrowError(/Supabase/);
  });

  it('pesan error konfigurasi tidak memuat URL atau kredensial', async () => {
    const mod = await loadClient({
      DATABASE_URL: `postgresql://user:supersecret@db.example.com:5432/eduvark?sslmode=disable`,
      DATABASE_SSL: 'require',
    });

    try {
      mod.getPool();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      if (!(error instanceof mod.DatabaseTlsConfigError)) return;
      expect(error.message).not.toContain('supersecret');
      expect(error.message).not.toContain('db.example.com');
      expect(error.message).not.toContain('postgresql://');
    }
  });

  it('tidak mendeteksi Supabase dari path atau query, hanya dari hostname', async () => {
    const viaQuery = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?application_name=supabase.com`,
      DATABASE_SSL: 'auto',
    });
    expect(viaQuery.ssl).toBe(false);

    const result = await effectiveClient({
      DATABASE_URL: 'postgresql://u:p@localhost:5432/supabase.co',
      DATABASE_SSL: 'auto',
    });
    expect(result.ssl).toBe(false);
  });

  it('menolak parameter URL ssl yang dapat menimpa opsi eksplisit', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_URL}&ssl=false`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
    expect(() => mod.getPool()).toThrowError(/"ssl"/);
  });

  it('menolak nama parameter ssl ter-encode', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_URL}&%73sl=no-verify`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
  });

  it('menolak sslmode ganda yang bertentangan', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?sslmode=require&sslmode=disable`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(() => mod.getPool()).toThrowError(/bertentangan/);
  });

  it('menerima sslmode ganda yang identik', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?sslmode=require&sslmode=require`,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('mendeteksi Supabase dari host efektif driver (query host)', async () => {
    const viaQueryHost = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?host=aws-0-ap-southeast-1.pooler.supabase.com`,
      DATABASE_SSL: 'auto',
    });
    expect(viaQueryHost.ssl).toEqual({ rejectUnauthorized: false });

    const redirectedLocal = await effectiveClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?host=localhost`,
      DATABASE_SSL: 'auto',
    });
    expect(redirectedLocal.ssl).toBe(false);
  });

  it('pasangan disable + sslmode=disable pada DB lokal non-produksi mematikan TLS', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=disable`,
      DATABASE_SSL: 'disable',
    });

    expect(result.ssl).toBe(false);
  });

  it('menolak disable + sslmode=require pada DB lokal non-produksi', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?sslmode=require`,
      DATABASE_SSL: 'disable',
    });

    expect(() => mod.getPool()).toThrowError(/bertentangan/);
  });

  it('menolak pasangan disable + sslmode=disable untuk host Supabase', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?sslmode=disable`,
      DATABASE_SSL: 'disable',
    });

    expect(() => mod.getPool()).toThrowError(/Supabase/);
  });

  it('query host kosong memakai hostname URL seperti driver', async () => {
    const local = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?host=`,
      DATABASE_SSL: 'auto',
    });
    expect(local.ssl).toBe(false);

    const supabase = await effectiveClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?host=`,
      DATABASE_SSL: 'auto',
    });
    expect(supabase.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('menolak query host ganda yang bertentangan tanpa mencetak nilainya', async () => {
    const conflictingHost = 'host=localhost&host=aws-0-ap-southeast-1.pooler.supabase.com';
    const mod = await loadClient({
      DATABASE_URL: `${SUPABASE_DIRECT_URL}?${conflictingHost}`,
      DATABASE_SSL: 'auto',
    });

    try {
      mod.getPool();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      if (!(error instanceof mod.DatabaseTlsConfigError)) return;
      expect(error.message).toMatch(/host/);
      expect(error.message).not.toContain('localhost');
      expect(error.message).not.toContain('supabase.com');
    }
  });

  it('menolak campuran query host kosong dan bernilai', async () => {
    for (const query of [
      'host=localhost&host=',
      'host=&host=localhost',
    ]) {
      const mod = await loadClient({
        DATABASE_URL: `${LOCAL_URL}?${query}`,
        DATABASE_SSL: 'auto',
      });
      expect(() => mod.getPool()).toThrowError(/host kosong/);
    }
  });

  it('menolak query host berisi spasi', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?host=%20localhost`,
      DATABASE_SSL: 'auto',
    });

    expect(() => mod.getPool()).toThrowError(/host/);
  });

  it('menerima query host ganda yang identik', async () => {
    const result = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?host=localhost&host=localhost`,
      DATABASE_SSL: 'auto',
    });

    expect(result.ssl).toBe(false);
  });

  it('mendeteksi Supabase dari query host dengan trailing dot atau nama ter-encode', async () => {
    const trailingDot = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?host=aws-0-ap-southeast-1.pooler.supabase.com.`,
      DATABASE_SSL: 'auto',
    });
    expect(trailingDot.ssl).toEqual({ rejectUnauthorized: false });

    const encodedName = await effectiveClient({
      DATABASE_URL: `${LOCAL_URL}?host=aws-0-ap-southeast-1.pooler.%73upabase.com`,
      DATABASE_SSL: 'auto',
    });
    expect(encodedName.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('mendeteksi Supabase dari authority ter-encode seperti driver', async () => {
    const encoded = await effectiveClient({
      DATABASE_URL: 'postgresql://u:p@db.%73upabase.co:5432/postgres',
      DATABASE_SSL: 'auto',
    });
    expect(encoded.ssl).toEqual({ rejectUnauthorized: false });

    const encodedProduction = await effectiveClient({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://u:p@db.%73upabase.co:5432/postgres',
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });
    expect(encodedProduction.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('mendeteksi Supabase dari authority ber-trailing dot', async () => {
    const result = await effectiveClient({
      DATABASE_URL: 'postgresql://u:p@db.abcdefghijkl.supabase.co.:5432/postgres',
      DATABASE_SSL: 'auto',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: false });
  });

  it('validateDatabaseTlsConfig gagal sebelum listen untuk konfigurasi produksi invalid', async () => {
    const weak = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_DIRECT_URL,
    });
    expect(() => weak.validateDatabaseTlsConfig()).toThrowError(
      weak.DatabaseTlsConfigError,
    );
    expect(() => weak.validateDatabaseTlsConfig()).toThrowError(
      /DATABASE_SSL=require/,
    );

    const valid = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });
    expect(() => valid.validateDatabaseTlsConfig()).not.toThrow();
  });

  it('production: konfigurasi TLS lengkap terverifikasi penuh', async () => {
    const result = await effectiveClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('production: konfigurasi TLS yang hilang ditolak', async () => {
    const mod = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_DIRECT_URL,
    });

    expect(() => mod.getPool()).toThrowError(/DATABASE_SSL=require/);
  });

  it('production: verifikasi yang dilemahkan ditolak', async () => {
    const weak = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_DIRECT_URL,
      DATABASE_SSL: 'require',
    });
    expect(() => weak.getPool()).toThrowError(/REJECT_UNAUTHORIZED=1/);

    const disabled = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: `${LOCAL_URL}?sslmode=disable`,
      DATABASE_SSL: 'disable',
    });
    expect(() => disabled.getPool()).toThrowError(/DATABASE_SSL=require/);
  });

  it('production: pesan error tidak memuat host atau kredensial', async () => {
    const mod = await loadClient({
      NODE_ENV: 'production',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'auto',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '0',
    });

    try {
      mod.getPool();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      if (!(error instanceof mod.DatabaseTlsConfigError)) return;
      expect(error.message).not.toContain('supabase');
      expect(error.message).not.toContain('secret');
      expect(error.message).not.toContain('postgresql://');
    }
  });
});

describe('penjaga runtime Render (RENDER=true)', () => {
  it('RENDER=true + NODE_ENV=development + TLS lemah ditolak sebelum listen', async () => {
    const mod = await loadClient({
      NODE_ENV: 'development',
      RENDER: 'true',
      DATABASE_URL: SUPABASE_DIRECT_URL,
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      mod.DatabaseTlsConfigError,
    );
    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /DATABASE_SSL=require/,
    );
    expect(() => mod.getPool()).toThrowError(/DATABASE_SSL=require/);
  });

  it('RENDER=true dengan verifikasi dilemahkan ditolak', async () => {
    const mod = await loadClient({
      NODE_ENV: 'development',
      RENDER: 'true',
      DATABASE_URL: SUPABASE_DIRECT_URL,
      DATABASE_SSL: 'require',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /REJECT_UNAUTHORIZED=1/,
    );
  });

  it('RENDER=true dengan konfigurasi valid sampai ke opsi pg.Client', async () => {
    const result = await effectiveClient({
      NODE_ENV: 'development',
      RENDER: 'true',
      DATABASE_URL: SUPABASE_URL,
      DATABASE_SSL: 'require',
      DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
    });

    expect(result.ssl).toEqual({ rejectUnauthorized: true });
  });

  it('RENDER=false pada development mempertahankan perilaku lokal', async () => {
    const mod = await loadClient({
      NODE_ENV: 'development',
      RENDER: 'false',
      DATABASE_URL: LOCAL_URL,
      DATABASE_SSL: 'disable',
    });

    expect(() => mod.validateDatabaseTlsConfig()).not.toThrow();
  });
});

describe('PGSSLNEGOTIATION', () => {
  const STRICT_SUPABASE = {
    NODE_ENV: 'production',
    DATABASE_URL: SUPABASE_URL,
    DATABASE_SSL: 'require',
    DATABASE_SSL_REJECT_UNAUTHORIZED: '1',
  } as const;

  it('nilai tidak valid ditolak sebelum listen tanpa mencetak nilai mentah', async () => {
    const mod = await loadClient({
      ...STRICT_SUPABASE,
      PGSSLNEGOTIATION: 'bogus-mode',
    });

    try {
      mod.validateDatabaseTlsConfig();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      expect((error as Error).message).toMatch(/PGSSLNEGOTIATION/);
      expect((error as Error).message).not.toContain('bogus-mode');
    }
    expect(() => mod.getPool()).toThrowError(/PGSSLNEGOTIATION/);
  });

  it('nilai kosong ditolak seperti driver', async () => {
    const mod = await loadClient({ ...STRICT_SUPABASE, PGSSLNEGOTIATION: '' });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /PGSSLNEGOTIATION/,
    );
  });

  it('direct memerlukan TLS aktif', async () => {
    const mod = await loadClient({
      NODE_ENV: 'development',
      DATABASE_URL: LOCAL_URL,
      DATABASE_SSL: 'disable',
      PGSSLNEGOTIATION: 'direct',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /PGSSLNEGOTIATION=direct/,
    );
  });

  it('mode valid diteruskan ke opsi efektif pg.Client tanpa koneksi', async () => {
    for (const mode of ['direct', 'postgres'] as const) {
      const mod = await loadClient({
        ...STRICT_SUPABASE,
        PGSSLNEGOTIATION: mode,
      });
      const pool = mod.getPool();
      const client = new Client(pool.options);
      expect(client.connectionParameters.sslnegotiation).toBe(mode);
      expect(client.connectionParameters.ssl).toEqual({
        rejectUnauthorized: true,
      });
      await mod.closePool();
    }
  });

  it('default postgres diteruskan eksplisit bila key tidak tersedia', async () => {
    const mod = await loadClient(STRICT_SUPABASE);
    mod.validateDatabaseTlsConfig();

    const pool = mod.getPool();
    expect(pool.options.sslnegotiation).toBe('postgres');
    const client = new Client(pool.options);
    expect(client.connectionParameters.sslnegotiation).toBe('postgres');
    expect(client.connectionParameters.ssl).toEqual({
      rejectUnauthorized: true,
    });
    await mod.closePool();
  });

  it('snapshot validasi tidak berubah saat environment diubah sebelum pool dibuat', async () => {
    for (const [initial, changed] of [
      ['postgres', 'direct'],
      ['direct', 'postgres'],
    ] as const) {
      const mod = await loadClient({
        ...STRICT_SUPABASE,
        PGSSLNEGOTIATION: initial,
      });
      mod.validateDatabaseTlsConfig();
      vi.stubEnv('PGSSLNEGOTIATION', changed);

      const pool = mod.getPool();
      expect(pool.options.sslnegotiation).toBe(initial);
      const client = new Client(pool.options);
      expect(client.connectionParameters.sslnegotiation).toBe(initial);
      await mod.closePool();
    }
  });

  it('client baru dari pool tetap memakai snapshot setelah environment berubah', async () => {
    const mod = await loadClient({
      ...STRICT_SUPABASE,
      PGSSLNEGOTIATION: 'postgres',
    });
    const pool = mod.getPool();

    // Environment fixture berubah setelah pool dibuat dan setelah validasi.
    vi.stubEnv('PGSSLNEGOTIATION', 'direct');
    const client = new Client(pool.options);
    expect(client.connectionParameters.sslnegotiation).toBe('postgres');
    expect(client.connectionParameters.ssl).toEqual({
      rejectUnauthorized: true,
    });
    await mod.closePool();
  });
});

describe('format connection string PostgreSQL', () => {
  it('menerima skema postgres: dan postgresql:', async () => {
    for (const scheme of ['postgres', 'postgresql'] as const) {
      const mod = await loadClient({
        DATABASE_URL: `${scheme}://eduvark:eduvark@127.0.0.1:5432/eduvark`,
        DATABASE_SSL: 'disable',
      });
      expect(() => mod.validateDatabaseTlsConfig()).not.toThrow();
    }
  });

  it('menolak skema selain PostgreSQL', async () => {
    const mod = await loadClient({
      DATABASE_URL: 'mysql://eduvark:secret@127.0.0.1:3306/eduvark',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /skema postgres:\/\/ atau postgresql:\/\//,
    );
  });

  it('menolak host unix socket pada authority ter-encode', async () => {
    const mod = await loadClient({
      DATABASE_URL: 'postgresql://eduvark@%2Fvar%2Frun%2Fpostgresql/eduvark',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(/unix socket/);
  });

  it('menolak host unix socket lewat query host', async () => {
    const mod = await loadClient({
      DATABASE_URL:
        'postgresql://eduvark@127.0.0.1:5432/eduvark?host=%2Fvar%2Frun%2Fpostgresql',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(/unix socket/);
  });

  it('mempertahankan IPv4, IPv6, dan hostname ber-trailing dot', async () => {
    const urls = [
      'postgresql://eduvark@127.0.0.1:5432/eduvark',
      'postgresql://eduvark@[::1]:5432/eduvark',
      'postgresql://eduvark@db.contoh.test.:5432/eduvark',
    ];
    for (const url of urls) {
      const mod = await loadClient({ DATABASE_URL: url, DATABASE_SSL: 'disable' });
      expect(() => mod.validateDatabaseTlsConfig()).not.toThrow();
    }
  });
});
describe('host TCP efektif (GC-R5-01)', () => {
  /**
   * Host efektif harus berupa hostname atau alamat IP TCP. Validasi tidak
   * melakukan DNS lookup/koneksi; probe hanya membaca opsi `pg.Client`.
   */
  it('menolak query host yang menggabungkan hostname dan port', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?host=localhost:5432`,
      DATABASE_SSL: 'auto',
    });

    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      mod.DatabaseTlsConfigError,
    );
    expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
      /menggabungkan hostname dan port/,
    );
    expect(() => mod.getPool()).toThrowError(/menggabungkan hostname dan port/);
  });

  it('menolak query host dengan karakter kontrol tanpa mencetak nilai mentah', async () => {
    const mod = await loadClient({
      DATABASE_URL: `${LOCAL_URL}?host=local%00host`,
      DATABASE_SSL: 'auto',
    });

    try {
      mod.validateDatabaseTlsConfig();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      expect((error as Error).message).toMatch(/karakter kontrol/);
      expect((error as Error).message).not.toContain('local');
    }
  });

  it('menolak query host dengan karakter hostname terlarang', async () => {
    for (const host of ['bad_host', 'bad%21host', '127.0.0.1%3A5432']) {
      const mod = await loadClient({
        DATABASE_URL: `${LOCAL_URL}?host=${host}`,
        DATABASE_SSL: 'auto',
      });

      expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
        mod.DatabaseTlsConfigError,
      );
    }
  });

  it('menolak host yang kosong setelah normalisasi trailing dot', async () => {
    for (const url of [`${LOCAL_URL}?host=.`, 'postgresql://u:p@.:5432/db']) {
      const mod = await loadClient({
        DATABASE_URL: url,
        DATABASE_SSL: 'auto',
      });

      expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
        /kosong setelah normalisasi/,
      );
    }
  });

  it('menolak karakter hostname terlarang pada authority ter-encode', async () => {
    for (const url of [
      'postgresql://u:p@bad_host:5432/db',
      'postgresql://u:p@bad%00host:5432/db',
      'postgresql://u:p@bad%21host:5432/db',
    ]) {
      const mod = await loadClient({ DATABASE_URL: url, DATABASE_SSL: 'auto' });

      expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
        mod.DatabaseTlsConfigError,
      );
    }
  });

  it('host efektif yang divalidasi sama dengan host yang dipakai pg.Client', async () => {
    const cases = [
      {
        url: 'postgresql://u:p@127.0.0.1:5432/db',
        host: '127.0.0.1',
        ssl: false,
      },
      { url: 'postgresql://u:p@[::1]:5432/db', host: '::1', ssl: false },
      { url: 'postgresql://u:p@LOCALHOST:5432/db', host: 'localhost', ssl: false },
      {
        url: 'postgresql://u:p@db.contoh.test.:5432/db',
        host: 'db.contoh.test',
        ssl: false,
      },
      {
        url: 'postgresql://u:p@db.%73upabase.co:5432/db',
        host: 'db.supabase.co',
        ssl: { rejectUnauthorized: false },
      },
      {
        url: `${LOCAL_URL}?host=127.0.0.1`,
        host: '127.0.0.1',
        ssl: false,
      },
    ] as const;

    for (const testCase of cases) {
      const mod = await loadClient({
        DATABASE_URL: testCase.url,
        DATABASE_SSL: 'auto',
      });
      const resolved = mod.resolveDatabaseTls(
        testCase.url,
        'auto',
        '0',
        false,
      );
      expect(resolved.host).toBe(testCase.host);
      expect(resolved.ssl).toEqual(testCase.ssl);

      const pool = mod.getPool();
      const client = new Client(pool.options);
      // Driver mempertahankan bentuk aslinya (huruf/trailing dot); validasi
      // memakai bentuk ternormalisasi yang sama.
      expect(
        client.connectionParameters.host?.toLowerCase().replace(/\.$/, ''),
      ).toBe(resolved.host);
      expect(client.connectionParameters.ssl).toEqual(testCase.ssl);
      await mod.closePool();
    }
  });
});

describe('kesetaraan host startup dan driver (GC-R6-01)', () => {
  /**
   * Escape rusak di path dapat membuat `pg-connection-string` membaca host
   * berbeda dari `new URL()` (mis. host IPv6 di query atau authority
   * ter-encode), atau melempar `URIError` saat `new Client()`. Semua harus
   * ditolak sebelum listen.
   */
  it('menolak escape persen rusak sebelum pg.Client dibuat', async () => {
    const malformed = [
      // Escape tidak lengkap di akhir path (r6: lolos lalu URIError di driver).
      'postgresql://u:p@localhost:5432/db%2',
      'postgresql://u:p@localhost:5432/db%',
      // Escape tidak valid di path (r6: driver memakai host query yang berbeda).
      'postgresql://u:p@localhost:5432/db%zz',
      'postgresql://u:p@localhost:5432/db%zz?host=%3A%3A1',
      // Escape heksadesimal valid tetapi UTF-8 rusak: driver melempar URIError.
      'postgresql://u:p@localhost:5432/db%E0%A4',
    ];

    for (const DATABASE_URL of malformed) {
      const mod = await loadClient({ DATABASE_URL, DATABASE_SSL: 'auto' });

      expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
        mod.DatabaseTlsConfigError,
      );
      expect(() => mod.getPool()).toThrowError(mod.DatabaseTlsConfigError);
    }
  });

  it('pesan error escape rusak tersanitasi tanpa URL/host/kredensial', async () => {
    const mod = await loadClient({
      DATABASE_URL:
        'postgresql://u:supersecret@localhost:5432/db%zz?host=%3A%3A1',
      DATABASE_SSL: 'auto',
    });

    try {
      mod.validateDatabaseTlsConfig();
      throw new Error('seharusnya gagal');
    } catch (error) {
      expect(error).toBeInstanceOf(mod.DatabaseTlsConfigError);
      const message = (error as Error).message;
      expect(message).not.toContain('supersecret');
      expect(message).not.toContain('localhost');
      expect(message).not.toContain('postgresql://');
      expect(message).not.toContain('%3A');
    }
  });

  it('host tervalidasi identik dengan connectionParameters.host driver', async () => {
    const cases = [
      {
        url: 'postgresql://u:p@localhost:5432/db?host=%3A%3A1',
        host: '::1',
      },
      {
        url: 'postgresql://u:p@localhost:5432/db?host=::1',
        host: '::1',
      },
      {
        url: 'postgresql://u:p@db.%73upabase.co:5432/db',
        host: 'db.supabase.co',
      },
    ] as const;

    for (const testCase of cases) {
      const mod = await loadClient({
        DATABASE_URL: testCase.url,
        DATABASE_SSL: 'auto',
      });
      const resolved = mod.resolveDatabaseTls(
        testCase.url,
        'auto',
        '0',
        false,
      );
      expect(resolved.host).toBe(testCase.host);

      // Opsi pool produksi: host yang dibaca driver harus persis sama dengan
      // host yang divalidasi startup.
      const pool = mod.getPool();
      const client = new Client(pool.options);
      expect(client.connectionParameters.host).toBe(testCase.host);
      await mod.closePool();
    }
  });
});

describe('trailing dot IPv6 vs hostname DNS (GC-R6-02)', () => {
  it('menolak literal IPv6 ber-trailing dot sebelum listen', async () => {
    const cases = [
      'postgresql://u:p@localhost:5432/db?host=::1.',
      'postgresql://u:p@localhost:5432/db?host=%3A%3A1.',
    ];

    for (const DATABASE_URL of cases) {
      const mod = await loadClient({ DATABASE_URL, DATABASE_SSL: 'auto' });

      expect(() => mod.validateDatabaseTlsConfig()).toThrowError(
        /literal IPv6 dengan trailing dot/,
      );
      expect(() => mod.getPool()).toThrowError(
        /literal IPv6 dengan trailing dot/,
      );
    }
  });

  it('menerima hostname DNS ber-trailing dot dan driver mempertahankan dot', async () => {
    const url = 'postgresql://u:p@db.contoh.test.:5432/db';
    const mod = await loadClient({ DATABASE_URL: url, DATABASE_SSL: 'auto' });
    const resolved = mod.resolveDatabaseTls(url, 'auto', '0', false);

    // Normalisasi hanya untuk deteksi host terkelola; driver tetap menerima
    // bentuk FQDN asli beserta titik akhirnya.
    expect(resolved.host).toBe('db.contoh.test');
    const pool = mod.getPool();
    const client = new Client(pool.options);
    expect(client.connectionParameters.host).toBe('db.contoh.test.');
    await mod.closePool();
  });

  it('menerima IPv6 tanpa trailing dot dan driver memakai literal yang sama', async () => {
    const url = 'postgresql://u:p@localhost:5432/db?host=::1';
    const mod = await loadClient({ DATABASE_URL: url, DATABASE_SSL: 'auto' });
    const resolved = mod.resolveDatabaseTls(url, 'auto', '0', false);

    expect(resolved.host).toBe('::1');
    const pool = mod.getPool();
    const client = new Client(pool.options);
    expect(client.connectionParameters.host).toBe('::1');
    await mod.closePool();
  });
});
