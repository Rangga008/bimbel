-- Tanggal daftar asli pada pendaftaran (khususnya migrasi data lama) —
-- null = sama dengan createdAt (pendaftaran biasa). Dipakai untuk melacak
-- sudah berapa bulan siswa berjalan di programnya.
ALTER TABLE "enrollments" ADD COLUMN "registeredAt" TIMESTAMP(3);
