# Dokumentasi API EduVARK

Dokumentasi REST API EduVARK dalam format **OpenAPI 3.1** dengan **Swagger UI
statis**. Seluruh aset Swagger UI disimpan lokal sehingga halaman dapat dibuka
tanpa internet.

## Isi folder

| File | Keterangan |
|---|---|
| `openapi.yaml` | Spesifikasi OpenAPI 3.1 untuk seluruh endpoint `/api/v1` dan health. |
| `index.html` | Halaman Swagger UI yang memuat `openapi.yaml`. |
| `vendor/` | Aset Swagger UI 5.36.0 (`swagger-ui.css`, bundle, preset, lisensi). |

Cakupan: **40 path dan 48 operasi**, meliputi autentikasi, admin, dashboard
mahasiswa, topik, materi, feedback, studi kasus, submission/penilaian,
analytics, dan health.

## Cara membuka

Halaman tidak dapat dibuka langsung dengan klik dua kali (`file://`) karena
browser memblokir pembacaan `openapi.yaml`. Jalankan server statis dari folder
ini:

```bash
cd backend/docs/api
python3 -m http.server 8080
```

Lalu buka <http://localhost:8080>. Alternatif:

```bash
npx --yes serve . -l 8080
```

## Server dan autentikasi

- Base URL: `https://eduvark-backend.fly.dev/api/v1`
- Access token: `Authorization: Bearer <accessToken>`
- Versi klien: `X-EduVARK-Client-Version: 2` (wajib di produksi untuk seluruh
  `/api/v1`, kecuali health; nilai minimal `2`)
- ID permintaan opsional: `X-Request-Id`
- Health juga tersedia di `https://eduvark-backend.fly.dev/health` dan
  `https://eduvark-backend.fly.dev/health/ready`

Gunakan tombol **Authorize** di Swagger UI untuk mengisi Bearer token saat
mencoba endpoint terautentikasi. Jangan menyimpan token asli di file ini.

## Konvensi respons

Sukses:

```json
{ "data": { } }
```

Daftar:

```json
{ "data": [], "meta": { "page": 1, "pageSize": 20, "total": 0 } }
```

Gagal:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Data tidak valid.",
    "details": [],
    "requestId": "req-contoh-001"
  }
}
```

Gate yang perlu ditangani klien:

| Status | Kode | Arti |
|---|---|---|
| `401` | `UNAUTHENTICATED`, `TOKEN_*`, `SESSION_*` | Token/sesi tidak berlaku. |
| `403` | `PASSWORD_CHANGE_REQUIRED` | Ganti password lebih dulu. |
| `403` | `FORBIDDEN`, `CLASS_FORBIDDEN`, dll. | Role/kelas tidak berwenang. |
| `426` | `CLIENT_VERSION_UNSUPPORTED` | Versi aplikasi terlalu lama. |
| `428` | `VARK_REQUIRED` | Mahasiswa belum memilih VARK. |

## Mengimpor spec

`openapi.yaml` dapat diimpor ke Swagger Editor, Postman, Insomnia, atau tool
OpenAPI lain. Server yang didokumentasikan hanya produksi.

## Validasi dan pemeliharaan

Validasi spec:

```bash
npx --yes @redocly/cli@latest lint openapi.yaml
```

Saat route, schema, atau aturan akses backend berubah, perbarui `openapi.yaml`
dan jalankan validasi ulang. Dokumentasi ini disusun dari pembacaan kode
backend secara **read-only**; tidak ada perubahan pada kode backend.

## Catatan

- Seluruh contoh memakai data sintetis.
- Jangan menulis token, password, connection string, atau secret asli ke
  dokumentasi.
- Swagger UI 5.36.0 dan lisensinya terdapat di `vendor/LICENSE`.
