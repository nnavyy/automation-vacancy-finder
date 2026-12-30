# Bot Telegram dan daftar Saved

## Perbaikan 30 Desember 2026

[Bot @Wongkiisbot](https://t.me/Wongkiisbot) masih dapat mengirim kartu lowongan, tetapi Telegram mendapat HTTP 401 saat meneruskan klik dan perintah ke server. Variabel `TELEGRAM_WEBHOOK_SECRET` belum tersedia di Vercel Production. Satu pembaruan tertahan saat pemeriksaan awal.

Secret baru disimpan sebagai variabel sensitif di Vercel. Setelah penerapan, server mendaftarkan ulang webhook untuk `message` dan `callback_query` tanpa membuang antrean. [Pendaftaran webhook](src/app/api/telegram/setup-webhook/route.ts) memeriksa hasil pemasangan menu dan alamat tujuan. [Penerima pembaruan](src/app/api/telegram/webhook/route.ts) tetap menolak permintaan tanpa secret. [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook) menjelaskan cara Telegram mengirim secret melalui header.

## Memakai bot

1. Buka **Settings → Telegram** di dashboard, lalu pilih **Connect in Telegram**. Akun yang sudah terhubung dapat langsung menjalankan `/start`. Bot juga menerima `/link TOKEN` dan token yang ditempel langsung.
2. Tekan **Save** pada kartu lowongan. Setelah muncul **Saved for Later**, pilih **View Saved** atau kirim `/saved`. Nama posisi membuka tautan lowongan jika tersedia.

## Mengelola simpanan

**Telegram.** Kirim `/saved` untuk membuka daftar terbaru. Tekan judul untuk membuka lowongan. Tekan **Remove #2** untuk mengeluarkan lowongan nomor dua dari Saved. Pada pesan konfirmasi Save, tombol **Remove from Saved** tetap tersedia.

Untuk menghapus beberapa simpanan sekaligus, tekan **Select multiple**, pilih judul yang ingin dihapus, lalu tekan **Remove (jumlah)**. Tanda centang menunjukkan pilihan aktif. **Select all** memilih paling banyak lima lowongan di halaman yang terbuka. **Clear** mengosongkan pilihan. **Back** kembali ke daftar tanpa mengubah data. Selama memilih, bot hanya memperbarui [tombol di pesan yang sama](https://core.telegram.org/bots/api#editmessagereplymarkup).

**Web.** Buka [Saved vacancies](https://automation-vacancy-finder-phi.vercel.app/dashboard/saved). Tekan **Remove** di baris lowongan untuk menghapus satu simpanan. Untuk memilih beberapa, centang kotak di sisi kiri, lalu pilih baris lain lewat kotak atau judul. Tekan **Remove (jumlah)** di bagian atas. **Select this page** memilih maksimal 20 lowongan pada halaman aktif. **Cancel** atau tombol Esc membatalkan pilihan. Halaman menampilkan perubahan langsung dan mengembalikan baris jika permintaan gagal.

**Mengembalikan pilihan.** Tekan **Undo removal** pada pesan Telegram atau **Undo** di web. Satu tindakan mengembalikan simpanan yang baru dihapus ke urutan semula. Jika halaman terakhir kosong, daftar menampilkan halaman sebelumnya. Setelah Undo, daftar kembali ke halaman asal. Undo di web tersedia sampai pemberitahuan ditutup, diganti, atau halaman dimuat ulang.

Penghapusan hanya mengubah status `saved` ke `new`. Riwayat dan data lowongan tetap ada. Setiap kelompok perubahan memiliki kode pemulihan sendiri. Server mencocokkan pemilik, status dan waktu perubahan agar Undo tidak menimpa lamaran atau penghapusan yang lebih baru. [Logika penyimpanan dan pemulihan](src/lib/savedActions.ts) · [API web](src/app/api/vacancies/saved/route.ts) · [Daftar web](src/app/dashboard/saved/SavedList.tsx).

## Tindakan lain

**Mark Applied** mencatat lamaran manual yang dapat dilihat lewat `/applied`. Pengguna tetap mengirim lamaran sendiri ke pemberi kerja. **Skip** menandai lowongan sebagai dilewati. **Regenerate** membuat draf baru dengan profil aktif. Untuk menulis sendiri, pilih **Type Manual** lalu balas pesan permintaan surat. Perintah seperti `/saved` tetap diproses sebagai perintah saat bot menunggu balasan.

Gunakan `/profiles` untuk memilih profil, `/lang en` atau `/lang ru` untuk mengganti bahasa, `/help` untuk membuka panduan, dan `/disconnect` atau `/unlink` untuk memutus tautan akun.

## Menjaga koneksi

Simpan `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET` dan URL HTTPS publik (`APP_BASE_URL` atau `NEXT_PUBLIC_APP_URL`) di lingkungan server. Jika nama bot berubah, sesuaikan `TELEGRAM_BOT_USERNAME`. Terapkan ulang setelah mengganti konfigurasi. Jalankan pendaftaran dari PowerShell dengan `CRON_SECRET` tersedia di lingkungan proses. Perintah pendaftaran mengubah tujuan webhook bot bersama.

```powershell
$site = 'https://automation-vacancy-finder-phi.vercel.app'
Invoke-RestMethod "$site/api/telegram/webhook"
Invoke-RestMethod "$site/api/telegram/setup-webhook" -Headers @{ Authorization = "Bearer $env:CRON_SECRET" }
```

Status `configured` hanya memeriksa konfigurasi server. Hasil pendaftaran yang berhasil menampilkan `ok = true`, alamat tujuan dan kedua tipe pembaruan. Periksa `pendingUpdates` serta [getWebhookInfo](https://core.telegram.org/bots/api#getwebhookinfo) jika bot berhenti merespons.

## Pemeriksaan pilihan dan Undo

Pada 30 Desember 2026 pukul 16.24 WIB, domain aplikasi mengarah ke [rilis pilihan dan Undo](https://vercel.com/xs-projects-5c4d7171/automation-vacancy-finder/FonBXDpu8kh4bHDZHLUQSMAUeC33). Webhook mengembalikan HTTP 200. Telegram melaporkan delapan perintah dan nol pembaruan tertunda. API Saved menolak permintaan tanpa sesi dengan HTTP 401.

- Seluruh 252 tes di 39 berkas pada cabang rilis lulus. Rangkaian mencakup 35 [tes webhook](tests/lib/telegramWebhook.test.ts), 9 [tes API](tests/lib/savedActions.test.ts) dan 3 [tes antarmuka](tests/ui/SavedList.test.tsx). Ketiga berkas juga lulus di ruang kerja awal. TypeScript lulus di kedua versi. ESLint lulus untuk kode fitur pada cabang rilis.
- Uji Chrome dengan akun lokal memeriksa tampilan desktop 1440 piksel dan ponsel 390 serta 360 piksel. Hapus satu, hapus beberapa, hapus semua dan Undo berhasil. Pada daftar berisi 21 lowongan, menghapus entri terakhir di halaman kedua membuka halaman pertama. Undo mengembalikan entri ke halaman kedua.
- Di web, daftar satu halaman dapat diperbarui dari satu respons API. Uji lokal mencatat satu POST per tindakan tanpa permintaan halaman tambahan. Daftar beberapa halaman dimuat ulang untuk mengisi baris kosong. Durasi dari aplikasi Telegram pribadi dan jaringan pengguna belum diukur.
- Uji PostgreSQL dengan respons Telegram simulasi memastikan bahwa penambahan lowongan di tengah proses pemilihan tidak mengubah sasaran penghapusan. Uji juga memastikan bahwa perubahan status menjadi Applied, entri milik akun lain, dan penghapusan yang lebih baru tetap aman saat pengguna menekan Undo.

Jalankan pemeriksaan dari direktori proyek. Skrip uji browser lokal `scratch/web-saved.ts` memakai akun uji dan server lokal di `127.0.0.1:3748` dengan PostgreSQL terpisah di `127.0.0.1:55738`.

```powershell
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm.cmd test -- tests/lib/telegramWebhook.test.ts tests/lib/savedActions.test.ts tests/ui/SavedList.test.tsx --maxWorkers=1 --minWorkers=1
npm.cmd test -- --maxWorkers=2 --minWorkers=1 --reporter=dot
npx.cmd tsc --noEmit --pretty false
npx.cmd eslint src/app/dashboard/saved src/app/api/telegram/webhook/route.ts src/app/api/vacancies/saved src/lib/savedActions.ts
```

## Pemeriksaan rilis awal

- [Tes webhook](tests/lib/telegramWebhook.test.ts) mencakup 32 kasus. Seluruh 237 tes pada cabang rilis dan 271 tes di ruang kerja awal lulus. Kedua rangkaian memakai versi dasar berbeda.
- Pada PostgreSQL 17.12 sementara, transaksi [penyimpanan](src/lib/feedbackLearning.ts) menulis status, umpan balik, dan log secara bersamaan. Dua klik Save berurutan menghasilkan satu entri umpan balik. Pemeriksaan juga mencakup hapus, pemulihan, daftar kosong, status Applied, pemisahan akun, perintah menu, pergantian profil, bahasa dan surat lamaran.
- Pemeriksaan PostgreSQL memakai akun uji, respons Telegram simulasi, dan draf cadangan tanpa layanan AI eksternal. Tidak ada pesan uji yang dikirim ke pengguna Telegram.
- TypeScript dan ESLint pada kode bot lulus. Perintah uji dijalankan dari direktori proyek dengan dependensi yang sudah terpasang.

```powershell
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm.cmd test -- tests/lib/telegramWebhook.test.ts
npm.cmd test -- --maxWorkers=2 --minWorkers=1 --reporter=dot
npx.cmd tsc --noEmit --pretty false
npx.cmd eslint src/app/api/telegram/setup-webhook/route.ts src/app/api/telegram/webhook/route.ts src/lib/feedbackLearning.ts src/lib/telegramCommands.ts
```

Pemeriksaan produksi pada 30 Desember 2026 pukul 16.04 WIB mengonfirmasi bahwa [domain aplikasi](https://automation-vacancy-finder-phi.vercel.app/api/telegram/webhook) sudah mengarah ke [rilis dengan fitur hapus](https://vercel.com/xs-projects-5c4d7171/automation-vacancy-finder/FHL9dFjNU9X3ycmnNXbNXLaMQeM6). POST tanpa data percakapan dengan secret yang benar menghasilkan HTTP 200. Tanpa secret, server mengembalikan HTTP 401. Telegram mencatat nol pembaruan tertunda, tanpa galat terakhir, dan delapan perintah menu. Pengujian tidak melibatkan klik melalui akun Telegram pribadi.

Pengujian PostgreSQL lokal memakai `npx.cmd tsx scratch/telegram-postgres.ts` dengan basis data terpisah di `127.0.0.1:55738`. Server uji sudah dihentikan. Folder `scratch/pg-check` di salinan rilis tetap tersimpan lokal dan dikecualikan dari Git dan Vercel.

## Sinkronisasi GitHub dan Vercel

Rilis 30 Desember 2026 berangkat dari `e3c2642`. Commit [ba90a10](https://github.com/nnavyy/automation-vacancy-finder/commit/ba90a10) memperbaiki perintah dan tombol Telegram. Commit [2899170](https://github.com/nnavyy/automation-vacancy-finder/commit/2899170) menambahkan hapus dan pemulihan. Commit [27b98a1](https://github.com/nnavyy/automation-vacancy-finder/commit/27b98a19830ee94a70937a87a92ffd58a10440f7) menambahkan pilihan beberapa simpanan dan pemulihan sesuai urutan di Telegram dan web.

Cabang rilis menyatukan perubahan bot, halaman Saved, tes dan panduan untuk [GitHub main](https://github.com/nnavyy/automation-vacancy-finder/tree/main). Kode aplikasi dan tes sama dengan [versi yang diterapkan langsung ke Vercel](https://vercel.com/xs-projects-5c4d7171/automation-vacancy-finder/FonBXDpu8kh4bHDZHLUQSMAUeC33). Perubahan setelah `27b98a1` dalam rilis hanya memperbarui panduan. Secret tetap tersimpan di Vercel.

Perintah pemeriksaan sebelum dan sesudah pengiriman dari cabang rilis adalah sebagai berikut.

```powershell
git fetch --no-tags origin refs/heads/main:refs/remotes/origin/main
git diff --check origin/main HEAD
git diff --exit-code 27b98a1 HEAD -- src tests
git push origin HEAD:refs/heads/main
git ls-remote origin refs/heads/main
git rev-parse HEAD
```

Dua perintah terakhir harus menghasilkan ID commit yang sama. Pengiriman kartu secara manual hanya mengubah status `new` atau `analyzed` menjadi `notified` agar status simpanan dan lamaran tetap terjaga.
