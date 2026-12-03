import { isIP } from 'node:net';
import { Client, Pool } from 'pg';
import { getEnv, type Env } from '../config/env';

let pool: Pool | null = null;

/**
 * Snapshot konfigurasi efektif. Validasi startup dan `getPool()` memakai objek
 * yang sama, sehingga client baru tidak membaca ulang environment (mis.
 * `PGSSLNEGOTIATION`) dan memilih kebijakan yang berbeda dari yang telah
 * diperiksa sebelum `listen()`.
 */
let resolvedTlsConfig: ResolvedDatabaseTls | null = null;

/** Parameter URL yang mengubah kebijakan TLS. Semuanya dihapus dari connection string. */
const TLS_QUERY_PARAMS = [
  'sslmode',
  // Driver memetakan ?ssl=true|false|no-verify menjadi opsi ssl dan menimpanya
  // di atas opsi eksplisit; parameter ini selalu ditolak.
  'ssl',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslcrl',
  'sslpassword',
  'uselibpqcompat',
  'sslnegotiation',
] as const;

/** Parameter yang memuat berkas/material lain; tidak didukung lewat URL. */
const REJECTED_TLS_QUERY_PARAMS = TLS_QUERY_PARAMS.filter(
  (name) => name !== 'sslmode',
);

const KNOWN_SSL_MODES = [
  'disable',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
  'no-verify',
] as const;

type KnownSslMode = (typeof KNOWN_SSL_MODES)[number];

/** Skema URL yang diterima driver PostgreSQL; skema lain bukan koneksi database. */
const ALLOWED_DATABASE_PROTOCOLS = ['postgres:', 'postgresql:'] as const;

/**
 * Nilai sslnegotiation yang benar-benar diterima pg 8 (lihat
 * connection-parameters.js). Nilai lain membuat pg melempar error saat Client
 * dibuat, yaitu setelah listen; karena itu divalidasi lebih awal.
 */
const ALLOWED_SSL_NEGOTIATION = ['postgres', 'direct'] as const;
type SslNegotiation = (typeof ALLOWED_SSL_NEGOTIATION)[number];

const MANAGED_TLS_DOMAINS = ['supabase.co', 'supabase.com'] as const;

/**
 * Aturan hostname RFC 1123: label 1–63 karakter, alfanumerik dan tanda hubung,
 * tidak diawali/diakiri tanda hubung. Host TCP yang valid adalah hostname ini
 * atau alamat IPv4/IPv6; selain itu ditolak sebelum listen.
 */
const HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const MAX_HOSTNAME_LENGTH = 253;

/** Karakter kontrol dan spasi tidak pernah valid pada host TCP. */
function hasControlCharacterOrSpace(host: string): boolean {
  for (const character of host) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type DatabaseTlsMode = Env['DATABASE_SSL'];
export type DatabaseTlsVerification = 'none' | 'full';

export interface ResolvedDatabaseTls {
  /** Opsi yang benar-benar diteruskan ke `pg.Pool`/`pg.Client`. */
  ssl: false | { rejectUnauthorized: boolean };
  /** Apakah rantai sertifikat dan hostname diverifikasi. */
  verification: DatabaseTlsVerification;
  /**
   * Nilai negosiasi TLS yang telah divalidasi dan diteruskan eksplisit ke
   * driver. Default `postgres` bila `PGSSLNEGOTIATION` tidak tersedia.
   */
  sslnegotiation: SslNegotiation;
  /**
   * Host efektif driver setelah decode seperti pg-connection-string, lowercase,
   * dan trailing dot dinormalkan. Nilai inilah yang divalidasi sebagai
   * hostname/IP TCP dan dipakai untuk deteksi host terkelola.
   */
  host: string;
  /** Connection string tanpa parameter TLS; satu-satunya sumber kebijakan TLS adalah env. */
  connectionString: string;
}

/** Konfigurasi TLS database tidak konsisten; pesan tidak memuat URL atau kredensial. */
export class DatabaseTlsConfigError extends Error {
  readonly code = 'DATABASE_TLS_CONFIG_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseTlsConfigError';
  }
}

/**
 * Runtime ketat: `NODE_ENV=production` eksplisit atau penanda runtime Render
 * (`RENDER=true` yang disuntikkan platform). Keduanya memakai kebijakan TLS
 * yang sama agar deployment Render tidak lolos dengan TLS lemah hanya karena
 * NODE_ENV tidak diset ke production.
 */
