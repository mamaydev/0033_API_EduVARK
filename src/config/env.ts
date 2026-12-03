import 'dotenv/config';
import { isIP } from 'node:net';
import { z } from 'zod';

const emptyToUndefined = (value: unknown): unknown =>
  value === '' ? undefined : value;

const TRUST_PROXY_ALIASES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Validasi satu entri dengan aturan yang sama seperti `proxy-addr`/Express:
 * alias, IP, atau CIDR. Prefix 0 ditolak karena `proxy-addr` melempar
 * "invalid range on address" saat Express mengompilasi trust proxy.
 */
function isValidTrustProxyEntry(entry: string): boolean {
  if (TRUST_PROXY_ALIASES.has(entry)) return true;

  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;
  const version = isIP(address);
  if (version !== 4 && version !== 6) return false;
  // Node menerima zone ID IPv6 yang lebih longgar daripada ipaddr.js/proxy-addr;
  // samakan dengan driver agar nilai lolos env tidak gagal di app.set().
  if (version === 6 && address.includes('%')) {
    const zoneId = address.slice(address.indexOf('%') + 1);
    if (!/^[0-9a-z]+$/i.test(zoneId)) return false;
  }
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  const maxPrefix = version === 4 ? 32 : 128;
  const value = Number(prefix);
  return value >= 1 && value <= maxPrefix;
}

/**
 * Memvalidasi TRUST_PROXY: bilangan bulat hop yang aman, atau daftar
 * IP/subnet/alias Express. String kosong/spasi berarti default lokal.
 * Nilai tidak valid dilempar sebagai Error agar dilaporkan oleh schema env.
 */
export function parseTrustProxyValue(
  value: string | undefined,
): string | number | string[] | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;

  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (!Number.isSafeInteger(hops)) {
      throw new Error(
        'TRUST_PROXY: jumlah hop melebihi batas bilangan bulat aman',
      );
    }
    return hops;
  }

  const entries = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new Error('TRUST_PROXY: daftar alamat tidak boleh kosong');
  }
  // Jangan sertakan nilai input mentah: pesan env bisa muncul di log startup.
  for (const entry of entries) {
    if (!isValidTrustProxyEntry(entry)) {
      throw new Error(
        'TRUST_PROXY: setiap entri harus berupa IP, subnet (CIDR), atau alias Express yang valid',
      );
    }
  }
  return entries;
}

const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.string().url().optional());
const optionalSecret = z.preprocess(
  emptyToUndefined,
  z.string().min(32).optional(),
);

const EnvSchema = z
  .object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Penanda runtime Render. Platform menyuntikkan RENDER=true pada service yang
  // di-deploy lewat Render, sehingga kebijakan TLS ketat tidak bergantung pada
  // NODE_ENV yang bisa saja tidak diset. Nilai selain true/false ditolak.
  RENDER: z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const normalized = value.trim().toLowerCase();
    return normalized === '' ? undefined : normalized;
  }, z.enum(['true', 'false']).default('false')),
  DATABASE_URL: z.string().min(1),
  // TLS PostgreSQL. 'auto' menyalakan TLS untuk host terkelola (Supabase) atau
  // connection string ber-sslmode=require/verify-*; 'require' selalu TLS;
  // 'disable' mematikan TLS (hanya untuk database lokal/disposable).
  DATABASE_SSL: z.enum(['auto', 'require', 'disable']).default('auto'),
  // '0' mengikuti prosedur Gate C: sertifikat pooler Supabase tidak selalu bisa
  // divalidasi otomatis. '1' mewajibkan validasi penuh (CA lewat NODE_EXTRA_CA_CERTS).
  DATABASE_SSL_REJECT_UNAUTHORIZED: z.enum(['0', '1']).default('0'),
  JWT_ACCESS_SECRET: optionalSecret,
  JWT_REFRESH_SECRET: optionalSecret,
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL: z.string().default('12h'),
  SESSION_IDLE_TTL: z.string().default('8h'),
  SESSION_ABSOLUTE_TTL: z.string().default('12h'),
  R2_ENDPOINT: optionalUrl,
  R2_ACCESS_KEY_ID: optionalString,
  R2_SECRET_ACCESS_KEY: optionalString,
  R2_BUCKET: optionalString,
  R2_SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  PUBLIC_API_BASE_URL: optionalUrl,
  CORS_ORIGINS: optionalString,
  // Jumlah hop proxy tepercaya (bilangan bulat tidak negatif) atau daftar
  // IP/subnet/alias Express (dipisah koma). Kosong/hanya spasi = perilaku lama
  // (hanya alamat privat). Render memakai TRUST_PROXY=1.
  TRUST_PROXY: z
    .preprocess(emptyToUndefined, z.string().optional())
    .transform((value, ctx) => {
      try {
        return parseTrustProxyValue(value);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message:
            error instanceof Error ? error.message : 'TRUST_PROXY tidak valid',
        });
        return undefined;
      }
    }),
  LOCAL_STORAGE_DIR: optionalString,
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().max(104857600).default(104857600),
  // Worker penghapusan objek penyimpanan. Interval 0 mematikan worker (dipakai
  // test); percobaan pertama tetap dijalankan langsung setelah commit.
  STORAGE_DELETION_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
  STORAGE_DELETION_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  // Lease niat Ganti File. Harus lebih panjang dari durasi unggah normal agar
  // rekonsiliasi tidak menyerobot unggahan yang masih berjalan; setelah proses
  // mati, lease habis dan worker menyelesaikan berdasarkan state database.
  FILE_REPLACEMENT_LEASE_MS: z.coerce.number().int().positive().default(600_000),
  CLIENT_COMPATIBILITY_ENFORCE: z.enum(['0', '1']).optional(),
  CLIENT_MIN_VERSION: z.coerce.number().int().positive().default(2),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;

    if (!env.JWT_ACCESS_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACCESS_SECRET'],
        message: 'wajib diisi pada NODE_ENV=production',
      });
    }
    if (!env.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_SECRET'],
        message: 'wajib diisi pada NODE_ENV=production',
      });
    }
    if (
      env.JWT_ACCESS_SECRET &&
      env.JWT_REFRESH_SECRET &&
      env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_SECRET'],
        message: 'harus berbeda dari JWT_ACCESS_SECRET',
      });
    }

    const r2Values = [
      env.R2_ENDPOINT,
      env.R2_ACCESS_KEY_ID,
      env.R2_SECRET_ACCESS_KEY,
      env.R2_BUCKET,
    ];
    const filled = r2Values.filter(Boolean).length;
    if (filled > 0 && filled < r2Values.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['R2_BUCKET'],
        message: 'konfigurasi R2 harus lengkap atau dikosongkan seluruhnya',
      });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

export function parseEnv(input: NodeJS.ProcessEnv): Env {
  const parsed = EnvSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      'Invalid environment: ' + JSON.stringify(parsed.error.flatten().fieldErrors),
    );
  }
  return parsed.data;
}

let cached: Env | null = null;

export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
