# GATE C — Konfigurasi Backend untuk Render + Supabase

Dokumen ini adalah instruksi kerja untuk agent yang mengerjakan **Gate C** di workspace baru. Bacalah seluruh dokumen sebelum melakukan apa pun.

> **Status dokumen:** ini adalah **prosedur teknis, bukan otorisasi**. Aktor dan batas wewenang mengikuti `AGENTS.md` §4; `DEEPSEEK.md`/`CODEX.md` mengatur peran masing-masing. Menjalankan langkah di sini tanpa otorisasi pemilik tetap dilarang.

## 0. Konteks & Pembagian Tugas

- **Repo backend:** `https://github.com/mamaydev/0033_API_EduVARK` (branch `main`) — berisi kode Express + TypeScript EduVARK. Repo ini **terpisah** dari repo Android `0033_EduVARK`.
- **Tugas Gate C:** menyiapkan konfigurasi backend untuk Supabase + R2 + Render. **Belum wajib melakukan verifikasi end-to-end aplikasi** — itu Gate D.
- **Pembagian aktor:**
  - **Agent Executor:** persiapan lokal — patch SSL `src/db/client.ts`, `render.yaml`, pembaruan dokumentasi, checklist deploy, verifikasi lokal (build/typecheck/lint/test pada DB disposable).
  - **Project Owner:** membuat project Supabase, bucket R2, API token, service Render, mengisi secret, deploy, dan menjalankan migrasi/seed.
  - **Agent tidak boleh** membuat project cloud, mengisi secret, men-deploy, atau menjalankan migrasi/seed tanpa otorisasi eksplisit yang mencakup lingkungan dan operasinya.
- **Bukan tugas Anda:** mengubah repo Android, mengubah `pam.sequein.my.id`, atau memigrasikan kode lagi.
- **Dua backend berbeda:** `pam.sequein.my.id` adalah backend lama milik pemilik proyek dan **tidak boleh diubah/disentuh**. Backend baru ini memakai URL default Render (`https://<service>.onrender.com`). Tidak ada custom domain untuk backend baru.

## 1. Kondisi Awal

- Node.js **>= 24** (`node -v`), `npm >= 11`.
- Docker tersedia (dipakai Render untuk build, tidak wajib lokal).
- Kode sudah lengkap di repo: `src/`, `tests/`, `Dockerfile`, `.env.example`, `.env.production.example`.
- Health check: `GET /health` (liveness) dan `GET /health/ready` (database ready).
- Tabel migrasi: `schema_migrations` (dikelola `src/db/migrate.ts`).

## 2. Setup Workspace

```bash
git clone https://github.com/mamaydev/0033_API_EduVARK.git
cd 0033_API_EduVARK
npm ci
```

Jangan pernah menyalin `.env` dari mesin lain; repo hanya berisi `.env.example` dan `.env.production.example`.

## 3. Langkah 1 — Buat Project Supabase (tugas pemilik)

> Langkah pada §3 adalah tugas **Project Owner** (akses dashboard Supabase). Agent tidak membuat project atau menyalin kredensial; agent hanya menjelaskan langkah dan memverifikasi setelah pemilik menyatakan siap.

1. Masuk ke https://supabase.com/dashboard → **New project**.
2. Isi:
   - **Name:** `eduvark` (atau nama lain yang jelas).
   - **Database password:** buat password kuat, **simpan di password manager**. Password ini tidak boleh masuk repo.
   - **Region:** pilih yang terdekat dengan Render (disarankan **Singapore**). Region DB tidak bisa diubah setelah dibuat.
3. Tunggu project selesai provisioning (± 2 menit).
4. Ambil connection string dari **Project Settings → Database → Connection string**:
   - **Direct connection** (untuk migrasi/seed manual, port `5432`):
     ```text
     postgresql://postgres:<PASSWORD>@db.<PROJECT_REF>.supabase.co:5432/postgres
     ```
   - **Shared session pooler** (untuk runtime Render, port `5432`):
     ```text
     postgresql://postgres.<PROJECT_REF>:<PASSWORD>@<POOLER_HOST>:5432/postgres
     ```
   Catatan: nilai persis bisa berbeda; **salin apa adanya dari dashboard**, jangan mengarang host/region.
   Transaction pooler port `6543` tidak dipakai pada target ini, baik untuk runtime maupun migrasi.

Aturan pemakaian:

| Keperluan | Connection string |
|---|---|
| `npm run db:migrate` / `db:seed-admin` (manual, sekali) | **Direct** port 5432; bila jaringan mesin pemilik IPv4-only dan direct tidak tersedia, **session pooler** port 5432 |
| `DATABASE_URL` di Render (runtime) | **Shared session pooler** port 5432 |

Jangan menaruh direct URL di Render, dan jangan memakai transaction pooler 6543.
Runner migrasi memakai advisory lock PostgreSQL yang bersifat **session-level**, sehingga membutuhkan sesi stabil (direct atau session pooler), bukan transaction pooler yang berpindah koneksi per transaksi.
Panduan Supabase 2026: *direct connection* untuk migrasi/dump, dan *session pooler* untuk backend persisten di jaringan IPv4-only. Host pooler tidak boleh dikarang — salin dari dashboard (**Connect → Session pooler**).

## 4. Langkah 2 — Sesuaikan Koneksi Database (sudah diterapkan di repo)

`src/db/client.ts` memakai satu kebijakan TLS efektif dari environment. Connection string **dibersihkan dari seluruh parameter TLS** sebelum diserahkan ke driver, sehingga tidak ada dua sumber kebijakan dan default `PGSSLMODE` dari environment driver tidak dapat mengubah hasil.

| Env | Nilai | Perilaku |
|---|---|---|
| `DATABASE_SSL` | `auto` (default), `require`, `disable` | Render memakai `require` (TLS wajib). `auto` menyalakan TLS untuk host Supabase atau `sslmode` di URL; `disable` mematikan TLS hanya untuk DB lokal/disposable dan hanya konsisten bila URL memakai `sslmode=disable` (atau tanpa `sslmode`) |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | `0` (default), `1` | Render memakai `1` (= verifikasi rantai CA + hostname). `0` = TLS tanpa verifikasi sertifikat |

**Runtime ketat** = `NODE_ENV=production` **atau** `RENDER=true`. Render menginject `RENDER=true` sendiri, sehingga service Render dengan `NODE_ENV` yang keliru tetap tunduk pada kebijakan ketat; `RENDER` tidak diisi manual dan tidak dideklarasikan di `render.yaml`/`.env.production.example` (jumlah key Blueprint tetap 21). Startup dan `getPool()` memakai satu resolver kebijakan yang sama.

Validasi konfigurasi:

- `TLS` efektif selalu eksplisit (`false` atau `{ rejectUnauthorized }`), sehingga mode `disable` dan database lokal tetap tanpa TLS walau driver melihat `PGSSLMODE`. Pasangan `DATABASE_SSL=disable` + `?sslmode=disable` pada DB lokal non-produksi diterima dengan TLS `false`; `sslmode` lain tetap dianggap konflik, dan host Supabase/produksi selalu ditolak.
- Parameter URL `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`, `sslpassword`, `uselibpqcompat`, `sslnegotiation`, dan `ssl` **ditolak** dengan pesan konfigurasi. `?ssl=...` dapat menimpa opsi `ssl` eksplisit di driver, jadi tidak pernah diterima; nama parameter ter-encode (`%73sl`) tetap terdeteksi karena URLSearchParams mendekode nama. CA disediakan lewat `NODE_EXTRA_CA_CERTS`, bukan URL.
- `sslmode` ganda yang bertentangan (`?sslmode=require&sslmode=disable`) **ditolak** agar validasi tidak memakai nilai yang berbeda dari driver; nilai ganda identik dan nilai lebih ketat (mis. `verify-full`) diperbolehkan. Nilai yang melemahkan verifikasi ditolak saat startup bila env mewajibkan TLS/verifikasi penuh.
- Deteksi Supabase memakai **host efektif persis seperti driver**: `pg-connection-string` memakai nilai query `host` terakhir (nilai kosong membuat driver kembali ke hostname URL), lalu mendekode hostname authority dengan `decodeURIComponent`. Resolver melakukan satu parse yang sama, menormalkan trailing dot, dan **menolak bentuk ambigu** (campuran host kosong/bernilai, spasi, atau nilai ganda berbeda) dengan pesan tersanitasi. Ini menutup bypass `?host=...` dan hostname authority ter-encode (`%73upabase.co`). Nama domain di path/query biasa tidak memicu TLS.
- Runtime ketat (`NODE_ENV=production` atau `RENDER=true`) **mewajibkan** `DATABASE_SSL=require` dan `DATABASE_SSL_REJECT_UNAUTHORIZED=1`; nilai default/hilang atau yang melemahkan verifikasi gagal eksplisit saat startup, termasuk untuk host non-Supabase. Validasi kebijakan TLS dijalankan **sebelum `app.listen()`** dan tidak membuka koneksi/handshake database; proses berhenti dengan pesan tersanitasi bila konfigurasi tidak valid.
- `PGSSLNEGOTIATION` divalidasi sebelum listen pada jalur startup **dan** `getPool()`: hanya `postgres` atau `direct` (perbandingan persis seperti driver `pg`). Nilai lain — termasuk string kosong — ditolak dengan pesan yang hanya menyebut nama key, bukan nilai mentahnya. Nilai valid menjadi bagian **snapshot konfigurasi**; bila key tidak tersedia dipakai default driver `postgres`. Snapshot itu diteruskan **eksplisit** ke `pg.Pool`/`pg.Client` sebagai `sslnegotiation`, sehingga client baru tidak membaca ulang `PGSSLNEGOTIATION` setelah startup dan tidak dapat memilih nilai berbeda dari yang telah diperiksa. Bila `direct` dipakai, TLS efektif wajib aktif, sehingga kombinasi `PGSSLNEGOTIATION=direct` + `DATABASE_SSL=disable` ditolak saat startup. Ini menutup kegagalan driver yang baru muncul di `new Client()` (setelah listen).
- Connection string wajib memakai skema `postgres:` atau `postgresql:` dan **host TCP**. Skema lain (mis. `mysql:`) dan host berupa path unix socket ditolak, termasuk bila diselundupkan lewat query `host` atau authority ter-encode (mis. `%2Fvar%2Frun%2Fpostgresql`). IPv4, IPv6 tanpa trailing dot, hostname lokal, dan hostname DNS ber-trailing dot tetap diterima; literal IPv6 ber-trailing dot ditolak.
- Host efektif (authority, atau query `host` yang menimpa authority — termasuk nilai ter-encode) harus berupa hostname RFC 1123 atau alamat IP TCP. Host efektif dibaca dari parser driver `pg-connection-string` atas connection string yang sudah dibersihkan dari parameter TLS, sehingga **host yang divalidasi adalah host yang benar-benar dipakai `pg.Client`**; parser dijalankan tanpa koneksi, DNS lookup, atau query. Ditolak sebelum listen: escape persen rusak/incomplete (dapat membuat driver membaca host berbeda atau melempar `URIError`), host yang menggabungkan hostname dan port dalam satu nilai query `host`, karakter kontrol/spasi, karakter hostname terlarang, path unix socket, host yang kosong setelah normalisasi trailing dot, dan literal IPv6 ber-trailing dot. Validasi tidak membuka koneksi DB; regresi membandingkan host tervalidasi dengan `connectionParameters.host` dari `pg.Client` yang dibuat dari opsi pool produksi, dan memeriksa `ssl`/`sslnegotiation` pada client sintetis tanpa `connect()`.
- Pesan error konfigurasi tidak memuat URL, host, kredensial, atau nilai input mentah.

Perilaku driver yang dipakai (pg 8.23.1 / pg-connection-string 2.14.x): `sslmode=require`, `prefer`, `verify-ca`, dan `verify-full` diperlakukan sebagai alias verify-full (verifikasi rantai + hostname); `no-verify` = TLS tanpa verifikasi; `disable` = plaintext. Kebijakan aplikasi tetap ditentukan env, bukan URL.

Trust store dan CA: verifikasi memakai trust store bawaan Node (CA publik). Bila endpoint memakai CA privat, set `NODE_EXTRA_CA_CERTS=/path/ca.pem`; berkas harus dapat dibaca user container dan variabel harus tersedia **sebelum** proses Node dimulai (Render: tambahkan sebagai environment variable + file yang tersedia pada image/mount). Matriks perilaku diuji lewat jalur produksi `getPool()` sampai opsi efektif `pg.Client` di `tests/unit/db-ssl.test.ts`.

`src/config/env.ts` menambahkan `DATABASE_SSL`, `DATABASE_SSL_REJECT_UNAUTHORIZED`, `TRUST_PROXY`, dan `RENDER` (normalisasi `true`/`false`, default `false`, hanya sebagai penanda runtime tambahan). `TRUST_PROXY` menerima bilangan bulat hop yang aman atau daftar IP/subnet/alias Express; nilai kosong/spasi memakai default lokal, sedangkan overflow, daftar tanpa entri, dan subnet invalid ditolak dengan pesan konfigurasi. Validasi CIDR dan zone ID IPv6 diselaraskan dengan parser Express/`proxy-addr`: prefix `/0` ditolak, dan zone ID hanya boleh alfanumerik (`fe80::1%eth0` diterima; `fe80::1%eth-0`/`%eth.0` ditolak karena `proxy-addr` gagal mengompilasinya saat startup). Tes `tests/unit/trust-proxy.test.ts` memasang nilai hasil `parseEnv` ke `app.set('trust proxy', ...)` dan memastikan pesan validasi tidak memuat input mentah.