export function isStrictTlsRuntime(
  env: Pick<Env, 'NODE_ENV' | 'RENDER'>,
): boolean {
  return env.NODE_ENV === 'production' || env.RENDER === 'true';
}

/**
 * Membaca PGSSLNEGOTIATION dengan semantik driver (nilai mentah, tanpa trim /
 * lowercase). Nilai yang tidak dikenal ditolak di sini agar startup gagal
 * sebelum listen; pesan hanya menyebut nama key, bukan nilai mentahnya.
 * Bila key tidak tersedia, dipakai default driver `postgres` agar nilai yang
 * telah divalidasi selalu dapat diteruskan eksplisit ke `pg.Client`.
 */
function readSslNegotiation(): SslNegotiation {
  const raw = process.env.PGSSLNEGOTIATION;
  if (raw === undefined) return 'postgres';
  if ((ALLOWED_SSL_NEGOTIATION as readonly string[]).includes(raw)) {
    return raw as SslNegotiation;
  }
  throw new DatabaseTlsConfigError(
    'PGSSLNEGOTIATION tidak valid; nilai yang didukung hanya "postgres" atau "direct"',
  );
}

/**
 * URL harus memakai escape persen dua digit heksadesimal. Escape rusak (mis.
 * `%2`, `%zz`) dapat membuat `pg-connection-string` memproses string berbeda
 * dari resolver, atau baru melempar `URIError` saat `new Client()`; karena itu
 * ditolak sebelum listen. Pesan tidak memuat nilai URL mentah.
 */
function assertWellFormedPercentEscapes(connectionString: string): void {
  for (let index = 0; index < connectionString.length; index += 1) {
    if (connectionString[index] !== '%') continue;
    const escape = connectionString.slice(index + 1, index + 3);
    if (!/^[0-9a-f]{2}$/i.test(escape)) {
      throw new DatabaseTlsConfigError(
        'DATABASE_URL memuat escape persen yang tidak lengkap/tidak valid; gunakan escape URL dua digit heksadesimal',
      );
    }
    index += 2;
  }
}

/**
 * Memvalidasi host efektif sebagai hostname atau alamat IP TCP yang valid,
 * tanpa DNS lookup maupun koneksi database. Menolak: path unix socket,
 * karakter kontrol/spasi, hostname yang sekaligus memuat port, karakter
 * hostname terlarang, host yang kosong setelah normalisasi trailing dot, dan
 * literal IPv6 ber-trailing dot. Trailing dot pada hostname DNS tetap sah.
 * Nilai input mentah tidak pernah dicetak ke pesan error.
 */
function validateEffectiveHost(host: string): string {
  if (hasControlCharacterOrSpace(host)) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif dengan karakter kontrol atau spasi; host TCP yang valid diperlukan',
    );
  }
  if (host.includes('/') || host.includes('\\')) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif berupa path unix socket; host TCP diperlukan',
    );
  }

  // Satu trailing dot adalah bentuk FQDN yang sah untuk hostname DNS
  // (mis. "db.example.com."), tetapi bukan bentuk sah untuk literal IP.
  const hasTrailingDot = host.endsWith('.');
  const withoutTrailingDot = hasTrailingDot ? host.slice(0, -1) : host;
  if (withoutTrailingDot === '') {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif yang kosong setelah normalisasi; host TCP yang valid diperlukan',
    );
  }

  const ipVersion = isIP(withoutTrailingDot);
  if (ipVersion !== 0) {
    if (ipVersion === 6 && hasTrailingDot) {
      throw new DatabaseTlsConfigError(
        'DATABASE_URL memuat host efektif berupa literal IPv6 dengan trailing dot; alamat IP tidak boleh diakhiri titik',
      );
    }
    return normalizeHostname(host);
  }

  // Alamat IPv6 sudah tertangani isIP(); titik dua yang tersisa berarti
  // hostname dan port digabung dalam satu nilai host.
  if (withoutTrailingDot.includes(':')) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif yang menggabungkan hostname dan port; host TCP tanpa port diperlukan',
    );
  }
  if (withoutTrailingDot.length > MAX_HOSTNAME_LENGTH) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif yang melebihi panjang hostname maksimum',
    );
  }
  const labels = withoutTrailingDot.split('.');
  if (!labels.every((part) => HOSTNAME_LABEL_PATTERN.test(part))) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat host efektif yang bukan hostname atau alamat IP TCP yang valid',
    );
  }
  return normalizeHostname(host);
}

function isManagedTlsHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return MANAGED_TLS_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

function parseSslMode(raw: string): KnownSslMode {
  const mode = raw.trim().toLowerCase();
  if (!(KNOWN_SSL_MODES as readonly string[]).includes(mode)) {
    throw new DatabaseTlsConfigError(
      `DATABASE_URL memuat sslmode tidak dikenal (hanya ${KNOWN_SSL_MODES.join(', ')} yang didukung)`,
    );
  }
  return mode as KnownSslMode;
}

/**
 * Membaca sslmode dengan semantik driver: nama parameter sudah didekode oleh
 * URLSearchParams (termasuk nama ter-encode), dan nilai ganda yang bertentangan
 * ditolak agar validasi tidak memakai nilai yang berbeda dari driver.
 */
function readSslMode(url: URL): KnownSslMode | undefined {
  const values = url.searchParams
    .getAll('sslmode')
    .map((value) => value.trim().toLowerCase());
  if (values.length === 0) return undefined;
  const nonEmpty = values.filter((value) => value !== '');
  if (nonEmpty.length === 0) return undefined;
  if (nonEmpty.length !== values.length) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat sslmode kosong dan sslmode bernilai sekaligus',
    );
  }
  if (new Set(nonEmpty).size > 1) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat beberapa nilai sslmode yang bertentangan',
    );
  }
  return parseSslMode(nonEmpty[nonEmpty.length - 1]);
}

/**
 * Semantik query `host` r6 dipertahankan: nilai kosong dan bernilai sekaligus,
 * atau beberapa nilai berbeda, ditolak karena driver hanya memakai nilai
 * terakhir sehingga identitas host bisa ambigu.
 */
function assertUnambiguousHostParameters(url: URL): void {
  const hostValues = url.searchParams.getAll('host');
  if (hostValues.length === 0) return;

  const nonEmpty = hostValues.filter((value) => value !== '');
  if (nonEmpty.length === 0) return;
  if (nonEmpty.length !== hostValues.length) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat parameter host kosong dan host bernilai sekaligus',
    );
  }
  if (new Set(nonEmpty).size > 1) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL memuat beberapa nilai host yang bertentangan',
    );
  }
}

/**
 * Host efektif yang benar-benar dipakai driver, dibaca dari parser `pg`
 * sendiri (`pg-connection-string`) tanpa koneksi, DNS lookup, atau query.
 * Ini memastikan validasi startup dan opsi pool memakai satu hasil parse yang
 * sama, termasuk preprocessing escape/space dan perilaku `decodeURI` yang
 * dapat berbeda dari `new URL()` biasa. Error apa pun dari parser driver
 * (mis. `URIError` karena escape tidak valid) diubah menjadi pesan tersanitasi.
 */
function readDriverEffectiveHost(connectionString: string): string {
  let host: string | undefined;
  try {
    const client = new Client({
      connectionString,
      // Nilai eksplisit agar parser tidak membaca environment driver; opsi ini
      // hanya untuk membangun ConnectionParameters, bukan membuka koneksi.
      ssl: false,
      sslnegotiation: 'postgres',
    });
    // `connectionParameters` tersedia saat runtime di `pg.Client`, tetapi tidak
    // dideklarasikan oleh @types/pg; cast sempit agar tetap type-safe.
    const parameters = (
      client as unknown as { connectionParameters: { host?: string } }
    ).connectionParameters;
    host = parameters.host;
  } catch {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL tidak dapat diparse secara konsisten oleh driver PostgreSQL; periksa escape URL dan format connection string',
    );
  }
  if (typeof host !== 'string' || host === '') {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL tidak memiliki host TCP yang dapat dipakai driver PostgreSQL',
    );
  }
  return host;
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

