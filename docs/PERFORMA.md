# Performa API EduVARK

## Stabilisasi sesudah 1.1.0 · 1 Januari 2027

**Analitik untuk 1.000 mahasiswa kini mengembalikan 1.003 baris dari PostgreSQL
ke aplikasi, sebelumnya 5.003.** Setiap mahasiswa tetap muncul dengan nilai
per kategori asal. Nilai 0, nilai kosong dan nilai final setelah mahasiswa
keluar kelas tetap dibedakan.

### Waktu di lapisan layanan

Perbandingan menggunakan `d4c2f7c` (A) dan kode pada branch ini (B).
Pengujian lokal dengan PostgreSQL 18.7 berjalan dalam urutan A–B–B–A.
Setiap putaran memakai tiga pemanasan dan 20 sampel terukur per operasi.
Tabel menampilkan rentang hasil dua putaran untuk tiap versi dalam milidetik.
Penghitungan SQL mencakup perintah transaksi di layanan. Autentikasi HTTP,
jaringan luar dan waktu layar berada di luar pengukuran ini.

| Skenario | SQL A → B | Median A → B (ms) | p95 A → B (ms) |
|---|---:|---:|---:|
| Analitik satu topik, 1.000 mahasiswa | 9 → 6 | 6,765–6,907 → 4,149–4,154 | 7,815–9,269 → 4,437–4,702 |
| Halaman dosen berisi 100 dari 500 topik setelah pengurutan | 5 → 1 | 1,261–1,320 → 0,845–0,854 | 1,301–1,392 → 0,895–0,929 |
| Simpan urutan yang sama, 500 topik | 8 → 7 | 10,735–11,600 → 4,337–4,341 | 11,249–12,769 → 5,520–5,776 |

Saat 100 posisi dibalik, median A sebesar 3,247–4,238 ms dan B sebesar
3,528–3,555 ms. Rentangnya tumpang tindih. Manfaat paling jelas terjadi
ketika banyak posisi sudah benar. Uji analitik memakai dua feedback per
mahasiswa (0 dan 85) dan satu nilai final 79. Uji kesetaraan tambahan
membandingkan 212 variasi analitik dan 30 halaman dengan versi A.

- [Daftar topik](../src/modules/topics/topics.repository.ts) membaca akses
  kelas, total dan isi halaman dalam satu pernyataan SQL. Satu halaman kosong
  masih membawa total. Kelas yang tidak dapat diakses tetap ditolak.
- [Pengurutan](../src/modules/topics/topics.service.ts) hanya memindahkan
  posisi yang berpotensi berbenturan ke posisi sementara. Pembaruan akhir
  tetap mencakup semua topik agar pemicu waktu dan audit tetap berlaku.
  Uji tambahan mencakup 60 permutasi pada 137 topik dan dua penyimpanan
  bersamaan oleh dosen kelas yang sama.
- [Analitik](../src/modules/analytics/analytics.repository.ts) mengambil satu
  baris per mahasiswa aktif beserta feedback. PostgreSQL menghitung jumlah
  dan total nilai akhir. Pembulatan tetap di layanan. Uji memeriksa nilai
  nol, kategori historis, waktu yang sama dan status keanggotaan berubah.

### Berkas privat dan beban unggahan

Untuk unduhan penuh, [lapisan penyimpanan](../src/lib/storage.ts) mengambil
metadata dari respons GET yang sama. Jika panjang konten tidak tersedia,
stream pertama ditutup sebelum HEAD dan GET ulang. HEAD tanpa isi dan
rentang yang tidak valid hanya membaca metadata. Permintaan rentang valid
tetap memeriksa `If-Range`. Otorisasi mendahului akses objek, dan respons
tetap memakai `Cache-Control: no-store`.

[Tes unduhan](../tests/integration/material-download-storage.test.ts) memakai
AWS SDK dan server objek di loopback. Tes mencakup 200, 206, 404, 416,
penutupan sebelum header dan pemutusan saat isi sedang dikirim.
[Tes antrean](../tests/unit/material-upload.test.ts) memeriksa pelepasan slot
termasuk ketika pengguna meninggalkan unggahan yang sedang berjalan.

Pada simulasi penyimpanan dengan jeda 120 ms dan berkas 8 MiB per klien,
1, 4, 5 dan 9 klien bersamaan menghasilkan puncak 1, 4, 4 dan 4 direktori
sementara. Tidak ada direktori tersisa setelah selesai. RSS proses termasuk
klien uji mencapai sekitar 75, 109, 129 dan 146 MiB. Penangan unggahan
kesembilan mulai sekitar 306 ms sejak awal uji. Batas tetap empat unggahan
per proses. Waktu antre tidak dibatasi dengan tenggat baru.

### Verifikasi dan batas

Gunakan basis data uji baru yang terisolasi dengan tujuh migrasi dan
penyimpanan lokal. Pastikan nama, alamat loopback, port, dan direktori data
sebelum menjalankan integrasi yang mereset data. Pada 1 Januari, perintah
`npm run typecheck`, `npm run lint`, `npm run build` dan `npm test` selesai
dengan kode 0. Sebanyak **190 tes unit dan 329 tes integrasi** lulus
tanpa ada yang dilewati. Lihat regresi
[tiga peran](../tests/integration/role-journey.test.ts),
[daftar dan urutan](../tests/integration/topic-order-pagination.test.ts) serta
[analitik](../tests/integration/analytics.test.ts).

Dalam uji terpisah, klien Retrofit Android di JVM mengeksekusi 46 metode
terhadap Express lokal, termasuk pembacaan 205 topik sebelum dan sesudah
urutan dibalik. Dosen dan mahasiswa masing-masing membaca tiga halaman per daftar.
Pengukuran ini belum membuktikan latensi Fly.io atau transfer R2 langsung.

## Audit 1.1.0 · 29 Desember 2026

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

## Prioritas yang dicatat pada 29 Desember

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
