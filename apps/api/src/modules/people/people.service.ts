import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ROLE_NAMES } from '../rbac/permissions.constants';
import { UsersService } from '../users/users.service';
import { CreateStudentDto } from './dto/create-student.dto';
import { UpdateStudentDto } from './dto/update-student.dto';
import {
  studentInclude,
} from './people.includes';

/**
 * Fase 1a — People (Student/Parent/Tutor + relasi parent_students).
 * Pembuatan profil memakai UsersService.createUserForPersonInTx() (Fase 0b)
 * supaya tidak ada duplikasi logic User+Role; pembuatan User dan profil
 * selalu dalam 1 transaksi (tidak ada profil yatim tanpa akun login).
 */
@Injectable()
export class PeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
  ) {}

  // ---------------------------------------------------------------- students
  async listStudents(query: {
    search?: string;
    isActive?: string;
    levelId?: string;
    groupId?: string;
    packageId?: string;
  }) {
    const where: Record<string, unknown> = {
      // Akun yang dihapus (dianonimkan) tidak tampil di daftar.
      NOT: { user: { email: { endsWith: '@deleted.local' } } },
    };
    if (query.isActive === 'true') where.isActive = true;
    if (query.isActive === 'false') where.isActive = false;
    if (query.search) {
      where.user = {
        OR: [
          { name: { contains: query.search, mode: 'insensitive' } },
          { email: { contains: query.search, mode: 'insensitive' } },
          { phone: { contains: query.search, mode: 'insensitive' } },
        ],
      };
    }
    // Filter per jenjang — jenjang siswa diambil dari pendaftaran (enrollment)
    // atau kelompok yang dia ikuti. 'none' = siswa tanpa jenjang sama sekali.
    if (query.levelId === 'none') {
      where.enrollments = { none: {} };
      where.groupMembers = { none: { group: { levelId: { not: null } } } };
    } else if (query.levelId) {
      where.OR = [
        { enrollments: { some: { levelId: query.levelId } } },
        { groupMembers: { some: { group: { levelId: query.levelId } } } },
      ];
    }
    // Filter per kelompok — siswa yang jadi anggota kelompok itu.
    if (query.groupId) {
      where.groupMembers = { some: { groupId: query.groupId } };
    }
    // Filter per paket — dari pendaftaran ber-paket itu atau kelompok
    // yang tertaut paket itu.
    if (query.packageId) {
      where.AND = [
        ...((where.AND as unknown[]) ?? []),
        {
          OR: [
            {
              enrollments: {
                some: { invoices: { some: { packageId: query.packageId } } },
              },
            },
            { groupMembers: { some: { group: { packageId: query.packageId } } } },
          ],
        },
      ];
    }
    return this.prisma.student.findMany({
      where,
      include: {
        ...studentInclude,
        // Ringkas — untuk label jenjang & kelompok di pemilih siswa.
        groupMembers: {
          select: {
            group: {
              select: {
                id: true,
                name: true,
                level: { select: { id: true, name: true } },
              },
            },
          },
        },
        enrollments: {
          select: {
            level: { select: { id: true, name: true } },
            invoices: {
              where: { packageId: { not: null } },
              select: { package: { select: { id: true, name: true } } },
              take: 1,
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 1000,
    });
  }

  async getStudent(id: string) {
    const student = await this.prisma.student.findUnique({
      where: { id },
      include: {
        ...studentInclude,
        groupMembers: {
          orderBy: { joinedAt: 'asc' as const },
          include: {
            group: {
              select: {
                id: true,
                name: true,
                code: true,
                isActive: true,
                program: { select: { id: true, name: true, code: true, subject: { select: { code: true, name: true } } } },
                level: { select: { id: true, name: true } },
                _count: { select: { members: true, tutors: true } },
              },
            },
          },
        },
      },
    });
    if (!student) throw new NotFoundException('Data siswa tidak ditemukan.');
    return student;
  }

  /** Email placeholder dari nomor HP — kolom users.email wajib unik,
   * jadi akun tanpa email mendapat alamat sintetis dari nomor HP-nya. */
  private async synthEmail(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    phone?: string,
  ) {
    const digits = (phone ?? '').replace(/\D/g, '') || 'x';
    for (let i = 0; i < 20; i += 1) {
      const candidate = `wa.${digits}${i ? `.${i}` : ''}@hp.bimbel.local`;
      const clash = await tx.user.findUnique({ where: { email: candidate } });
      if (!clash) return candidate;
    }
    return `wa.${digits}.${Date.now()}@hp.bimbel.local`;
  }

  async createStudent(dto: CreateStudentDto) {
    if (dto.parentIds?.length) {
      const parents = await this.prisma.parent.findMany({
        where: { id: { in: dto.parentIds } },
      });
      if (parents.length !== dto.parentIds.length) {
        throw new BadRequestException('Salah satu data orang tua tidak ada.');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const createdUser = await this.users.createUserForPersonInTx(tx, {
        email: dto.email?.trim() || (await this.synthEmail(tx, dto.phone)),
        name: dto.name,
        phone: dto.phone,
        roleName: ROLE_NAMES.SISWA,
        tempPassword: dto.password,
      });
      const student = await tx.student.create({
        data: {
          userId: createdUser.userId,
          dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : undefined,
          address: dto.address,
          schoolOrigin: dto.schoolOrigin,
          schoolGrade: dto.schoolGrade,
          schoolLevel: dto.schoolLevel,
          nis: dto.nis,
          majorChoice1: dto.majorChoice1,
          majorChoice2: dto.majorChoice2,
          gender: dto.gender,
        },
      });
      if (dto.parentIds?.length) {
        await tx.parentStudent.createMany({
          data: dto.parentIds.map((parentId) => ({
            parentId,
            studentId: student.id,
          })),
          skipDuplicates: true,
        });
      }
      const full = await tx.student.findUniqueOrThrow({
        where: { id: student.id },
        include: studentInclude,
      });
      return { ...full, tempPassword: createdUser.tempPassword };
    });
  }

  async updateStudent(id: string, dto: UpdateStudentDto) {
    const student = await this.prisma.student.findUnique({
      where: { id },
      include: { user: true },
    });
    if (!student) throw new NotFoundException('Data siswa tidak ditemukan.');
    if (dto.email && dto.email !== student.user.email) {
      const clash = await this.prisma.user.findUnique({
        where: { email: dto.email },
      });
      if (clash) throw new ConflictException('Email sudah dipakai akun lain.');
    }
    return this.prisma.$transaction(async (tx) => {
      if (
        dto.name !== undefined ||
        dto.email !== undefined ||
        dto.phone !== undefined
      ) {
        // Email dikosongkan → placeholder dari no HP agar kolom unik
        // users.email tidak menyimpan string kosong (bukan identitas login).
        const resolvedEmail =
          dto.email === undefined
            ? undefined
            : dto.email.trim() ||
              (await this.synthEmail(
                tx,
                dto.phone ?? student.user.phone ?? undefined,
              ));
        await tx.user.update({
          where: { id: student.userId },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(resolvedEmail !== undefined ? { email: resolvedEmail } : {}),
            ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
          },
        });
      }
      return tx.student.update({
        where: { id },
        data: {
          ...(dto.dateOfBirth !== undefined
            ? { dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null }
            : {}),
          ...(dto.address !== undefined ? { address: dto.address } : {}),
          ...(dto.schoolOrigin !== undefined ? { schoolOrigin: dto.schoolOrigin } : {}),
          ...(dto.schoolGrade !== undefined ? { schoolGrade: dto.schoolGrade } : {}),
          ...(dto.schoolLevel !== undefined ? { schoolLevel: dto.schoolLevel } : {}),
          ...(dto.nis !== undefined ? { nis: dto.nis } : {}),
          ...(dto.majorChoice1 !== undefined ? { majorChoice1: dto.majorChoice1 } : {}),
          ...(dto.majorChoice2 !== undefined ? { majorChoice2: dto.majorChoice2 } : {}),
          ...(dto.gender !== undefined ? { gender: dto.gender } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          ...(dto.isExternal !== undefined
            ? { isExternal: dto.isExternal }
            : {}),
        },
        include: studentInclude,
      });
    });
  }

  /** Jumlah jejak akademik/finance sebuah profil siswa. */
  private async studentTraceCount(studentId: string) {
    const [attendances, invoices, enrollments, examAttempts, latsolAttempts] =
      await Promise.all([
        this.prisma.attendance.count({ where: { studentId } }),
        this.prisma.invoice.count({ where: { studentId } }),
        this.prisma.enrollment.count({ where: { studentId } }),
        this.prisma.examAttempt.count({ where: { studentId } }),
        this.prisma.latsolAttempt.count({ where: { studentId } }),
      ]);
    return attendances + invoices + enrollments + examAttempts + latsolAttempts;
  }

  /**
   * Kandidat akun siswa untuk "Hubungkan Akun" — cari by nama/email/HP.
   * `student.id` ikut dikirim supaya UI bisa menandai akun yang sudah
   * punya profil siswa (profil kosong boleh ditukar, yang berjejak ditolak).
   */
  async findStudentAccountCandidates(search: string) {
    const term = search.trim();
    if (term.length < 2) return [];
    return this.prisma.user.findMany({
      where: {
        isActive: true,
        userRoles: { some: { role: { name: ROLE_NAMES.SISWA } } },
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { email: { contains: term, mode: 'insensitive' } },
          { phone: { contains: term } },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        student: { select: { id: true } },
      },
      orderBy: { name: 'asc' },
      take: 15,
    });
  }

  /**
   * Hubungkan ulang akun login ke data siswa ini — untuk kasus siswa yang
   * mendaftar sendiri (akun baru + profil eksternal kosong) padahal data
   * akademiknya ada di baris siswa yang dibuat admin/ortu.
   * Syarat: akun target berrole SISWA, dan profil siswa yang saat ini
   * dimiliki akun itu (bila ada) tidak punya jejak akademik — profil kosong
   * itu dihapus dalam transaksi yang sama supaya histori tidak tertukar.
   * Akun lama siswa ini tetap ada; bila dipakai login, profil eksternal
   * baru dibuat otomatis oleh ensureStudentProfile.
   */
  async linkAccount(id: string, userId: string) {
    const student = await this.prisma.student.findUnique({
      where: { id },
      include: { user: { select: { id: true, name: true } } },
    });
    if (!student) throw new NotFoundException('Data siswa tidak ditemukan.');
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { userRoles: { select: { role: { select: { name: true } } } } },
    });
    if (!user) throw new NotFoundException('Akun tidak ditemukan.');
    if (!user.userRoles.some((ur) => ur.role.name === ROLE_NAMES.SISWA)) {
      throw new BadRequestException('Akun tersebut bukan akun siswa.');
    }
    if (student.userId === userId) {
      throw new BadRequestException('Akun itu sudah terhubung ke siswa ini.');
    }
    const existing = await this.prisma.student.findUnique({
      where: { userId },
    });
    if (existing) {
      const traces = await this.studentTraceCount(existing.id);
      if (traces > 0) {
        throw new ConflictException(
          'Akun ini sudah memakai profil siswa lain yang punya jejak data (absensi/invoice/ujian). Tidak bisa ditukar otomatis.',
        );
      }
    }
    return this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.groupMember.deleteMany({ where: { studentId: existing.id } });
        await tx.sessionStudentOverride.deleteMany({
          where: { studentId: existing.id },
        });
        await tx.parentStudent.deleteMany({ where: { studentId: existing.id } });
        await tx.feedbackEntry.deleteMany({ where: { studentId: existing.id } });
        await tx.pointTransaction.deleteMany({
          where: { studentId: existing.id },
        });
        await tx.student.delete({ where: { id: existing.id } });
      }
      return tx.student.update({
        where: { id },
        data: { userId },
        include: studentInclude,
      });
    });
  }

  /**
   * Hapus siswa — hanya bila belum ada jejak akademik/finance
   * (absensi, invoice, pendaftaran, ujian, latsol). Kalau ada,
   * admin diarahkan menonaktifkan supaya histori tetap utuh.
   */
  async deleteStudent(id: string) {
    const student = await this.prisma.student.findUnique({ where: { id } });
    if (!student) throw new NotFoundException('Data siswa tidak ditemukan.');
    const total = await this.studentTraceCount(id);
    if (total > 0) {
      throw new BadRequestException(
        `Siswa masih punya ${total} jejak data (absensi/invoice/pendaftaran/ujian). Nonaktifkan saja agar histori tidak hilang.`,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.groupMember.deleteMany({ where: { studentId: id } });
      await tx.sessionStudentOverride.deleteMany({ where: { studentId: id } });
      await tx.parentStudent.deleteMany({ where: { studentId: id } });
      await tx.feedbackEntry.deleteMany({ where: { studentId: id } });
      await tx.pointTransaction.deleteMany({ where: { studentId: id } });
      await tx.student.delete({ where: { id } });
      await tx.user.delete({ where: { id: student.userId } });
    });
    return { deleted: true };
  }

  /**
   * Log aktivitas siswa untuk halaman detail admin — gabungan absensi,
   * attempt ujian, dan attempt latsol diurut terbaru.
   */
  async studentActivity(id: string) {
    const student = await this.prisma.student.findUnique({ where: { id } });
    if (!student) throw new NotFoundException('Data siswa tidak ditemukan.');
    const [attendances, exams, latsols] = await Promise.all([
      this.prisma.attendance.findMany({
        where: { studentId: id },
        select: {
          id: true,
          status: true,
          note: true,
          markedAt: true,
          markedBy: true,
          session: {
            select: {
              startsAt: true,
              group: { select: { name: true } },
              tutor: { select: { user: { select: { name: true } } } },
            },
          },
        },
        orderBy: { markedAt: 'desc' },
        take: 30,
      }),
      this.prisma.examAttempt.findMany({
        where: { studentId: id },
        select: {
          id: true,
          status: true,
          score: true,
          maxScore: true,
          startedAt: true,
          submittedAt: true,
          exam: { select: { title: true } },
        },
        orderBy: { startedAt: 'desc' },
        take: 30,
      }),
      this.prisma.latsolAttempt.findMany({
        where: { studentId: id },
        select: {
          id: true,
          status: true,
          score: true,
          maxScore: true,
          startedAt: true,
          submittedAt: true,
          package: { select: { title: true } },
        },
        orderBy: { startedAt: 'desc' },
        take: 30,
      }),
    ]);
    const items = [
      ...attendances.map((a) => ({
        kind: 'ABSENSI' as const,
        at: a.session.startsAt,
        title: `Absensi ${a.session.group.name}`,
        detail: a.session.tutor?.user.name
          ? `Diabsen oleh ${a.session.tutor.user.name}${a.note ? ` — ${a.note}` : ''}`
          : a.note,
        status: a.status,
        score: null as number | null,
        maxScore: null as number | null,
      })),
      ...exams.map((e) => ({
        kind: 'UJIAN' as const,
        at: e.submittedAt ?? e.startedAt,
        title: `Ujian — ${e.exam.title}`,
        detail: null as string | null,
        status: e.status,
        score: e.score,
        maxScore: e.maxScore,
      })),
      ...latsols.map((l) => ({
        kind: 'LATSOL' as const,
        at: l.submittedAt ?? l.startedAt,
        title: `Latihan Soal — ${l.package.title}`,
        detail: null as string | null,
        status: l.status,
        score: l.score,
        maxScore: l.maxScore,
      })),
    ];
    items.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    return items.slice(0, 40);
  }
}
