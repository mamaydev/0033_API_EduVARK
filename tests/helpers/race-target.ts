import { Client } from 'pg';

/**
 * Target PostgreSQL untuk regresi konkurensi. Guard membaca konfigurasi efektif
 * dari parser driver `pg`, bukan hanya bagian utama URL: parameter seperti
 * `host`/`port` dapat mengubah tujuan yang benar-benar dipakai driver.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const DATABASE_SUFFIX = '_test';
const TARGET_OVERRIDE_PARAMS = [
  'host',
  'hostaddr',
  'port',
  'dbname',
  'database',
] as const;
const TLS_PARAMS = [
  'sslmode',
  'ssl',
  'sslrootcert',
  'sslcert',
  'sslkey',
  'sslcrt',
  'sslpassword',
  'uselibpqcompat',
  'sslnegotiation',
] as const;

export class DisposableRaceTargetError extends Error {
  readonly code = 'RACE_TARGET_REJECTED';

  constructor(message: string) {
    super(message);
    this.name = 'DisposableRaceTargetError';
  }
}

export class UnsafeRaceTargetError extends Error {
  readonly code = 'RACE_TARGET_UNSAFE';

  constructor(display: string, reason: string) {
    super(
      'Target regresi konkurensi ditandai belum aman: ' +
        display +
        '. Alasan: ' +
        reason,
    );
    this.name = 'UnsafeRaceTargetError';
  }
}

export interface EffectiveConnection {
  connectionString: string;
  database: string;
  host: string;
  port: number;
}

export interface RaceTarget extends EffectiveConnection {
  /** Identitas tanpa kredensial untuk registry dan laporan. */
  key: string;
  display: string;
}

function normalizeHost(host: string): string {
  const lower = host.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function readUrl(connectionString: string): URL {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new DisposableRaceTargetError(
      'DATABASE_URL bukan URL PostgreSQL yang valid.',
    );
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new DisposableRaceTargetError(
      'DATABASE_URL harus memakai skema postgres:// atau postgresql://.',
    );
  }
  if (!url.hostname) {
    throw new DisposableRaceTargetError(
      'DATABASE_URL harus memakai host TCP, bukan unix socket.',
    );
  }
  return url;
}

/**
 * Membaca host/port/database efektif dari `pg.Client.connectionParameters`
 * tanpa connect. Nilai efektif harus sama dengan bagian utama URL; selisih
 * berarti ada parameter yang mengubah tujuan dan target ditolak.
 */
