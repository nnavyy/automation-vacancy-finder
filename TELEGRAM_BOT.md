# Bot Telegram dan daftar Saved

## Perbaikan 30 Desember 2026

[Bot @Wongkiisbot](https://t.me/Wongkiisbot) masih dapat mengirim kartu lowongan, tetapi Telegram mendapat HTTP 401 saat meneruskan klik dan perintah ke server. Variabel `TELEGRAM_WEBHOOK_SECRET` belum tersedia di Vercel Production. Satu pembaruan tertahan saat pemeriksaan awal.

Secret baru disimpan sebagai variabel sensitif di Vercel. Setelah penerapan, server mendaftarkan ulang webhook untuk `message` dan `callback_query` tanpa membuang antrean. [Pendaftaran webhook](src/app/api/telegram/setup-webhook/route.ts) memeriksa hasil pemasangan menu dan alamat tujuan. [Penerima pembaruan](src/app/api/telegram/webhook/route.ts) tetap menolak permintaan tanpa secret. [Telegram Bot API](https://core.telegram.org/bots/api#setwebhook) menjelaskan cara Telegram mengirim secret melalui header.

## Memakai bot

1. Buka **Settings → Telegram** di dashboard, lalu pilih **Connect in Telegram**. Akun yang sudah terhubung dapat langsung menjalankan `/start`. Bot juga menerima `/link TOKEN` dan token yang ditempel langsung.
2. Tekan **Save** pada kartu lowongan. Setelah muncul **Saved for Later**, pilih **View Saved** atau kirim `/saved`. Nama posisi membuka tautan lowongan jika tersedia.
3. Tekan **Remove from Saved** pada konfirmasi atau **Remove #…** di samping nama posisi pada daftar. Bot memperbarui daftar yang sama. Status berubah dari `saved` ke `new` sesuai perilaku dashboard. Data lowongan dan riwayat tindakan tetap tersimpan.
4. Tekan **Undo removal** untuk mengembalikan lowongan terakhir yang dihapus selama statusnya masih `new`. Tombol muncul pada hasil penghapusan, termasuk ketika daftar kosong. Setelah berpindah halaman, gunakan **Save** di kartu asal untuk menyimpan kembali.
5. Gunakan **Previous** dan **Next** untuk melihat halaman lain. Setiap halaman memuat hingga lima simpanan atau sepuluh lamaran. Kirim `/saved` lagi untuk mendapatkan tombol pada daftar lama.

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

## Hasil pemeriksaan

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

Skrip uji PostgreSQL berada di `B:\Projects\hh.jobs\hh-telegram-webhook\scratch\telegram-postgres.ts`. Pengujian memakai `npx.cmd tsx scratch/telegram-postgres.ts` dengan basis data terpisah di `127.0.0.1:55738`. Server uji sudah dihentikan. Folder `scratch/pg-check` di salinan rilis tetap tersimpan lokal dan dikecualikan dari Git dan Vercel.

## Versi rilis

Cabang lokal `codex/telegram-webhook-fix` di `B:\Projects\hh.jobs\hh-telegram-webhook` berangkat dari versi produksi `e3c2642`. Commit `ba90a10` memperbaiki perintah dan tombol. Commit `2899170` menambahkan hapus dan pemulihan. Rilis dikirim langsung ke Vercel. GitHub `main` belum memuat kedua commit. Sertakan perubahan cabang rilis sebelum penerapan berikutnya dari GitHub agar fitur bot tetap tersedia.

Ruang kerja awal menggunakan alur pengiriman yang berbeda. Di kedua versi, pengiriman kartu secara manual hanya mengubah status `new` atau `analyzed` menjadi `notified` agar status simpanan dan lamaran tetap terjaga.