Uji lokal hanya dengan database disposable/terotorisasi:
  ```bash
  DATABASE_URL="<DIRECT_URL>" npm run db:migrate
  ```

## 5. Langkah 3 — Terapkan Migrasi ke Supabase (tugas pemilik)

> Migrasi dan seed dijalankan **Project Owner** terhadap database Supabase miliknya, atau oleh Executor hanya bila otorisasi eksplisit mencantumkan operasi dan target itu. Agent tidak menjalankan migrasi/seed terhadap database pemilik tanpa otorisasi tersebut. Jangan pernah menampilkan password atau connection string dalam laporan.

Dengan environment direct URL (jangan di-commit). Sesi harus stabil karena migrasi memakai advisory lock session-level:

```bash
DATABASE_URL="<DIRECT_URL>" npm run db:migrate
```

Ekspektasi:
- Tabel `schema_migrations` berisi **5** baris: `001_init`, `002_admin_login_ids`, `003_admin_session_revoke_and_range`, `004_material_object_deletions`, `005_material_file_replacements`.
- Perintah idempoten: menjalankan ulang tidak menerapkan migrasi yang sudah ada.
- Jika gagal karena checksum, **jangan** mengedit file migrasi; laporkan.

Seed admin (password minimal 6 karakter; login ID admin dibuat sistem dan dicatat di log):

```bash
DATABASE_URL="<DIRECT_URL>" \
ADMIN_PASSWORD="<PASSWORD_ADMIN_KUAT>" \
ADMIN_FULL_NAME="Administrator" \
npm run db:seed-admin
```

Simpan password admin yang dipakai; Gate D membutuhkannya untuk login. Jangan commit nilainya.

> Runner migrasi/seed berjalan tanpa `NODE_ENV=production` secara default. Jika pemilik menjalankannya dengan `NODE_ENV=production`, set juga `DATABASE_SSL=require`, `DATABASE_SSL_REJECT_UNAUTHORIZED=1`, serta `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET` yang berbeda dan minimal 32 karakter (skema env produksi memvalidasi pasangan ini); tanpa itu startup sengaja gagal.

## 6. Langkah 4 — Siapkan Cloudflare R2 (tugas pemilik)

Render memakai disk ephemeral, jadi **wajib** object storage. Backend sudah mendukung R2 (S3 API).

1. Cloudflare Dashboard → R2 → **Create bucket** (mis. `<nama-bucket-privat>`).
2. R2 → **Manage R2 API Tokens** → Create API token dengan permission **Object Read & Write** untuk bucket tersebut.
3. Catat:
   - `R2_ENDPOINT`: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
   - `R2_BUCKET`: nama bucket
   - `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` dari token
4. Tidak perlu mengubah `src/lib/storage.ts`; cukup isi env di Render.
5. Pastikan `STORAGE_DELETION_INTERVAL_MS`, `STORAGE_DELETION_MAX_ATTEMPTS`, `FILE_REPLACEMENT_LEASE_MS` dibiarkan default kecuali ada alasan khusus.

## 7. Langkah 5 — Buat `render.yaml` (agent) dan Deploy Service (pemilik)

`render.yaml` disiapkan agent di repo. Deploy, pengisian secret, dan aktivasi service dilakukan **pemilik** di dashboard Render.

`backend/render.yaml` sudah tersedia di repo (tanpa secret) dan mendeklarasikan:

- `type: web`, `runtime: docker`, `dockerfilePath: ./Dockerfile`.
- `healthCheckPath: /health/ready` (liveness `/health` tetap tersedia).
- `autoDeployTrigger: "off"` dan `maxShutdownDelaySeconds: 15`.
- Default `plan: free`, `region: singapore`, `name: eduvark-backend` — ubah bila pemilik memutuskan lain.
- Env non-secret eksplisit: `NODE_ENV=production`, TTL token/sesi, `DATABASE_SSL=require`, `DATABASE_SSL_REJECT_UNAUTHORIZED=1`, `TRUST_PROXY=1`, `CLIENT_COMPATIBILITY_ENFORCE=1`, `CLIENT_MIN_VERSION=2`, `R2_SIGNED_URL_TTL_SECONDS=300`, `MAX_UPLOAD_BYTES=104857600`, `LOG_LEVEL=info`.
- Env secret lewat `sync: false`: `DATABASE_URL`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `CORS_ORIGINS`.
- `PUBLIC_API_BASE_URL` **tidak** dideklarasikan: variabel itu hanya dipakai fallback penyimpanan lokal, dan nilainya bergantung pada URL service yang baru diketahui setelah deploy. Production memakai R2.

