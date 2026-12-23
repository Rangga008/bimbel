-- Formulir buku tamu / info pendaftaran dinamis (pengganti Google Form)
CREATE TABLE "form_questions" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "options" JSONB,
    "required" BOOLEAN NOT NULL DEFAULT false,
    "helpText" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "form_questions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "form_submissions" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "programInterest" TEXT,
    "reviewerNotes" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "form_submissions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "form_answers" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    CONSTRAINT "form_answers_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "form_submissions_status_createdAt_idx" ON "form_submissions"("status", "createdAt");
CREATE INDEX "form_answers_submissionId_idx" ON "form_answers"("submissionId");

ALTER TABLE "form_submissions" ADD CONSTRAINT "form_submissions_reviewedById_fkey"
    FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "form_answers" ADD CONSTRAINT "form_answers_submissionId_fkey"
    FOREIGN KEY ("submissionId") REFERENCES "form_submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "form_answers" ADD CONSTRAINT "form_answers_questionId_fkey"
    FOREIGN KEY ("questionId") REFERENCES "form_questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Pertanyaan bawaan — sekali saja saat migrasi (bukan seed berulang), supaya
-- formulir publik langsung bisa dipakai setelah deploy. Admin bebas mengubah/
-- menonaktifkan/menghapus lewat menu Susun Formulir tanpa takut dibuat ulang.
INSERT INTO "form_questions" ("id", "label", "type", "options", "required", "helpText", "sortOrder", "isActive", "createdAt", "updatedAt") VALUES
    (gen_random_uuid()::text, 'Nama lengkap calon siswa', 'TEXT', NULL, true, NULL, 1, true, now(), now()),
    (gen_random_uuid()::text, 'Nama orang tua / wali', 'TEXT', NULL, true, NULL, 2, true, now(), now()),
    (gen_random_uuid()::text, 'Nomor WhatsApp aktif', 'PHONE', NULL, true, 'Isi nomor yang aktif WhatsApp — admin menghubungi lewat nomor ini.', 3, true, now(), now()),
    (gen_random_uuid()::text, 'Kelas / jenjang sekolah saat ini', 'SELECT', '["PAUD/TK","Kelas 1 SD","Kelas 2 SD","Kelas 3 SD","Kelas 4 SD","Kelas 5 SD","Kelas 6 SD","Kelas 7 SMP","Kelas 8 SMP","Kelas 9 SMP","Kelas 10 SMA","Kelas 11 SMA","Kelas 12 SMA","Gap year / alumni"]'::jsonb, true, NULL, 4, true, now(), now()),
    (gen_random_uuid()::text, 'Program yang diminati', 'TEXT', NULL, false, 'mis. Reguler SD, Privat Matematika, B. Inggris — boleh dikosongkan bila belum tahu.', 5, true, now(), now()),
    (gen_random_uuid()::text, 'Hari/jadwal yang diinginkan', 'TEXT', NULL, false, NULL, 6, true, now(), now()),
    (gen_random_uuid()::text, 'Pertanyaan atau catatan tambahan', 'TEXTAREA', NULL, false, NULL, 7, true, now(), now());
