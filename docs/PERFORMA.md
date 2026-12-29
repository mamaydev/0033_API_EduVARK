# Audit performa API EduVARK 1.1.0

29 Desember 2026 · Pengujian lokal · [Data 2.240 sampel](pengukuran-1.1.0.csv)

**Hasil terbesar ada pada pengurutan topik.** Untuk 100 topik, median waktu
permintaan turun dari 30,54 menjadi 4,17 ms. Jumlah panggilan SQL berkurang
dari 307 menjadi 10. Pembacaan daftar topik justru perlu dipantau setelah
banyak perubahan urutan. Kedua hasil ini berlaku untuk data sintetis di mesin
lokal. Perubahan server berada di branch terpisah dan belum diterapkan ke Fly.io.

## Hasil pengukuran

Perbandingan menggunakan [kode awal `2ff4e26`](https://github.com/mamaydev/0033_API_EduVARK/commit/2ff4e26f40c6d6957d2a3c0ccb46b0a3ed682442)
dan [kode yang diuji `927ba79`](https://github.com/mamaydev/0033_API_EduVARK/commit/927ba7973339cb8530c7f947432f10f19687ff55).
Setiap sel membandingkan versi awal → versi yang diuji. Durasi dalam milidetik.
Median menunjukkan waktu tipikal. Sebanyak 95% sampel selesai pada atau
sebelum nilai p95.

| Skenario di CSV | Operasi dosen | SQL | Median | p95 |
|---|---|---:|---:|---:|
| `reorder20` | Balik urutan 20 topik | 67 → 10 | 7,223 → 2,670 | 8,526 → 3,521 |
| `reorder100` | Balik urutan 100 topik | 307 → 10 | 30,542 → 4,166 | 32,812 → 4,546 |
| `case100` | Baca kasus dengan satu jawaban | 9 → 3 | 1,736 → 1,210 | 2,193 → 1,390 |
| `empty100` | Baca topik tanpa kasus | 8 → 3 | 1,528 → 1,204 | 1,747 → 1,407 |
| `analytics100` | Baca analitik satu topik | 17 → 11 | 2,616 → 2,195 | 2,957 → 2,696 |
| `topics100` | Daftar 100 topik, halaman pertama | 7 → 7 | 2,138 → 2,499 | 2,527 → 3,057 |

### Mengapa jumlah perintah berubah

- [Router dosen](../src/app.ts) memeriksa sesi, peran, dan kewajiban ganti
  sandi sekali sebelum memilih handler. [Pembacaan kasus](../src/modules/cases/cases.repository.ts)
  menggabungkan pemeriksaan kelas, status kasus, dan hitungan pengumpulan.
  Topik yang tidak boleh diakses tetap dibedakan dari topik tanpa kasus.
- [Pengurutan](../src/modules/topics/topics.service.ts) memvalidasi semua ID
  setelah mengunci kelas dan baris terkait. [Dua pembaruan massal](../src/modules/topics/topics.repository.ts)
  memindahkan posisi ke slot sementara lalu ke posisi akhir. Audit berada
  dalam transaksi yang sama. Jumlah perjalanan SQL tetap pada ukuran uji
  ini, sedangkan jumlah baris yang dikunci dan ditulis tetap bertambah.

### Pemeriksaan lanjutan untuk daftar topik

Pengujian utama membaca 100 topik setelah 20 topik pertama diurutkan berulang.
Untuk memeriksa pengaruh urutan pengujian, empat basis data baru dipakai
dalam percobaan terpisah. Masing-masing memuat 100 topik sejak awal.

| Skenario kontrol | Median awal → baru | p95 awal → baru | SQL |
|---|---:|---:|---:|
| `fresh` sebelum pengurutan | 2,378 → 2,383 | 2,818 → 2,738 | 7 → 7 |
| `after` sesudah 10 kali pengurutan | 1,915 → 2,211 | 2,253 → 2,548 | 7 → 7 |

Selisih median antarkode setelah pengurutan mencapai 0,296 ms. Kedua versi
lebih cepat pada fase kedua percobaan kontrol. Pemanasan cache, urutan
transaksi, dan kondisi halaman data bisa memengaruhi pengukuran. Angka ini
belum mengisolasi penyebabnya. Gunakan uji lanjutan di bawah sebelum mengubah
indeks atau menambah koneksi.

## Cara mengulangi dan membaca hasil

1. Gunakan Node.js 26.15.0, PostgreSQL 18.7 dan dependensi dari lockfile.
   Mesin pengukuran menggunakan Apple M1 Max dan RAM 32 GiB. Jalankan kedua
   versi secara bergantian pada mesin yang sama. Setiap putaran memakai proses
   Express baru dan basis data lokal kosong dengan tujuh migrasi yang sama.
   Periksa nama basis data berakhiran `_test`, host loopback, port, dan
   direktori data terisolasi sebelum menjalankan tes yang membersihkan data.
   Pakai `NODE_ENV=test`, `DOTENV_CONFIG_PATH=/dev/null`, penyimpanan lokal,
   dan akun sintetis. Jangan memakai layanan atau data produksi.
2. Gunakan [fixture yang tersedia](../tests/helpers/fixtures.ts) untuk
   satu kelas aktif, satu dosen yang ditugaskan, dan satu mahasiswa terdaftar.
   Buat topik terbit dengan urutan berurutan. Topik pertama memiliki satu
   kasus dengan satu pengumpulan, sisanya tanpa kasus. Login melalui aplikasi
   uji dilakukan sebelum pencatatan waktu.
3. Jalankan Supertest secara serial terhadap server di loopback. Ukur dengan
   `performance.now()` sampai respons diterima. Hitung panggilan
   `pg.Client.query` selama permintaan, termasuk pemeriksaan sesi dan
   transaksi. Perintah internal trigger serta kueri pemeriksa hasil tidak
   masuk hitungan. Seluruh permintaan terukur mendapat HTTP 200. Periksa
   jumlah topik, hasil kasus, hitungan jawaban, jumlah mahasiswa, serta
   urutan yang tersimpan sesudah setiap pengurutan.
4. Uji `PATCH /api/v1/lecturer/topics/reorder` pada 20 topik, lalu tambahkan
   80 topik. Lanjutkan dengan `GET /api/v1/topics?page=1&pageSize=100`,
   `GET /api/v1/lecturer/topics/{id}/case` untuk dua kondisi,
   `GET /api/v1/lecturer/analytics/topics/{id}`, lalu pengurutan 100 topik.
   Gunakan urutan versi A–B–B–A lalu B–A–A–B. Tiap operasi dalam tiap putaran
   diawali lima permintaan pemanasan dan 30 sampel terukur. Total per
   skenario per versi 120 sampel. Pada kontrol gunakan A–B–B–A, 20 pemanasan
   dan 100 sampel per fase per putaran, sehingga terkumpul 200 per versi per fase.
5. Untuk menghitung ulang tabel dari direktori utama repositori tanpa DB,
   jalankan perintah berikut. CSV hanya menyimpan hasil pengukuran.

```sh
python3 - <<'PY'
import csv, math, statistics
from collections import defaultdict

groups = defaultdict(list)
with open('docs/pengukuran-1.1.0.csv', encoding='utf-8') as data:
    for row in csv.DictReader(data):
        key = row['skenario'], row['versi'], row['panggilan_sql']
        groups[key].append(float(row['durasi_ms']))
for key, values in sorted(groups.items()):
    values.sort()
    p95 = values[math.ceil(0.95 * len(values)) - 1]
    print(key, len(values), round(statistics.median(values), 3), round(p95, 3))
PY
```

## Unggah dan ganti materi

[Penangan unggahan](../src/modules/topics/material-upload.ts) berbagi empat
slot per proses. Berkas ditampung di disk, kemudian [validasi](../src/lib/file-validation.ts)
membaca sampai 12 byte awal. Pada tambah materi, pengiriman ke penyimpanan
berlangsung di luar transaksi. Sistem memeriksa kembali kewenangan ketika
menyimpan metadata. Pada ganti berkas, pertahankan mekanisme rekonsiliasi dan
identitas materi.

| Percobaan tambahan di penyimpanan lokal | Respons | Puncak direktori sementara teramati | Sisa |
|---|---|---:|---:|
| Satu berkas sintetis 104.857.600 byte | 201 | 1 | 0 |
| Satu berkas 104.857.601 byte | 413 | 1 | 0 |
| 1, 4, lalu 5 unggahan sekaligus, masing-masing 8 MiB | Semua 201 | 1, 4, 4 | 0 |

Pemeriksaan direktori setiap 2 ms, satu percobaan per kondisi. Sebelas materi
valid tercatat. Pengukuran ini tidak mencakup waktu transfer R2, RSS server,
atau kapasitas jaringan publik. Empat berkas valid berukuran maksimum
membutuhkan hingga sekitar 400 MiB ruang sementara per proses, di luar data
lain. Di [jalur R2](../src/lib/storage.ts), penghitungan CRC32 dan pengiriman
memerlukan dua pembacaan berkas untuk satu PUT yang berhasil tanpa pengulangan.

## Urutan perbaikan

| Prioritas | Tindakan dan titik ukur | Kriteria pemeriksaan |
|---|---|---|
| 1 · Daftar dan urutan | Pada DB uji, bandingkan `EXPLAIN (ANALYZE, BUFFERS)` untuk daftar dan hitungan dengan 20, 100, 101 dan 500 topik. Pisahkan pengukuran sebelum dan sesudah tulis. Ukur waktu tunggu kunci saat dua dosen menyimpan urutan. | Bandingkan p50/p95 lintas putaran. Pastikan seluruh ID aktif muncul sekali, urutan akhir dan audit konsisten ketika penyimpanan bersamaan atau ada topik baru. FR-017/056, AC-004. |
| 1 · Antrean unggah | Ukur jumlah penunggu, waktu sebelum mendapat slot, RSS dan ruang kosong saat 1, 4 dan lebih dari 4 unggahan bersamaan dengan penyimpanan lambat. Antrean belum mempunyai batas waktu sendiri. | Klien yang terputus melepaskan antrean, berkas sementara dibersihkan, tidak ada metadata ganda, dan penggantian aman saat konfirmasi gagal. Sepakati batas waktu dan respons sebelum mengubah kontrak. FR-010–012/052, BR-21, AC-005/006/016. |
| 2 · Analitik | [Analitik](../src/modules/analytics/analytics.service.ts) masih membaca daftar nilai dan ID untuk agregasi. Bandingkan agregasi di PostgreSQL dengan implementasi sekarang pada 10, 100, 1.000 mahasiswa. Catat jumlah baris dan waktu baca. | Jumlah, pembulatan, nilai nol, nilai kosong, kategori dan nilai final mahasiswa yang sudah keluar sama. FR-029–033, AC-011. |
| 2 · Unduhan | Ukur biaya metadata dan isi pada unduhan penuh R2. Evaluasi satu GET jika metadata respons lengkap. | Periksa izin setiap akses, permintaan rentang, 206/416, pembatalan dan larangan cache bersama. FR-015, BR-03, AC-005/014. |

Pemeriksaan regresi mencakup `npm run typecheck`, `npm run lint`,
`npm run build` dan `npm test` pada DB terisolasi. Sebanyak **189 tes unit
dan 314 tes integrasi** lulus tanpa dilewati. Lihat [pengurutan](../tests/integration/topic-order-pagination.test.ts),
[kasus](../tests/integration/cases.test.ts), [analitik](../tests/integration/analytics.test.ts),
[berkas](../tests/integration/material-file-lifecycle.test.ts) dan
[antrean](../tests/unit/material-upload.test.ts). Uji beban daring dan
penerapan backend memerlukan tahap tersendiri.