/**
 * Menentukan satu kebijakan TLS efektif dari env + connection string.
 *
 * Presedensi:
 * 1. `DATABASE_SSL` adalah kebijakan utama; runtime ketat
 *    (`NODE_ENV=production` atau `RENDER=true`) mewajibkan `require` +
 *    verifikasi agar konfigurasi yang hilang/melemah gagal eksplisit.
 * 2. Parameter TLS lain di URL (sslmode, ssl, sslrootcert, uselibpqcompat, ...)
 *    tidak pernah diteruskan ke driver; nilainya hanya dipakai untuk validasi
 *    konflik, dan `ssl` selalu ditolak karena dapat menimpa opsi eksplisit.
 * 3. `rejectUnauthorized` selalu eksplisit sehingga default `PGSSLMODE` dari
 *    environment driver tidak dapat mengubah kebijakan aplikasi.
 * 4. Host efektif dibaca dari parser driver (`pg-connection-string`) atas
 *    connection string yang sudah dibersihkan dari parameter TLS, sehingga
 *    host yang divalidasi adalah host yang benar-benar dipakai `pg.Client`.
 *    Escape persen rusak ditolak lebih awal karena dapat membuat parser driver
 *    membaca host berbeda atau gagal setelah listen.
 *
 * Perilaku driver: pg 8.23.1 (pg-connection-string 2.14.1) memperlakukan
 * sslmode=require/prefer/verify-ca/verify-full sebagai alias verify-full
 * (verifikasi rantai + hostname), sedangkan no-verify = TLS tanpa verifikasi.
 */
export function resolveDatabaseTls(
  connectionString: string,
  mode: DatabaseTlsMode,
  rejectUnauthorized: Env['DATABASE_SSL_REJECT_UNAUTHORIZED'],
  strictRuntime = false,
): ResolvedDatabaseTls {
  // Escape rusak dapat membuat parser driver membaca host berbeda dari
  // resolver, atau gagal (`URIError`) setelah listen; tolak lebih awal.
  assertWellFormedPercentEscapes(connectionString);

  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL tidak dapat diparse sebagai URL PostgreSQL; gunakan format postgresql://user:password@host:port/database',
    );
  }
  if (
    !(ALLOWED_DATABASE_PROTOCOLS as readonly string[]).includes(url.protocol)
  ) {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL harus memakai skema postgres:// atau postgresql://',
    );
  }
  if (url.hostname === '') {
    throw new DatabaseTlsConfigError(
      'DATABASE_URL harus memakai koneksi TCP dengan hostname (unix socket tidak didukung pada konfigurasi TLS ini)',
    );
  }

  for (const name of REJECTED_TLS_QUERY_PARAMS) {
    if (url.searchParams.has(name)) {
      throw new DatabaseTlsConfigError(
        `DATABASE_URL memuat parameter TLS "${name}" yang tidak didukung; atur kebijakan TLS lewat DATABASE_SSL/DATABASE_SSL_REJECT_UNAUTHORIZED dan CA lewat NODE_EXTRA_CA_CERTS`,
      );
    }
  }

  const sslMode = readSslMode(url);
  // Semantik query host r6 (ambigu ditolak) divalidasi pada URL asli, lalu
  // parameter TLS dihapus dan host efektif dibaca dari parser driver atas
  // connection string yang benar-benar akan diteruskan ke `pg.Pool`.
  assertUnambiguousHostParameters(url);
  for (const name of TLS_QUERY_PARAMS) {
    url.searchParams.delete(name);
  }
  const sanitizedConnectionString = url.toString();
  const effectiveHost = validateEffectiveHost(
    readDriverEffectiveHost(sanitizedConnectionString),
  );
  const managedHost = isManagedTlsHost(effectiveHost);
  const strictEnv = rejectUnauthorized === '1';

  // Render berjalan dengan NODE_ENV=production dan menyuntikkan RENDER=true.
  // Konfigurasi TLS yang hilang (default auto/0) atau melemah tidak boleh lolos,
  // termasuk ke host non-Supabase.
  if (strictRuntime && mode !== 'require') {
    throw new DatabaseTlsConfigError(
      'NODE_ENV=production atau RENDER=true mewajibkan DATABASE_SSL=require; nilai auto/disable ditolak',
    );
  }
  if (strictRuntime && !strictEnv) {
    throw new DatabaseTlsConfigError(
      'NODE_ENV=production atau RENDER=true mewajibkan DATABASE_SSL_REJECT_UNAUTHORIZED=1',
    );
  }

  if (mode === 'disable') {
    // Pasangan disable + sslmode=disable konsisten untuk DB lokal non-produksi;
    // mode lain pada URL tetap dianggap konflik.
    if (sslMode !== undefined && sslMode !== 'disable') {
      throw new DatabaseTlsConfigError(
        `DATABASE_SSL=disable bertentangan dengan sslmode=${sslMode} pada DATABASE_URL`,
      );
    }
    if (managedHost) {
      throw new DatabaseTlsConfigError(
        'DATABASE_SSL=disable tidak diizinkan untuk host Supabase yang mewajibkan TLS',
      );
    }
  }

  if (mode === 'require' && sslMode === 'disable') {
    throw new DatabaseTlsConfigError(
      'DATABASE_SSL=require bertentangan dengan sslmode=disable pada DATABASE_URL',
    );
  }

  if (mode === 'require' && strictEnv) {
    const weakerModes: KnownSslMode[] = ['disable', 'no-verify', 'prefer'];
    if (sslMode !== undefined && weakerModes.includes(sslMode)) {
      throw new DatabaseTlsConfigError(
        `DATABASE_SSL=require dengan DATABASE_SSL_REJECT_UNAUTHORIZED=1 bertentangan dengan sslmode=${sslMode} yang melemahkan verifikasi`,
      );
    }
  }

  let tlsEnabled: boolean;
  let verification: DatabaseTlsVerification;

  if (mode === 'disable') {
    tlsEnabled = false;
    verification = 'none';
  } else if (mode === 'require') {
    tlsEnabled = true;
    verification =
      strictEnv || (sslMode !== undefined && sslMode.startsWith('verify'))
        ? 'full'
        : 'none';
  } else if (sslMode === 'disable') {
    if (managedHost) {
      throw new DatabaseTlsConfigError(
        'DATABASE_URL memakai sslmode=disable untuk host Supabase yang mewajibkan TLS',
      );
    }
    tlsEnabled = false;
    verification = 'none';
  } else if (sslMode !== undefined) {
    tlsEnabled = true;
    verification = sslMode === 'no-verify' ? 'none' : 'full';
  } else if (managedHost) {
    tlsEnabled = true;
    verification = strictEnv ? 'full' : 'none';
  } else {
    tlsEnabled = false;
    verification = 'none';
  }

  // PGSSLNEGOTIATION dibaca pg langsung dari process.env (bukan dari URL) pada
  // saat Client dibuat; nilainya divalidasi dan ikut menjadi bagian snapshot
  // konfigurasi agar client baru tidak membaca ulang environment setelah
  // startup. Kompatibilitasnya dengan kebijakan TLS efektif juga divalidasi di
  // sini supaya kegagalan driver tidak baru muncul setelah listen.
  const sslNegotiation = readSslNegotiation();
  if (sslNegotiation === 'direct' && !tlsEnabled) {
    throw new DatabaseTlsConfigError(
      'PGSSLNEGOTIATION=direct memerlukan TLS aktif; aktifkan DATABASE_SSL=require atau sslmode yang meminta TLS',
    );
  }

  return {
    ssl: tlsEnabled ? { rejectUnauthorized: verification === 'full' } : false,
    verification,
    sslnegotiation: sslNegotiation,
    host: effectiveHost,
    connectionString: sanitizedConnectionString,
  };
}

