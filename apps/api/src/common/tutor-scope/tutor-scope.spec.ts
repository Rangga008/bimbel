/**
 * Regression test — scope konten siswa. Bug yang dicegah: program (mis.
 * "Kelas Reguler") dipakai lintas jenjang, dan pencocokan scope memakai OR
 * longgar — konten SMA Kelas 12 tampil ke siswa SD hanya karena sama-sama
 * dalam program yang sama. Aturan benar: SETIAP dimensi yang dideklarasikan
 * konten harus ada di scope siswa; dimensi null = terbuka untuk semua.
 */
import { ForbiddenException } from '@nestjs/common';
import { TutorScopeService } from './tutor-scope.service';

describe('TutorScopeService — scope konten siswa', () => {
  // Hanya dua method murni yang diuji — prisma tidak disentuh.
  const svc = new TutorScopeService(null as never);

  const scopeKelas6 = {
    programIds: ['prog-reguler'],
    levelIds: ['sd-6'],
    groupIds: ['grp-6a'],
    subjectIds: ['mtk-sd', 'bindo-sd'],
  };

  describe('assertStudentRef', () => {
    it('konten jenjang lain di program yang sama DITOLAK', () => {
      // Inti bug: SMA Kelas 12 + program sama — dulu lolos lewat programId.
      expect(() =>
        svc.assertStudentRef(scopeKelas6, {
          programId: 'prog-reguler',
          levelId: 'sma-12',
          subjectId: 'snbt',
        }),
      ).toThrow(ForbiddenException);
    });

    it('konten jenjang sendiri dalam program yang sama diterima', () => {
      expect(() =>
        svc.assertStudentRef(scopeKelas6, {
          programId: 'prog-reguler',
          levelId: 'sd-6',
        }),
      ).not.toThrow();
    });

    it('konten umum (tanpa taksonomi) terbuka untuk semua', () => {
      expect(() =>
        svc.assertStudentRef(scopeKelas6, {}),
      ).not.toThrow();
    });

    it('konten yang hanya menyebut mapel di luar jenjang siswa ditolak', () => {
      expect(() =>
        svc.assertStudentRef(scopeKelas6, { subjectId: 'snbt' }),
      ).toThrow(ForbiddenException);
    });

    it('konten parsial (hanya program) tetap terbuka — jenjang tidak disebut', () => {
      // Program saja tanpa level/mapel memang berarti lintas jenjang —
      // pengetagihan level yang benar adalah tanggung jawab admin konten.
      expect(() =>
        svc.assertStudentRef(scopeKelas6, { programId: 'prog-reguler' }),
      ).not.toThrow();
    });

    it('konten grup lain ditolak walau jenjang sama', () => {
      expect(() =>
        svc.assertStudentRef(scopeKelas6, {
          levelId: 'sd-6',
          groupId: 'grp-6b-lain',
        }),
      ).toThrow(ForbiddenException);
    });
  });

  describe('studentContentWhere', () => {
    it('menghasilkan AND per dimensi, bukan OR lintas dimensi', () => {
      const where = svc.studentContentWhere(scopeKelas6) as {
        AND: Array<{ OR: unknown[] }>;
      };
      expect(Array.isArray(where.AND)).toBe(true);
      // 4 dimensi: program, level, group, subject
      expect(where.AND).toHaveLength(4);
      const json = JSON.stringify(where);
      // Tiap dimensi punya cabang null (terbuka) dan cabang in-scope.
      expect(json).toContain('"programId":null');
      expect(json).toContain('"levelId":null');
      expect(json).toContain('"subjectId":null');
      expect(json).toContain('"in":["prog-reguler"]');
      expect(json).toContain('"in":["sd-6"]');
    });

    it('tanpa group saat diminta (latsol tidak punya target kelompok)', () => {
      const where = svc.studentContentWhere(scopeKelas6, { group: false }) as {
        AND: unknown[];
      };
      expect(where.AND).toHaveLength(3);
    });

    it('scope kosong hanya membuka konten umum', () => {
      const kosong = svc.studentContentWhere({
        programIds: [],
        levelIds: [],
        groupIds: [],
        subjectIds: [],
      }) as { AND: Array<{ OR: unknown[] }> };
      // { in: [] } tidak pernah cocok — hanya konten all-null yang lolos.
      const json = JSON.stringify(kosong);
      expect(json).toContain('"in":[]');
    });
  });
});