Catatan:
- `sync: false` = nilai diisi manual di dashboard Render (secret), tidak disimpan di repo.
- **Jangan** menulis nilai secret apa pun ke `render.yaml` atau repo.
- `PORT` diinject Render otomatis; `src/config/env.ts` membaca `PORT`. Tidak perlu diset manual.
- `RENDER` juga diinject Render otomatis (`RENDER=true`) dan **tidak** dideklarasikan di `render.yaml`/`.env.production.example`; nilai itu menambah pemicu kebijakan TLS ketat bersama `NODE_ENV=production`, jadi jangan mengubah/menghapusnya.
- Plan default `free` (service tidur saat idle → cold start 30–60 detik). Ganti ke plan berbayar bila pemakaian nyata; ini keputusan pemilik.
- `TRUST_PROXY=1` adalah konfigurasi awal; topologi ingress Render dan atribusi IP sebenarnya baru dapat dikonfirmasi pada verifikasi live Gate D. Tanpa nilai ini `req.ip` menjadi IP proxy dan rate limit per-IP (API + login) berlaku untuk semua klien. Nilai kosong secara lokal mempertahankan perilaku lama (hanya alamat privat).
- `autoDeployTrigger: "off"` mematikan deploy otomatis dari commit. Menekan tombol **Deploy Blueprint** tetap **langsung memulai deploy pertama**. **Blueprint Auto Sync** adalah pengaturan terpisah untuk menyinkronkan perubahan `render.yaml` berikutnya; keduanya bukan pemicu deploy pertama dan bukan merge otomatis.
- Seluruh `R2_*` kosong masih lolos startup (produksi hanya menolak konfigurasi R2 yang sebagian terisi), tetapi unggah/unduh materi akan gagal sampai konfigurasi R2 lengkap.

Langkah deploy (dilakukan **pemilik**, berurutan):
1. Siapkan Supabase (§3) dan Cloudflare R2 (§6). Siapkan file impor privat `0600` di direktori `0700` di luar repo (mis. `~/.config/eduvark/render/.env`) hanya dari nilai yang pemilik sediakan; file ini bukan bagian repo, tidak boleh di-commit, dan isinya tidak boleh dicetak ke log/chat/laporan. File memuat seluruh key runtime (non-secret dari `render.yaml` + seluruh `sync: false`) tanpa `PORT`.
2. **Service yang sudah ada:** Render Dashboard → service → **Environment → Add variable → Import from .env** → pilih file privat → **Save only** (bukan Save and Deploy) bila belum ingin deploy. Jangan menyalin nilai satu per satu ke dokumen.
3. **Blueprint baru:** Render Dashboard → **New → Blueprint** (membaca `render.yaml`) → hubungkan repo `0033_API_EduVARK`. Isi seluruh nilai `sync: false` dari file privat ke formulir pembuatan Blueprint. **Jangan deploy dulu.**
4. Jalankan migrasi dan seed ke database Supabase (§5) memakai direct URL/session pooler dari mesin pemilik, dan pastikan runner memenuhi prasyarat `NODE_ENV=production` bila dipakai.
5. Setelah migrasi dan seed terkonfirmasi dan env sudah tersimpan, tekan **Deploy Blueprint** (Blueprint baru) atau **Manual Deploy** pada service yang sudah ada untuk memulai deploy pertama. Tunggu status **live**.
6. Periksa service: runtime **Docker**, branch `main`, region **Singapore**, health check `/health/ready`. **Blueprint Auto Sync adalah pengaturan terpisah** untuk sinkronisasi perubahan `render.yaml` berikutnya; ia bukan pemicu deploy pertama dan `autoDeployTrigger: "off"` tidak menghalangi tombol Deploy Blueprint.
7. Verifikasi health dan readiness; lalu verifikasi migrasi + akses bucket privat R2 dengan langkah terpisah (§11). `/health/ready` hanya menjalankan `SELECT 1` dan tidak membuktikan lima migrasi atau konfigurasi R2.
8. Catat URL akhir: `https://<service>.onrender.com`. Berikan URL tersebut kepada agent agar Gate D dapat dimulai.

