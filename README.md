# EduVARK Backend

REST API EduVARK: **Express 5 + TypeScript + PostgreSQL 17**. Repo ini terpisah dari
repo Android `0033_EduVARK`.

## Arsitektur singkat

- `src/server.ts` — bootstrap HTTP, graceful shutdown, worker pembersihan objek dan
  rekonsiliasi Ganti File.
- `src/app.ts` — middleware (request id, logging, helmet, CORS, rate limit, guard versi
  klien) dan pemasangan seluruh router.
- `src/modules/**` — auth, admin, topics, materials, cases, assessments, analytics,
  feedback, health.
- `src/db/client.ts` — pool PostgreSQL (TLS otomatis untuk Supabase).
- `src/db/migrations/` — 5 migrasi SQL yang dikelola `src/db/migrate.ts`.
- `tests/unit`, `tests/integration` — Vitest; integrasi membutuhkan database disposable.

## Prasyarat

- Node.js 24+ dan npm 11+
- PostgreSQL 17 (lokal, container, atau Supabase)

## Setup lokal

```bash
cd backend
npm ci
cp .env.example .env
# sesuaikan DATABASE_URL dan (opsional) konfigurasi R2
npm run db:migrate
npm run db:seed-admin
npm run dev
```

Health check:

```bash
curl http://localhost:3000/health        # liveness
curl http://localhost:3000/health/ready  # database siap
```

## Environment penting

| Variabel | Keterangan |
|---|---|
| `DATABASE_URL` | Connection string PostgreSQL. Produksi memakai pooler Supabase. |
| `DATABASE_SSL` | `auto` (default lokal), `require` (Render), `disable` (DB lokal/disposable; konsisten dengan `sslmode=disable`). `NODE_ENV=production` menolak `auto`/`disable`; `?ssl=...`, `sslmode` ganda bertentangan, dan host efektif ambigu ditolak. Deteksi host mengikuti driver (query `host` terakhir/authority ter-encode). |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | `0` (TLS tanpa verifikasi) atau `1` (verifikasi rantai + hostname; Render memakai `1`). `NODE_ENV=production` mewajibkan `1`; parameter TLS di URL divalidasi, tidak diteruskan ke driver. |
| `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` | Wajib pada produksi, minimal 32 karakter dan berbeda satu sama lain. |
| `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL`, `SESSION_IDLE_TTL`, `SESSION_ABSOLUTE_TTL` | Masa berlaku token/sesi. |
| `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | Cloudflare R2 untuk materi; wajib lengkap di produksi. |
| `R2_SIGNED_URL_TTL_SECONDS` | Masa berlaku signed URL (default `300`). |
| `MAX_UPLOAD_BYTES` | Batas unggah (default `104857600`, maksimum sama). |
| `TRUST_PROXY` | Jumlah hop proxy tepercaya atau daftar IP/subnet/alias Express. Kosong/spasi = hanya alamat privat; Render memakai `1`. Daftar harus dapat dikompilasi Express (CIDR `/0` dan zone ID IPv6 non-alfanumerik ditolak). |
| `CLIENT_COMPATIBILITY_ENFORCE`, `CLIENT_MIN_VERSION` | Guard versi klien; produksi menegakkan header `x-eduvark-client-version` secara default. |

## Migrasi dan seed

Migrasi dan seed dijalankan terhadap database yang eksplisit dan aman (disposable saat
pengujian). Migrasi yang sudah diterapkan tidak boleh diubah.

```bash
DATABASE_URL="<URL_DATABASE>" npm run db:migrate
DATABASE_URL="<URL_DATABASE>" ADMIN_PASSWORD="<PASSWORD>" ADMIN_FULL_NAME="Administrator" npm run db:seed-admin
```

## Deploy (Render + Supabase + R2)

Deploy, pembuatan project cloud, pengisian secret, dan migrasi/seed adalah tugas
**Project Owner**. Prosedur lengkap ada di [`docs/handoff/GATE-C.md`](docs/handoff/GATE-C.md)
dan [`docs/handoff/GATE-D.md`](docs/handoff/GATE-D.md).

Ringkasan:

1. Supabase project (region dekat Render). Runtime memakai **shared session pooler** port
   `5432`; migrasi/seed memakai **direct** port `5432`, atau session pooler `5432` bila
   jaringan IPv4-only. Runner migrasi butuh sesi stabil karena advisory lock session-level;
   jangan memakai transaction pooler `6543`.
2. Cloudflare R2 bucket privat + API token Object Read & Write; isi `R2_*` lengkap.
   Startup tetap berjalan bila seluruh `R2_*` kosong, tetapi operasi materi gagal.
3. Render: hubungkan repo; Blueprint membaca [`render.yaml`](render.yaml) (Docker,
   health check `/health/ready`, `autoDeployTrigger: "off"`). Isi env dari file impor
   privat `0600` di luar repo: service yang sudah ada lewat **Environment → Add variable
   → Import from .env** (**Save only** bila belum deploy); Blueprint pertama kali lewat
   formulir pembuatan. Jalankan migrasi/seed lebih dulu, lalu tekan **Deploy Blueprint**.
   **Blueprint Auto Sync** adalah pengaturan terpisah untuk perubahan `render.yaml`
   berikutnya.
4. Render mewajibkan TLS terverifikasi: `DATABASE_SSL=require` dan
   `DATABASE_SSL_REJECT_UNAUTHORIZED=1`; production gagal startup bila nilai itu
   hilang/melemah. Validasi berjalan sebelum server listen tanpa membuka koneksi DB.
   Verifikasi memakai trust store bawaan Node; CA
   privat disediakan lewat `NODE_EXTRA_CA_CERTS` yang terbaca user container dan tersedia
   sebelum Node mulai.
5. `/health/ready` hanya menjalankan `SELECT 1`; verifikasi lima migrasi, seed admin, dan
   akses bucket privat R2 dilakukan sebagai langkah terpisah setelah deploy.
6. Setelah URL live, pemilik memperbarui `API_BASE_URL` release Android dan membangun APK release.

Tidak ada nilai secret di repo; secret hanya melalui environment/dashboard. Klien Android
tidak memakai CORS, sehingga `CORS_ORIGINS` boleh kosong.

## Verifikasi

```bash
npm run build
npm run typecheck
npm run lint
npm test              # integrasi hanya dengan database disposable
```

## Catatan

- Jangan commit `.env`; repo hanya memuat `.env.example` dan `.env.production.example`.
- Error envelope konsisten: `{ error: { code, message, details, requestId } }`.
- Produksi menolak start bila JWT secret kosong/sama atau konfigurasi R2 tidak lengkap.