export function readEffectiveConnection(
  connectionString: string,
): EffectiveConnection {
  const url = readUrl(connectionString);
  const mainHost = normalizeHost(url.hostname);
  const mainPort = url.port ? Number(url.port) : 5432;
  const mainDatabase = decodeURIComponent(url.pathname.replace(/^\//, ''));

  if (!Number.isSafeInteger(mainPort) || mainPort < 1 || mainPort > 65535) {
    throw new DisposableRaceTargetError(
      'DATABASE_URL memuat port PostgreSQL yang tidak valid.',
    );
  }
  if (!mainDatabase) {
    throw new DisposableRaceTargetError(
      'DATABASE_URL harus memuat nama database.',
    );
  }

  let effectiveHost: string;
  let effectivePort: number;
  let effectiveDatabase: string;
  try {
    const client = new Client({
      connectionString,
      ssl: false,
      sslnegotiation: 'postgres',
    });
    const parameters = (
      client as unknown as {
        connectionParameters: {
          host?: string;
          port?: number | string;
          database?: string;
        };
      }
    ).connectionParameters;
    effectiveHost = normalizeHost(String(parameters.host ?? ''));
    effectivePort = Number(parameters.port);
    effectiveDatabase = String(parameters.database ?? '');
  } catch {
    throw new DisposableRaceTargetError(
      'DATABASE_URL tidak dapat diparse secara konsisten oleh driver PostgreSQL.',
    );
  }

  if (!effectiveHost || !Number.isSafeInteger(effectivePort)) {
    throw new DisposableRaceTargetError(
      'Driver PostgreSQL tidak menghasilkan host/port efektif yang valid.',
    );
  }
  if (!effectiveDatabase) {
    throw new DisposableRaceTargetError(
      'Driver PostgreSQL tidak menghasilkan nama database efektif.',
    );
  }

  if (
    effectiveHost !== mainHost ||
    effectivePort !== mainPort ||
    effectiveDatabase !== mainDatabase
  ) {
    throw new DisposableRaceTargetError(
      'DATABASE_URL memuat parameter yang mengubah target efektif driver ' +
        '(host/port/database); gunakan bagian utama URL tanpa override tujuan.',
    );
  }

  // Buang override tujuan dan parameter TLS agar koneksi lifecycle memakai
  // target yang sama secara deterministik. Kredensial tetap dipertahankan.
  const sanitized = new URL(connectionString);
  for (const name of [...TARGET_OVERRIDE_PARAMS, ...TLS_PARAMS]) {
    sanitized.searchParams.delete(name);
  }

  return {
    connectionString: sanitized.toString(),
    database: effectiveDatabase,
    host: effectiveHost,
    port: effectivePort,
  };
}

/**
 * Guard utama. `ALLOW_TEST_DB_RESET` tidak pernah dibaca: variabel itu bukan
 * pengecualian untuk suite konkurensi.
 */
export function resolveDisposableRaceTarget(
  env: NodeJS.ProcessEnv = process.env,
): RaceTarget {
  if (env.NODE_ENV !== 'test') {
    throw new DisposableRaceTargetError(
      'Regresi konkurensi hanya boleh berjalan dengan NODE_ENV=test.',
    );
  }
  if (env.RENDER === 'true' || env.RENDER === '1') {
    throw new DisposableRaceTargetError(
      'Regresi konkurensi menolak runtime Render; gunakan PostgreSQL lokal disposable.',
    );
  }

  const raw = env.DATABASE_URL;
  if (!raw) {
    throw new DisposableRaceTargetError(
      'DATABASE_URL wajib diisi untuk regresi konkurensi.',
    );
  }

  const effective = readEffectiveConnection(raw);
  if (!LOCAL_HOSTS.has(effective.host)) {
    throw new DisposableRaceTargetError(
      'Regresi konkurensi menolak host non-lokal "' +
        effective.host +
        '"; gunakan localhost, 127.0.0.1, atau ::1.',
    );
  }
  if (!effective.database.endsWith(DATABASE_SUFFIX)) {
    throw new DisposableRaceTargetError(
      'Regresi konkurensi menolak database "' +
        effective.database +
        '"; nama database wajib berakhiran _test.',
    );
  }

  const key =
    effective.host + ':' + effective.port + '/' + effective.database;
  return {
    ...effective,
    key,
    display:
      'postgresql://' +
      effective.host +
      ':' +
      effective.port +
      '/' +
      effective.database,
  };
}

/**
 * Memastikan pool aplikasi memakai target efektif yang sama. Tidak membuka
 * koneksi; hanya membaca connection string yang sudah dipakai pool.
 */
export function assertPoolTarget(
  target: RaceTarget,
  pool: { options: { connectionString?: string } },
): void {
  const connectionString = pool.options.connectionString;
  if (!connectionString) {
    throw new DisposableRaceTargetError(
      'Pool aplikasi tidak menyimpan connection string yang dapat divalidasi.',
    );
  }
  const poolTarget = readEffectiveConnection(connectionString);
  if (
    poolTarget.host !== target.host ||
    poolTarget.port !== target.port ||
    poolTarget.database !== target.database
  ) {
    throw new DisposableRaceTargetError(
      'Pool aplikasi mengarah ke target berbeda dari target regresi konkurensi.',
    );
  }
}

const unsafeTargets = new Map<string, string>();

function sanitizeReason(reason: string): string {
  return reason.replace(/\s+/g, ' ').trim().slice(0, 800);
}

export function isTargetUnsafe(target: RaceTarget): string | null {
  return unsafeTargets.get(target.key) ?? null;
}

export function assertTargetSafe(target: RaceTarget): void {
  const reason = isTargetUnsafe(target);
  if (reason) throw new UnsafeRaceTargetError(target.display, reason);
}

export function markTargetUnsafe(target: RaceTarget, reason: string): void {
  unsafeTargets.set(target.key, sanitizeReason(reason));
}

/** Cek registry proses tanpa membuka koneksi; dipakai sebelum pool connect. */
export function assertConnectionStringSafeInMemory(
  connectionString: string,
): void {
  const effective = readEffectiveConnection(connectionString);
  const key =
    effective.host + ':' + effective.port + '/' + effective.database;
  const reason = unsafeTargets.get(key);
  if (reason) {
    throw new UnsafeRaceTargetError(
      'postgresql://' +
        effective.host +
        ':' +
        effective.port +
        '/' +
        effective.database,
      reason,
    );
  }
}

/** Hanya untuk unit test; tidak membersihkan penanda persisten di database. */
export function clearUnsafeTargetRegistry(): void {
  unsafeTargets.clear();
}

export const UNSAFE_TARGET_TABLE = 'test_race_unsafe_targets';

export interface TargetQueryClient {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[] }>;
}

function isUndefinedTable(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '42P01'
  );
}

export async function readUnsafeMarker(
  client: TargetQueryClient,
  targetKey: string,
): Promise<string | null> {
  try {
    const result = await client.query<{ reason: string }>(
      `SELECT reason FROM ${UNSAFE_TARGET_TABLE} WHERE target_key = $1`,
      [targetKey],
    );
    return result.rows[0]?.reason ?? null;
  } catch (error) {
    if (isUndefinedTable(error)) return null;
    throw error;
  }
}

export async function writeUnsafeMarker(
  client: TargetQueryClient,
  target: RaceTarget,
  reason: string,
): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${UNSAFE_TARGET_TABLE} (
      target_key text PRIMARY KEY,
      reason     text NOT NULL,
      marked_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
  await client.query(
    `
      INSERT INTO ${UNSAFE_TARGET_TABLE} (target_key, reason)
      VALUES ($1, $2)
      ON CONFLICT (target_key)
      DO UPDATE SET reason = EXCLUDED.reason, marked_at = now()
    `,
    [target.key, sanitizeReason(reason)],
  );
}

/**
 * Dipakai suite lain sebelum TRUNCATE. Penanda persisten mencegah suite yang
 * memakai database sama mereset target yang ditinggalkan dalam keadaan tidak
 * aman oleh regresi konkurensi.
 */
export async function assertConnectionStringNotMarkedUnsafe(
  client: TargetQueryClient,
  connectionString: string,
): Promise<void> {
  const effective = readEffectiveConnection(connectionString);
  const key =
    effective.host + ':' + effective.port + '/' + effective.database;
  const reason = await readUnsafeMarker(client, key);
  if (reason) {
    throw new UnsafeRaceTargetError(
      'postgresql://' +
        effective.host +
        ':' +
        effective.port +
        '/' +
        effective.database,
      reason,
    );
  }
}
