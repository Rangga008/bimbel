// Feedback per sesi pertemuan — berjalan berdampingan dengan feedback mingguan.
// Ortu/siswa mengisi setelah sesi berlangsung; tutor membaca feedback sesi yang
// dia ajar; admin membaca semuanya — bisa ditarik per minggu atau per bulan,
// dengan penyaring per kelompok / jenjang / mapel / sesi / tutor / siswa.
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import ExcelJS from 'exceljs';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TutorScopeService } from '../../common/tutor-scope/tutor-scope.service';
import { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import type {
  BrowseSessionFeedbackQueryDto,
  SubmitSessionFeedbackDto,
} from './dto/feedback.dto';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Jendela pengisian: sesi hingga 21 hari ke belakang yang sudah berlangsung. */
const FILL_WINDOW_MS = 21 * DAY_MS;
const DAY_NAMES = [
  'Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu',
];
const MONTH_NAMES = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
];

function fmtDateTime(d: Date) {
  return `${DAY_NAMES[d.getDay()]}, ${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

@Injectable()
export class SessionFeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tutorScope: TutorScopeService,
  ) {}

  /** Senin 00:00 UTC untuk tanggal apa pun — sama dengan logika feedback mingguan. */
  private weekStartOf(input?: Date | string): Date {
    const d = input ? new Date(input) : new Date();
    const base = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
    );
    const dow = base.getUTCDay();
    const diff = (dow + 6) % 7;
    base.setUTCDate(base.getUTCDate() - diff);
    return base;
  }

  /**
   * Rentang periode dari query browse: `month` (YYYY-MM) menang bila keduanya
   * ada; kosong = minggu berjalan. Mengembalikan [start, end) + label.
   */
  private periodRange(q: BrowseSessionFeedbackQueryDto): {
    start: Date;
    end: Date;
    mode: 'week' | 'month';
  } {
    if (q.month) {
      const m = /^(\d{4})-(\d{2})$/.exec(q.month);
      if (!m) throw new BadRequestException('Format month harus YYYY-MM.');
      const year = Number(m[1]);
      const month = Number(m[2]);
      if (month < 1 || month > 12)
        throw new BadRequestException('Bulan tidak valid.');
      const start = new Date(Date.UTC(year, month - 1, 1));
      const end = new Date(Date.UTC(year, month, 1));
      return { start, end, mode: 'month' };
    }
    const start = this.weekStartOf(q.week);
    const end = new Date(start.getTime() + 7 * DAY_MS);
    return { start, end, mode: 'week' };
  }

  /** Select + bentuk sesi yang dipakai bersama (pengisian & browse). */
  private readonly sessionSelect = {
    id: true,
    startsAt: true,
    endsAt: true,
    status: true,
    groupId: true,
    tutorId: true,
    subjectId: true,
    group: {
      select: {
        id: true,
        name: true,
        code: true,
        levelId: true,
        level: { select: { id: true, name: true } },
      },
    },
    subject: { select: { id: true, name: true, code: true } },
    schedule: {
      select: { subject: { select: { id: true, name: true, code: true } } },
    },
    tutor: { select: { id: true, user: { select: { name: true } } } },
  } as const;

  /** Mapel efektif sesi: subject eksplisit, jatuh ke mapel jadwal asalnya. */
  private effectiveSubject(s: {
    subject: { id: string; name: string; code: string } | null;
    schedule: { subject: { id: string; name: string; code: string } | null } | null;
  }) {
    return s.subject ?? s.schedule?.subject ?? null;
  }

  // ===== Pengisian (ortu & siswa) =====

  /** Profil siswa yang boleh diisi pemanggil — ortu → anak-anaknya, siswa → dirinya. */
  private async ownedStudents(actor: AuthenticatedUser) {
    if (actor.roles.includes('ORANG_TUA')) {
      const parent = await this.prisma.parent.findUnique({
        where: { userId: actor.id },
        select: { id: true },
      });
      if (!parent) throw new NotFoundException('Profil orang tua tidak ditemukan.');
      const links = await this.prisma.parentStudent.findMany({
        where: { parentId: parent.id },
        select: {
          student: {
            select: {
              id: true,
              isActive: true,
              user: { select: { name: true } },
              groupMembers: { select: { groupId: true } },
            },
          },
        },
      });
      return {
        authorRole: 'ORANG_TUA' as const,
        parentId: parent.id,
        students: links.map((l) => ({
          id: l.student.id,
          name: l.student.user.name,
          groupIds: l.student.groupMembers.map((m) => m.groupId),
        })),
      };
    }
    if (actor.roles.includes('SISWA')) {
      const student = await this.prisma.student.findUnique({
        where: { userId: actor.id },
        select: {
          id: true,
          user: { select: { name: true } },
          groupMembers: { select: { groupId: true } },
        },
      });
      if (!student) throw new NotFoundException('Profil siswa tidak ditemukan.');
      return {
        authorRole: 'SISWA' as const,
        parentId: null,
        students: [
          {
            id: student.id,
            name: student.user.name,
            groupIds: student.groupMembers.map((m) => m.groupId),
          },
        ],
      };
    }
    throw new ForbiddenException('Hanya akun orang tua atau siswa.');
  }

  /**
   * Konteks pengisian per sesi: tiap siswa, sesi kelompoknya yang sudah
   * berlangsung dalam 21 hari terakhir (terbaru dulu), beserta entri yang
   * sudah ada agar form bisa menampilkan isian sebelumnya.
   */
  async mySessionContext(actor: AuthenticatedUser) {
    const { authorRole, students } = await this.ownedStudents(actor);
    const now = new Date();
    const windowStart = new Date(now.getTime() - FILL_WINDOW_MS);

    const out = [] as Array<{
      id: string;
      name: string;
      sessions: Array<Record<string, unknown>>;
    }>;
    for (const st of students) {
      if (!st.groupIds.length) {
        out.push({ id: st.id, name: st.name, sessions: [] });
        continue;
      }
      const sessions = await this.prisma.session.findMany({
        where: {
          groupId: { in: st.groupIds },
          startsAt: { gte: windowStart, lte: now },
          status: { not: 'CANCELLED' },
        },
        orderBy: { startsAt: 'desc' },
        take: 30,
        select: this.sessionSelect,
      });
      const entries = await this.prisma.sessionFeedback.findMany({
        where: {
          studentId: st.id,
          sessionId: { in: sessions.map((s) => s.id) },
        },
        select: {
          sessionId: true,
          content: true,
          authorRole: true,
          updatedAt: true,
        },
      });
      const entryBySession = new Map(entries.map((e) => [e.sessionId, e]));
      out.push({
        id: st.id,
        name: st.name,
        sessions: sessions.map((s) => ({
          id: s.id,
          startsAt: s.startsAt,
          endsAt: s.endsAt,
          status: s.status,
          group: { id: s.group.id, name: s.group.name, code: s.group.code },
          levelName: s.group.level?.name ?? null,
          subject: this.effectiveSubject(s),
          tutorName: s.tutor?.user.name ?? null,
          entry: entryBySession.get(s.id) ?? null,
        })),
      });
    }
    return { authorRole, students: out };
  }

  /** Upsert feedback satu sesi — ortu untuk anaknya, siswa untuk dirinya. */
  async submitSession(actor: AuthenticatedUser, dto: SubmitSessionFeedbackDto) {
    const { authorRole, parentId, students } = await this.ownedStudents(actor);
    const owned = students.find((s) => s.id === dto.studentId);
    if (!owned) {
      throw new ForbiddenException(
        authorRole === 'ORANG_TUA'
          ? 'Siswa ini bukan anak Anda.'
          : 'Anda hanya bisa mengisi feedback untuk diri sendiri.',
      );
    }

    const session = await this.prisma.session.findUnique({
      where: { id: dto.sessionId },
      select: { id: true, groupId: true, startsAt: true, status: true },
    });
    if (!session) throw new NotFoundException('Sesi tidak ditemukan.');
    if (session.status === 'CANCELLED') {
      throw new BadRequestException('Sesi ini dibatalkan — tidak bisa diisi feedback.');
    }
    if (session.startsAt.getTime() > Date.now()) {
      throw new BadRequestException('Sesi ini belum berlangsung.');
    }
    if (!owned.groupIds.includes(session.groupId)) {
      throw new BadRequestException('Siswa bukan anggota kelompok sesi ini.');
    }

    return this.prisma.sessionFeedback.upsert({
      where: {
        sessionId_studentId: {
          sessionId: dto.sessionId,
          studentId: dto.studentId,
        },
      },
      create: {
        sessionId: dto.sessionId,
        studentId: dto.studentId,
        content: dto.content.trim(),
        authorUserId: actor.id,
        authorRole,
        parentId,
      },
      update: {
        content: dto.content.trim(),
        authorUserId: actor.id,
        authorRole,
        parentId,
      },
      select: {
        id: true,
        sessionId: true,
        studentId: true,
        content: true,
        authorRole: true,
        updatedAt: true,
      },
    });
  }

  // ===== Penjelajahan (tutor & admin) =====

  /**
   * Browse feedback sesi. Admin/staff (tanpa scope tutor) melihat semuanya;
   * tutor dibatasi pada sesi yang dia ajar (session.tutorId = dia, atau sesi
   * tanpa tutor eksplisit di kelompok dalam scope-nya).
   */
  async browse(actor: AuthenticatedUser, q: BrowseSessionFeedbackQueryDto) {
    if (!actor.permissions.includes(PERMISSION_CODES.GROUP_VIEW)) {
      throw new ForbiddenException('Anda tidak memiliki akses melihat feedback.');
    }
    const { start, end, mode } = this.periodRange(q);

    const where: Record<string, unknown> = {
      startsAt: { gte: start, lt: end },
    };
    if (q.sessionId) where.id = q.sessionId;
    if (q.groupId) where.groupId = q.groupId;
    if (q.tutorId) where.tutorId = q.tutorId;
    if (q.levelId) where.group = { levelId: q.levelId };
    const andClauses: unknown[] = [];
    if (q.subjectId) {
      andClauses.push({
        OR: [
          { subjectId: q.subjectId },
          { subjectId: null, schedule: { subjectId: q.subjectId } },
        ],
      });
    }

    // Scope tutor — staff (scope null) bebas.
    const scope = await this.tutorScope.for(actor);
    if (scope) {
      andClauses.push({
        OR: [
          { tutorId: scope.tutorId },
          { tutorId: null, groupId: { in: scope.groupIds } },
        ],
      });
    }
    if (andClauses.length) where.AND = andClauses;

    // Filter siswa: hanya sesi yang punya entri siswa itu.
    const entryWhere: Record<string, unknown> = {};
    if (q.studentId) entryWhere.studentId = q.studentId;

    const sessions = await this.prisma.session.findMany({
      where: {
        ...where,
        feedbackEntries: { some: entryWhere },
      },
      orderBy: { startsAt: 'desc' },
      take: 100,
      select: {
        ...this.sessionSelect,
        feedbackEntries: {
          where: entryWhere,
          orderBy: { updatedAt: 'desc' },
          select: {
            id: true,
            content: true,
            authorRole: true,
            updatedAt: true,
            student: { select: { id: true, user: { select: { name: true } } } },
            author: { select: { name: true } },
          },
        },
      },
    });

    return {
      period: { mode, start, end },
      count: sessions.length,
      sessions: sessions.map((s) => ({
        id: s.id,
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        status: s.status,
        group: {
          id: s.group.id,
          name: s.group.name,
          code: s.group.code,
        },
        level: s.group.level
          ? { id: s.group.level.id, name: s.group.level.name }
          : null,
        subject: this.effectiveSubject(s),
        tutor: s.tutor
          ? { id: s.tutor.id, name: s.tutor.user.name }
          : null,
        entries: s.feedbackEntries.map((e) => ({
          id: e.id,
          studentId: e.student.id,
          studentName: e.student.user.name,
          content: e.content,
          authorRole: e.authorRole,
          authorName: e.author.name,
          updatedAt: e.updatedAt,
        })),
      })),
    };
  }

  /** Export browse ke .xlsx — baris per entri feedback, periode di judul. */
  async exportXlsx(actor: AuthenticatedUser, q: BrowseSessionFeedbackQueryDto) {
    const data = await this.browse(actor, q);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Feedback Sesi');
    const start = new Date(data.period.start);
    ws.getCell('A1').value = 'Feedback per Sesi';
    ws.getCell('A2').value =
      data.period.mode === 'month'
        ? `Bulan: ${MONTH_NAMES[start.getUTCMonth()]} ${start.getUTCFullYear()}`
        : `Minggu: ${fmtDateTime(start)} – ${fmtDateTime(new Date(new Date(data.period.end).getTime() - DAY_MS))}`;
    ws.getRow(4).values = [
      'Tanggal & Jam',
      'Kelompok',
      'Jenjang',
      'Mapel',
      'Tutor',
      'Siswa',
      'Pengisi',
      'Peran',
      'Feedback',
    ];
    ws.getRow(4).font = { bold: true };
    let r = 5;
    for (const s of data.sessions) {
      for (const e of s.entries) {
        ws.getRow(r++).values = [
          fmtDateTime(new Date(s.startsAt)),
          s.group.name,
          s.level?.name ?? '',
          s.subject?.name ?? '',
          s.tutor?.name ?? '',
          e.studentName,
          e.authorName,
          e.authorRole === 'ORANG_TUA' ? 'Orang Tua' : 'Siswa',
          e.content,
        ];
      }
    }
    [22, 22, 18, 16, 20, 20, 20, 12, 60].forEach((w, i) => {
      ws.getColumn(i + 1).width = w;
    });
    ws.eachRow((row, n) => {
      if (n >= 5) row.getCell(9).alignment = { wrapText: true, vertical: 'top' };
    });
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const stamp = start.toISOString().slice(0, 10);
    const filename = `feedback-sesi-${data.period.mode}-${stamp}.xlsx`;
    return { buffer, filename, count: data.count };
  }
}
