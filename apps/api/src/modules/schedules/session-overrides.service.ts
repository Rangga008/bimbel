// Override jadwal per-siswa + query jadwal milik sendiri per role.
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ensureStudentProfile } from '../../common/utils/student-profile';
import { NotificationEventsService } from '../notifications/notification-events.service';
import { ConflictService } from './conflict.service';
import { sessionListInclude } from './schedules.includes';
import {
  SessionsQueryDto,
  UpsertSessionOverrideDto,
} from './dto/schedule-session.dto';

@Injectable()
export class SessionOverridesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conflicts: ConflictService,
    private readonly events: NotificationEventsService,
  ) {}

  async upsertOverride(sessionId: string, dto: UpsertSessionOverrideDto) {
    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
    });
    if (!session) throw new BadRequestException('Sesi tidak ditemukan.');
    const member = await this.prisma.groupMember.findUnique({
      where: {
        groupId_studentId: {
          groupId: session.groupId,
          studentId: dto.studentId,
        },
      },
    });
    if (!member)
      throw new BadRequestException(
        'Siswa tersebut bukan anggota kelompok sesi ini.',
      );
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : session.startsAt;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : session.endsAt;
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      throw new BadRequestException('Format waktu tidak valid.');
    }
    if (startsAt >= endsAt)
      throw new BadRequestException('Waktu selesai harus setelah waktu mulai.');
    if (dto.roomId) {
      const room = await this.prisma.room.findUnique({
        where: { id: dto.roomId },
      });
      if (!room) throw new BadRequestException('Ruangan tidak ditemukan.');
    }
    await this.conflicts.assertNoOverrideConflict({
      excludeSessionId: sessionId,
      studentId: dto.studentId,
      roomId: dto.roomId ?? null,
      startsAt,
      endsAt,
    });
    const override = await this.prisma.sessionStudentOverride.upsert({
      where: { sessionId_studentId: { sessionId, studentId: dto.studentId } },
      create: {
        sessionId,
        studentId: dto.studentId,
        startsAt: dto.startsAt ? startsAt : null,
        endsAt: dto.endsAt ? endsAt : null,
        roomId: dto.roomId ?? null,
        note: dto.note ?? null,
      },
      update: {
        ...(dto.startsAt !== undefined
          ? { startsAt: dto.startsAt ? startsAt : null }
          : {}),
        ...(dto.endsAt !== undefined
          ? { endsAt: dto.endsAt ? endsAt : null }
          : {}),
        ...(dto.roomId !== undefined ? { roomId: dto.roomId } : {}),
        ...(dto.note !== undefined ? { note: dto.note } : {}),
      },
      include: {
        student: { select: { id: true, user: { select: { name: true } } } },
      },
    });
    // Fase 5b: override jadwal per-siswa -> notif siswa tsb + ortunya.
    await this.events.sessionOverrideChanged(sessionId, dto.studentId);
    return override;
  }

  async deleteOverride(sessionId: string, studentId: string) {
    await this.prisma.sessionStudentOverride.deleteMany({
      where: { sessionId, studentId },
    });
    return { success: true };
  }

  async mineForStudent(userId: string, q: SessionsQueryDto) {
    const student = await ensureStudentProfile(this.prisma, userId);
    const memberships = await this.prisma.groupMember.findMany({
      where: { studentId: student.id },
      select: { groupId: true },
    });
    const groupIds = memberships.map((m) => m.groupId);
    const sessions = await this.prisma.session.findMany({
      where: {
        groupId: { in: groupIds.length ? groupIds : ['__none__'] },
        // Roster per-sesi — siswa hanya melihat sesi yang menjadwalkannya.
        students: { some: { studentId: student.id } },
        ...dateRange(q),
      },
      include: {
        ...sessionListInclude,
        overrides: { where: { studentId: student.id } },
        attendances: {
          where: { studentId: student.id },
          select: {
            status: true,
            student: { select: { user: { select: { name: true } } } },
          },
        },
      },
      orderBy: { startsAt: 'asc' },
      take: q.take ?? 200,
    });
    return sessions.map((s) => ({
      ...s,
      attendanceMarks: s.attendances.map((a) => ({
        name: a.student.user.name,
        status: a.status,
      })),
    }));
  }

  async mineForTutor(userId: string, q: SessionsQueryDto) {
    const tutor = await this.prisma.tutor.findUnique({ where: { userId } });
    if (!tutor)
      throw new ForbiddenException('Akun ini tidak terhubung ke data tutor.');
    return this.prisma.session.findMany({
      where: { tutorId: tutor.id, ...dateRange(q) },
      include: sessionListInclude,
      orderBy: { startsAt: 'asc' },
      take: q.take ?? 200,
    });
  }

  async mineForParent(userId: string, q: SessionsQueryDto) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId },
      include: { parentStudents: { select: { studentId: true } } },
    });
    if (!parent)
      throw new ForbiddenException(
        'Akun ini tidak terhubung ke data orang tua.',
      );
    const studentIds = parent.parentStudents.map((p) => p.studentId);
    const memberships = await this.prisma.groupMember.findMany({
      where: {
        studentId: { in: studentIds.length ? studentIds : ['__none__'] },
      },
      select: {
        groupId: true,
        student: { select: { id: true, user: { select: { name: true } } } },
      },
    });
    const groupIds = [...new Set(memberships.map((m) => m.groupId))];
    const sessions = await this.prisma.session.findMany({
      where: {
        groupId: { in: groupIds.length ? groupIds : ['__none__'] },
        // Roster per-sesi — ortu hanya melihat sesi yang menjadwalkan anaknya.
        students: { some: { studentId: { in: studentIds } } },
        ...dateRange(q),
      },
      include: {
        ...sessionListInclude,
        students: {
          where: { studentId: { in: studentIds } },
          select: {
            student: { select: { id: true, user: { select: { name: true } } } },
          },
        },
        attendances: {
          where: { studentId: { in: studentIds } },
          select: {
            status: true,
            student: { select: { user: { select: { name: true } } } },
          },
        },
      },
      orderBy: { startsAt: 'asc' },
      take: q.take ?? 200,
    });
    return sessions.map((s) => ({
      ...s,
      // Nama anak yang dijadwalkan di sesi ini (roster), bukan semua anak
      // di kelompok — supaya ortu multi-anak tahu sesi ini milik siapa.
      childNames: s.students.map((st) => st.student.user.name),
      // Absen anak per sesi — ortu memantau kehadiran langsung dari jadwal.
      attendanceMarks: s.attendances.map((a) => ({
        name: a.student.user.name,
        status: a.status,
      })),
    }));
  }
}

function dateRange(q: SessionsQueryDto) {
  if (!q.from && !q.to) return {};
  return {
    startsAt: {
      ...(q.from ? { gte: new Date(q.from) } : {}),
      ...(q.to ? { lte: new Date(q.to) } : {}),
    },
  };
}