/**
 * Memvalidasi kebijakan TLS database sebelum server listen. Tidak membuka
 * koneksi, handshake, atau query; konfigurasi produksi yang hilang/melemah
 * dihentikan dengan pesan tersanitasi.
 */
function resolveTlsFromEnv(env: Env): ResolvedDatabaseTls {
  return resolveDatabaseTls(
    env.DATABASE_URL,
    env.DATABASE_SSL,
    env.DATABASE_SSL_REJECT_UNAUTHORIZED,
    isStrictTlsRuntime(env),
  );
}

/**
 * Snapshot konfigurasi efektif untuk proses ini. Resolver hanya dijalankan
 * sekali, sehingga validasi startup dan pool memakai opsi driver yang sama
 * walau environment berubah setelah startup (mis. `PGSSLNEGOTIATION`).
 */
function getResolvedTlsConfig(): ResolvedDatabaseTls {
  resolvedTlsConfig ??= resolveTlsFromEnv(getEnv());
  return resolvedTlsConfig;
}

/** Validasi startup dan getPool() memakai kebijakan + opsi driver yang sama. */
export function validateDatabaseTlsConfig(): void {
  getResolvedTlsConfig();
}

export function getPool(): Pool {
  if (pool === null) {
    const tls = getResolvedTlsConfig();
    pool = new Pool({
      connectionString: tls.connectionString,
      ssl: tls.ssl,
      // Diteruskan eksplisit dari snapshot; `pg` akan memakai nilai environment
      // terbaru bila opsi ini tidak diberikan.
      sslnegotiation: tls.sslnegotiation,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool !== null) {
    await pool.end();
    pool = null;
  }
}