## 8. Env Vars di Render

| Key | Wajib | Nilai / Sumber |
|---|---|---|
| `NODE_ENV` | ya | `production` |
| `RENDER` | otomatis | Diinject Render sebagai `true`; jangan diisi manual dan jangan dideklarasikan di `render.yaml`. Bersama `NODE_ENV=production` memicu kebijakan TLS ketat |
| `DATABASE_URL` | ya | **Shared session pooler** Supabase (port 5432) dari dashboard; jangan transaction pooler 6543. Skema wajib `postgres:`/`postgresql:` + host TCP |
| `PGSSLNEGOTIATION` | tidak | Opsional; bila diisi hanya `postgres` atau `direct` (dan `direct` mewajibkan TLS aktif). Nilai lain menggagalkan startup sebelum listen |
| `DATABASE_SSL` | ya untuk Render | `require` |
| `DATABASE_SSL_REJECT_UNAUTHORIZED` | ya untuk Render | `1` (verifikasi rantai + hostname; CA publik dari trust store Node) |
| `TRUST_PROXY` | ya untuk Render | `1` (jumlah hop proxy platform) |
| `JWT_ACCESS_SECRET` | ya (production) | `openssl rand -hex 32` |
| `JWT_REFRESH_SECRET` | ya (production) | `openssl rand -hex 32` |
| `ACCESS_TOKEN_TTL` | tidak | default `15m` |
| `REFRESH_TOKEN_TTL` | tidak | default `12h` |
| `SESSION_IDLE_TTL` | tidak | default `8h` |
| `SESSION_ABSOLUTE_TTL` | tidak | default `12h` |
| `CORS_ORIGINS` | tidak | kosongkan (klien Android tidak memakai CORS) atau daftar origin browser yang diizinkan |
| `R2_ENDPOINT` | ya untuk materi | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`; seluruh `R2_*` kosong lolos startup, tetapi operasi materi gagal |
| `R2_BUCKET` | ya untuk materi | nama bucket |
| `R2_ACCESS_KEY_ID` | ya untuk materi | token R2 |
| `R2_SECRET_ACCESS_KEY` | ya untuk materi | token R2 |
| `R2_SIGNED_URL_TTL_SECONDS` | tidak | `300` |
| `MAX_UPLOAD_BYTES` | tidak | `104857600` |
| `LOG_LEVEL` | tidak | `info` |
| `STORAGE_DELETION_*`, `FILE_REPLACEMENT_LEASE_MS` | tidak | default |
| `CLIENT_COMPATIBILITY_ENFORCE`, `CLIENT_MIN_VERSION` | tidak | `render.yaml` memakai `1`/`2`; dapat diubah pemilik |

**Lokasi nilai secret.** Nilai secret hanya diisi ke dashboard Render. File impor privat ber-mode `0600` di direktori `0700` di luar repo (mis. `~/.config/eduvark/render/.env`) adalah **lokasi lokal yang diotorisasi** untuk menyiapkan nilai sebelum diimpor ke dashboard; file itu bukan bagian repo, tidak boleh di-commit, disalin ke `docs/`, atau dicetak ke log/chat/laporan. Jangan pernah menaruh nilai secret di repo, log, atau laporan.

Alur impor env (pemilik) — rujukan operasional mengikuti §7 butir 1–3:

- File impor privat berisi **seluruh** key runtime: non-secret dari `render.yaml` + `sync: false` (`DATABASE_URL` shared session pooler 5432, pasangan JWT, seluruh `R2_*`, `CORS_ORIGINS`). `PORT` disediakan Render dan tidak perlu diisi.
- **Service yang sudah ada:** Render Dashboard → service → **Environment → Add variable → Import from .env** → pilih file privat → **Save only** (bukan Save and Deploy) bila belum ingin deploy. Deploy manual dijalankan setelah migrasi dan seed terkonfirmasi.
- **Blueprint baru:** Render Dashboard → **New → Blueprint** (membaca `render.yaml`) → hubungkan repo `0033_API_EduVARK` → isi seluruh nilai `sync: false` dari file privat pada formulir pembuatan Blueprint. Konfirmasi migrasi dan seed lebih dulu, lalu tekan **Deploy Blueprint** untuk memulai deploy pertama.
- **Migrasi dan seed manual** memakai **direct 5432** dari mesin pemilik; bila jaringan IPv4-only dan direct tidak tersedia, gunakan **session pooler 5432** sebagai fallback. Runtime Render tetap memakai **shared session pooler 5432**, bukan transaction pooler 6543. Urutan yang benar: migrasi + seed → konfirmasi → deploy.
- `NODE_ENV=production` **atau** `RENDER=true` menolak startup bila `DATABASE_SSL` bukan `require` atau verifikasi bukan `1`; validasi ini berjalan sebelum server listen tanpa membuka koneksi DB. Host efektif juga divalidasi sebagai hostname/IP TCP sebelum listen, dan nilai `PGSSLNEGOTIATION` yang telah divalidasi menjadi snapshot yang diteruskan eksplisit ke driver. Kegagalan ini disengaja dan pesannya tidak memuat nilai secret.
- `RENDER` tidak perlu diisi di file impor: Render menyediakannya. Jangan menambahkan `RENDER` ke file impor atau `render.yaml` (key runtime tetap 21).
- File impor boleh memuat `CORS_ORIGINS=` kosong (klien Android tidak memakai CORS); key lain yang bertanda `sync: false` wajib berisi nilai sah. Jangan menambahkan `PORT`, kredensial admin seed, atau URL direct migrasi ke file impor runtime.
- **Blueprint Auto Sync** adalah pengaturan terpisah untuk menyinkronkan perubahan `render.yaml` berikutnya; ia bukan pemicu deploy pertama dan bukan merge otomatis. `autoDeployTrigger: "off"` tidak menghalangi tombol **Deploy Blueprint**.

## 9. Langkah 6 — Perbarui `README.md` (Backend)

Tambahkan bagian singkat: arsitektur, cara lokal, daftar env, cara migrasi, catatan deploy Render + Supabase (tanpa nilai secret).

## 10. Aturan Commit

- Commit **per fitur/perubahan**; test tetap di commit terpisah bila menambah test.
- Jangan `git add .`; stage file eksplisit.
- Jangan force-push, amend, rebase, atau squash.
- Jangan commit `.env`, node_modules, dist, atau nilai secret.
- **Commit lokal hanya bila otorisasi tugas mencantumkannya.**
- Verifikasi **tidak** dilakukan per commit; lakukan sekaligus sebelum push:
  ```bash
  npm run build && npm run typecheck && npm run lint && npm test
  ```
- **Jangan push langsung ke `main`** sebagai prosedur rutin. Alur: branch → commit (bila diotorisasi) → push setelah persetujuan eksplisit pemilik → PR → **pemilik** merge. Merge bukan pemicu deploy awal.

## 11. Kriteria Selesai (Gate C)

**Tanggung jawab agent (dapat diverifikasi lokal):**

1. `src/db/client.ts` memakai satu kebijakan TLS efektif: runtime ketat (`NODE_ENV=production` **atau** `RENDER=true`) mewajibkan `require` + verifikasi `1` (rantai + hostname), `?ssl=...` dan konfigurasi URL yang bertentangan ditolak eksplisit, deteksi Supabase memakai host efektif driver (termasuk hostname authority ter-encode dan trailing dot; bentuk ambigu ditolak), pasangan `disable` konsisten diterima hanya untuk DB lokal non-produksi, konfigurasi yang hilang/melemah ditolak lewat validasi **sebelum listen**, dan DB lokal tetap tanpa TLS. Validasi startup dan `getPool()` memakai resolver kebijakan yang sama. Bukti: `tests/unit/db-ssl.test.ts` + `tests/unit/server-startup.test.ts` (spy `listen`, validator produksi asli, tanpa koneksi DB).
2. `PGSSLNEGOTIATION` divalidasi di kedua jalur sebelum listen; nilai tidak valid ditolak dengan pesan yang menyebut key tanpa nilai mentah, `direct` tanpa TLS ditolak, dan mode valid (default `postgres`) menjadi bagian **snapshot konfigurasi** yang diteruskan eksplisit ke `pg.Client` (`sslnegotiation`) tanpa koneksi. Perubahan environment setelah validasi/pool dibuat tidak mengubah nilai snapshot. Bukti: `tests/unit/db-ssl.test.ts`.
3. Connection string: hanya skema `postgres:`/`postgresql:` dengan host TCP; skema lain, host unix socket (authority ter-encode maupun query `host`), escape persen rusak, host yang menggabungkan hostname dan port, karakter kontrol/spasi, karakter hostname terlarang, host kosong setelah normalisasi, dan literal IPv6 ber-trailing dot ditolak sebelum listen; IPv4/IPv6 tanpa dot/hostname lokal/hostname DNS trailing dot dan hostname query tetap benar, dan host efektif yang divalidasi (hasil parser driver) sama dengan `connectionParameters.host` pada `pg.Client` yang memakai opsi pool produksi. Bukti: `tests/unit/db-ssl.test.ts` + `tests/unit/server-startup.test.ts` (spy `listen`).
4. `render.yaml` ada, valid terhadap spesifikasi Render (schema resmi Draft 2020-12 + field health/deploy), tanpa secret, 21 key (13 statis + 8 `sync: false`), tanpa `RENDER`.
5. `TRUST_PROXY` tervalidasi dengan parser Express (CIDR `/0` dan zone ID IPv6 non-alfanumerik ditolak, nilai hasil `parseEnv` dapat dipasang ke Express); bukti `tests/unit/trust-proxy.test.ts`.
6. Suite unit terisolasi dari `.env` produksi: `envDir: false` mencegah Vite membaca `.env` pada fase config (sebelum `tests/setup.ts`), `DOTENV_CONFIG_PATH=/dev/null` mencegah `dotenv` memuatnya saat runtime test; dibuktikan `tests/unit/vite-env-isolation.test.ts` (pencegat baca + fixture sintetis) dan suite dijalankan dari proses `env -i` tanpa kredensial warisan. Bukti bahwa suite hijau saja **bukan** bukti isolasi.
7. `npm run build`, `typecheck`, `lint`, `test` lulus (test integrasi hanya pada DB disposable; laporkan hasil apa adanya).
8. Dokumentasi/checklist deploy diperbarui tanpa secret.

Verifikasi terpisah setelah deploy (bukan bukti dari `/health/ready` saja):
- **Migrasi:** `SELECT count(*) FROM schema_migrations;` → 5 (atau daftar nama migrasi 001–005).
- **Seed:** baris admin ada; login ID dicatat di log seed.
- **R2 privat:** unggah satu objek materi lewat API, lalu buka signed URL hasilnya; akses langsung tanpa tanda tangan harus ditolak.

**Tanggung jawab pemilik (agent hanya mencatat bukti yang diberikan):**

5. Project Supabase ada; 5 migrasi tercatat di `schema_migrations`; admin ter-seed (login ID dicatat di log).
6. Service Render live; `/health` dan `/health/ready` mengembalikan 200.
7. URL `<service>.onrender.com` diketahui agent agar Gate D dapat dimulai.

Butir yang belum memiliki bukti ditulis `UNVERIFIED`. `pam.sequein.my.id` dan repo Android harus tidak tersentuh.

## 12. Larangan

- Jangan mengubah domain/backend lama `pam.sequein.my.id`.
- Jangan mengubah repo Android `0033_EduVARK`.
- Jangan memakai `LOCAL_STORAGE_DIR` di production.
- Jangan menaruh `DATABASE_URL` direct di Render (runtime harus pooler).
- Jangan menuliskan secret di commit, laporan, atau screenshot.
- Jangan deploy, mengisi secret, membuat project cloud, atau menjalankan migrasi/seed tanpa otorisasi eksplisit pemilik.
- Jangan mengklaim Supabase/R2/Render sudah terverifikasi hanya dari membaca dokumen atau konfigurasi.
- Jangan mengubah release build config Android atau `API_BASE_URL` release.

## 13. Format Laporan Gate C

Kirim laporan ringkas berisi:

1. URL service Render final (bila sudah ada; jika belum, tulis belum tersedia).
2. Daftar commit yang dibuat (`git log --oneline <baseline>..HEAD`) — hanya bila commit diotorisasi.
3. Hasil `npm run build`, `typecheck`, `lint`, `test` dengan exit code dan ringkasan.
4. Bukti migrasi: 5 baris `schema_migrations` (tanpa menampilkan password/URL).
5. Hasil `curl -i https://<service>.onrender.com/health` dan `/health/ready`.
6. Env vars yang sudah diisi (nama saja) dan yang masih kosong.
7. Tabel status per kriteria §11 dengan PASS/FAIL/PARTIAL/UNVERIFIED dan bukti, plus kendala/risiko.

Bedakan bukti eksekusi dari inspeksi statis. Laporan bukan otorisasi merge/deploy; itu bahan review Codex dan keputusan pemilik.