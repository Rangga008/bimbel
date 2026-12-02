# Blueprint Aplikasi Siswa (Flutter + REST API) — BimbelGFS

## Konteks
- Backend REST API sudah lengkap: `apps/api` (NestJS) di repo `bimbel/`, auth JWT via POST `/auth/login`, role SISWA.
- Pola referensi: `SMPMuh3-AbsenApp/lib/` (config.dart, api/, models.dart, state/, ui/) — TIRU struktur ini.
- Flutter SDK: cari lokasi install (cek `where flutter` / flutter di PATH AbsenApp).
- Target: Android dulu. Fitur: SEMUA fitur siswa KECUALI export/import.

## Scope fitur (dari portal siswa web — apps/web/src/app/siswa)
1. Login (email+password) → simpan JWT secure_storage, auto-restore sesi
2. Dashboard: ringkasan jadwal hari ini, tagihan aktif, pengumuman
3. Jadwal & sesi (lihat saja)
4. Materi (browse jenjang→mapel→bab→materi, viewer PDF/video/gambar)
5. Latsol: daftar paket → kerjakan soal → lihat pembahasan/hasil
6. Ujian: daftar ujian aktif → kerjakan dengan timer → nilai. WAJIB dukung semua tipe soal: PG, PG kompleks, benar-salah kompleks, isian singkat, uraian, menjodohkan
7. Performa/nilai: riwayat attempt + rekap per mapel
8. Tagihan: daftar invoice + status + riwayat bayar

## Endpoint kunci (verifikasi di apps/api/src/modules)
- POST /auth/login; GET /auth/me
- GET /student/... (lihat student controller: schedule, materials, latsol, exams, attempts, performance, invoices)
- Exam attempt flow: POST /exams/:id/attempts → PUT jawaban → submit (cek exam-attempts)

## Langkah sesi berikutnya
1. `flutter create bimbel_siswa` di folder BimbelGFS/ (org: com.bimbelgfs)
2. Salin pola api client AbsenApp, ganti baseUrl (dev: http://10.0.2.2:3000/api utk emulator; prod: https://bimbelgfs.com/api)
3. Login + auth gate dulu, verifikasi token mengalir, baru fitur per modul
4. Ujian adalah modul paling kompleks — kerjakan belakangan, materi/jadwal dulu

## Catatan
- Media diserve API sebagai URL — pakai cached_network_image / pdf viewer / video_player + chewie
- JANGAN commit git tanpa perintah user (aturan repo)


---

## STATUS IMPLEMENTASI (update terakhir)

Semua modul selesai dibangun di `C:\laragon\www-Aplikasi-Bisnis\BimbelGFS-SiswaApp`:

| Modul | Status |
|---|---|
| Fondasi (login JWT + refresh, shell 6 tab) | ✅ |
| Beranda (poin, kehadiran, sesi, ujian terbuka + menu Tagihan/Performa) | ✅ |
| Jadwal per tanggal | ✅ |
| Materi (per mapel, detail, lampiran) | ✅ |
| Latsol (semua tipe soal, autosave, resume, pembahasan) | ✅ |
| Tagihan (invoice berjalan + riwayat bayar, read-only) | ✅ |
| Performa (statistik, riwayat ujian, analisis topik) | ✅ |
| Ujian (subtes berurutan + timer + auto-submit, semua tipe soal) | ✅ |

`flutter analyze` bersih.

### PERUBAHAN BACKEND yang dibutuhkan aplikasi (WAJIB deploy produksi)
1. `payments.service.ts` — `allowedStudentIds` fallback ke profil siswa sendiri
   (sebelumnya hanya ortu; siswa tanpa ortu selalu 403).
2. `seed.ts` — `PAYMENT_VIEW_OWN` ditambahkan ke role SISWA.
   **Produksi: permission harus di-grant manual atau re-seed** — contoh SQL:
   ```sql
   INSERT INTO role_permissions (id, "roleId", "permissionId")
   SELECT gen_random_uuid()::text, r.id, p.id FROM roles r, permissions p
   WHERE r.name='SISWA' AND p.code='payment.view_own'
     AND NOT EXISTS (SELECT 1 FROM role_permissions rp
                     WHERE rp."roleId"=r.id AND rp."permissionId"=p.id);
   ```

### Batasan yang disengaja (backlog)
- KaTeX rumus matematika tampil teks mentah (butuh flutter_math_fork)
- Kode akses ujian (redeem access code) belum ada di mobile
- Proctoring (deteksi keluar aplikasi) belum — web punya, mobile menyusul
- Upload bukti bayar dari aplikasi siswa belum (sengaja: domain ortu)
