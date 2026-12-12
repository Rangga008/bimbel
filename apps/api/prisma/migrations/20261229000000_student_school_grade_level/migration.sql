-- Kelas & jenjang sekolah siswa — catatan profil (mis. kelas "9", jenjang "SMP"),
-- melengkapi schoolOrigin. Bukan penempatan kelompok/jenjang program bimbel.
ALTER TABLE "students" ADD COLUMN "schoolGrade" TEXT;
ALTER TABLE "students" ADD COLUMN "schoolLevel" TEXT;
