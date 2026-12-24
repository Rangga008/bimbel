import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../../common/prisma/prisma.service';
import { nextReceiptNumber } from '../../common/billing/receipt-number';
import { PhoneVerificationService } from '../../common/phone-verification/phone-verification.service';
import { UsersService } from '../users/users.service';
import { ROLE_NAMES } from '../rbac/permissions.constants';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import {
  CreateEnrollmentDto,
  PlaceEnrollmentDto,
  ReviewEnrollmentDto,
  SubmitStatementDto,
  UpdateChildDto,
  CreateStaffEnrollmentDto,
} from './dto/enrollment.dto';

const PASSWORD_SALT_ROUNDS = 12;

/** Email placeholder anak yang dibuat ortu tanpa mengisi email — dikenali dari
 *  suffix domain ini supaya UI bisa menandai "belum diatur". */
const CHILD_PLACEHOLDER_DOMAIN = '@pendaftaran.bimbel.local';

const enrollmentInclude = {
  student: {
    select: {
      id: true,
      isActive: true,
      user: { select: { id: true, name: true, email: true, isActive: true } },
    },
  },
  parent: {
    select: {
      id: true,
      user: { select: { id: true, name: true, email: true, phone: true } },
    },
  },
  program: {
    select: {
      id: true,
      name: true,
      code: true,
      category: true,
      registrationFee: true,
    },
  },
  level: {
    select: {
      id: true,
      name: true,
      price: true,
      priceUnit: true,
      fullPayPrice: true,
      installment2x: true,
      monthlyAmount: true,
      monthlyCount: true,
      promoPrice: true,
      sessionPrices: true,
      sessionDurationMin: true,
      registrationFee: true,
      gradeLevel: { select: { id: true, code: true, name: true } },
    },
  },
  group: {
    select: { id: true, name: true, code: true },
  },
  invoices: {
    select: {
      id: true,
      number: true,
      status: true,
      totalAmount: true,
      amountPaid: true,
      dueDate: true,
    },
    orderBy: { dueDate: 'asc' as const },
  },
  invoice: {
    select: {
      id: true,
      number: true,
      status: true,
      totalAmount: true,
      amountPaid: true,
      dueDate: true,
      items: {
        select: { description: true, quantity: true, unitPrice: true, amount: true },
      },
    },
  },
  reviewedBy: { select: { id: true, name: true } },
  /// Surat pernyataan ortu — hanya status terisi yang dibutuhkan daftar.
  statement: { select: { id: true, agreedAt: true } },
} as const;

/**
 * Alur pendaftaran siswa self-service:
 * PENDING_PAYMENT → PAID (invoice lunas) → ACCEPTED (verifikasi finance,
 * akun siswa diaktifkan) → PLACED (ditempatkan ke kelompok oleh academic).
 * REJECTED = ditolak finance.
 */
@Injectable()
export class EnrollmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly phoneVerification: PhoneVerificationService,
  ) {}

  private async myParentOrThrow(userId: string) {
    const parent = await this.prisma.parent.findUnique({
      where: { userId },
      select: { id: true, isActive: true, userId: true },
    });
    if (!parent || !parent.isActive) {
      throw new ForbiddenException('Fitur ini khusus akun orang tua.');
    }
    return parent;
  }

  /** User-id satu keluarga (ortu + semua anak tertaut) — anggota keluarga
   *  boleh berbagi nomor HP untuk akun anak (anak sering belum punya HP
   *  sendiri; login-by-HP tetap unik lewat kombinasi nomor + sandi). */
  private async familyUserIds(parentId: string, parentUserId: string) {
    const links = await this.prisma.parentStudent.findMany({
      where: { parentId },
      select: { student: { select: { userId: true } } },
    });
    return [parentUserId, ...links.map((l) => l.student.userId)];
  }

  private async generateInvoiceNumber(tx: Prisma.TransactionClient) {
    const now = new Date();
    const prefix = `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}-`;
    for (let i = 0; i < 20; i += 1) {
      const last = await tx.invoice.findFirst({
        where: { number: { startsWith: prefix } },
        orderBy: { number: 'desc' },
        select: { number: true },
      });
      const seq = last ? (Number(last.number.slice(prefix.length)) || 0) + 1 : 1;
      const candidate = `${prefix}${String(seq).padStart(4, '0')}`;
      const clash = await tx.invoice.findUnique({ where: { number: candidate } });
      if (!clash) return candidate;
    }
    return `${prefix}${String(Date.now()).slice(-4)}`;
  }

  /**
   * Ortu: daftarkan anak → akun siswa nonaktif + invoice pendaftaran.
   * Cara bayar sesuai brosur:
   * - Reguler: FULL (lunas di awal) / TWO_TIMES (2x) / MONTHLY (9-10x) —
   *   seluruh invoice cicilan langsung dibuat berjadwal.
   * - Extra: per bulan; harga promo bila anak sudah ikut kelas reguler.
   * - Privat: per pertemuan dibayar di awal, harga menurut jumlah siswa.
   */
  async create(actor: AuthenticatedUser, dto: CreateEnrollmentDto) {
    const parent = await this.myParentOrThrow(actor.id);
    // Mendaftarkan anak butuh nomor HP terverifikasi — akun daftar-mandiri
    // yang belum membuktikan nomornya tidak bisa membuat pendaftaran.
    await this.phoneVerification.assertVerified(actor.id);

    const [program, level] = await Promise.all([
      this.prisma.program.findUnique({ where: { id: dto.programId } }),
      this.prisma.level.findUnique({ where: { id: dto.levelId } }),
    ]);
    if (!program || !program.isActive) {
      throw new BadRequestException('Program tidak ditemukan atau nonaktif.');
    }
    if (!level || !level.isActive || level.programId !== program.id) {
      throw new BadRequestException('Jenjang tidak valid untuk program ini.');
    }

    const regFee = level.registrationFee
      ? Number(level.registrationFee)
      : program.registrationFee
        ? Number(program.registrationFee)
        : 0;
    const basePrice = level.price ? Number(level.price) : 0;
    if (regFee + basePrice <= 0) {
      throw new BadRequestException(
        'Harga pendaftaran untuk jenjang ini belum diatur — hubungi admin.',
      );
    }

    const childName = dto.childName.trim();
    const activeStatuses = ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'PLACED'] as const;

    // Anak yang sudah ada (untuk program kedua, mis. reguler + extra promo).
    let existingStudent: { id: string; name: string } | null = null;
    if (dto.existingStudentId) {
      const link = await this.prisma.parentStudent.findFirst({
        where: { parentId: parent.id, studentId: dto.existingStudentId },
        select: {
          student: { select: { id: true, user: { select: { name: true } } } },
        },
      });
      if (!link) {
        throw new BadRequestException('Anak tidak ditemukan pada akun Anda.');
      }
      existingStudent = { id: link.student.id, name: link.student.user.name };
    }

    // Cegah pendaftaran dobel pada program yang sama.
    const dup = await this.prisma.enrollment.findFirst({
      where: {
        parentId: parent.id,
        programId: program.id,
        status: { in: [...activeStatuses] },
        ...(existingStudent
          ? { studentId: existingStudent.id }
          : { childName: { equals: childName, mode: 'insensitive' as const } }),
      },
    });
    if (dup) {
      throw new ConflictException(
        `Anak "${existingStudent?.name ?? childName}" sudah terdaftar di ${program.name} — cek status pendaftaran sebelumnya.`,
      );
    }

    // Susun jadwal tagihan sesuai cara bayar.
    const plans = this.buildInvoiceSchedule(program, level, dto, regFee, basePrice);
    if (program.category === 'EXTRA' && level.promoPrice && Number(level.promoPrice) < basePrice) {
      // Promo extra: anak sudah/akan ikut kelas reguler.
      const hasReguler = await this.prisma.enrollment.count({
        where: {
          parentId: parent.id,
          status: { in: ['PAID', 'ACCEPTED', 'PLACED'] },
          program: { category: 'REGULER' },
          ...(existingStudent
            ? { studentId: existingStudent.id }
            : { childName: { equals: childName, mode: 'insensitive' as const } }),
        },
      });
      if (hasReguler > 0) {
        const promo = Number(level.promoPrice);
        for (const inv of plans) {
          for (const item of inv.items) {
            if (item.description.startsWith('Biaya Les')) {
              item.unitPrice = promo;
              item.amount = promo * item.quantity;
              item.description += ' (promo ikut kelas reguler)';
            }
          }
        }
      }
    }

    // Info login anak dikembalikan SEKALI ke ortu — password hanya ada di
    // respons ini (yang tersimpan di DB hanya hash-nya).
    let studentLogin: {
      email: string;
      phone: string | null;
      password: string;
    } | null = null;

    const enrollment = await this.prisma.$transaction(async (tx) => {
      let studentId: string;
      if (existingStudent) {
        studentId = existingStudent.id;
      } else {
        // Akun siswa dibuat nonaktif — baru bisa login setelah finance
        // memverifikasi pendaftaran (ACCEPTED). Identitas login memakai
        // email/no HP yang diisi ortu; bila email kosong dipakai placeholder.
        const suffix = randomBytes(4).toString('hex');
        const childEmail =
          dto.childEmail?.trim() ||
          `siswa.${suffix}${CHILD_PLACEHOLDER_DOMAIN}`;
        const childPassword =
          dto.childPassword || randomBytes(9).toString('base64url');
        const created = await this.users.createUserForPersonInTx(tx, {
          email: childEmail,
          name: childName,
          phone: dto.childPhone?.trim() || undefined,
          roleName: ROLE_NAMES.SISWA,
          tempPassword: childPassword,
          // Anak boleh memakai nomor HP ortu/kakak-adiknya — orang tua
          // sering mengisi nomor sendiri untuk anak yang belum punya HP.
          allowPhoneUserIds: dto.childPhone?.trim()
            ? await this.familyUserIds(parent.id, parent.userId)
            : undefined,
        });
        studentLogin = {
          email: childEmail,
          phone: dto.childPhone?.trim() || null,
          password: childPassword,
        };
        await tx.user.update({
          where: { id: created.userId },
          data: { isActive: false },
        });
        const student = await tx.student.create({
          data: {
            userId: created.userId,
            isActive: false,
            dateOfBirth: dto.dateOfBirth ? new Date(dto.dateOfBirth) : null,
            schoolOrigin: dto.schoolOrigin?.trim() || null,
            gender: dto.gender ?? null,
          },
        });
        await tx.parentStudent.create({
          data: { parentId: parent.id, studentId: student.id },
        });
        studentId = student.id;
      }

      const enrollment = await tx.enrollment.create({
        data: {
          parentId: parent.id,
          studentId,
          programId: program.id,
          levelId: level.id,
          childName: existingStudent?.name ?? childName,
          paymentPlan: program.category === 'REGULER' ? (dto.paymentPlan ?? 'MONTHLY') : null,
          studentCount: dto.studentCount ?? null,
          sessionCount: dto.sessionCount ?? null,
          // Sisa cicilan disimpan sebagai rencana — diterbitkan per bulan
          // oleh ensureDueInstallments(), bukan sekaligus saat daftar.
          billingPlan: plans.length > 1 ? (plans as unknown as Prisma.InputJsonValue) : undefined,
        },
      });

      // Invoice pertama = biaya daftar + tagihan pertama. Cicilan
      // berikutnya (idx>0) diterbitkan otomatis per bulan.
      const first = plans[0];
      const total = first.items.reduce((s, i) => s + i.amount, 0);
      const inv = await tx.invoice.create({
        data: {
          number: await this.generateInvoiceNumber(tx),
          studentId,
          enrollmentId: enrollment.id,
          status: 'ISSUED',
          totalAmount: new Prisma.Decimal(total),
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          issuedAt: new Date(),
          notes: `Pendaftaran ${enrollment.childName} — ${program.name} / ${level.name} (${first.label})`,
          items: { create: first.items },
        },
      });

      return tx.enrollment.update({
        where: { id: enrollment.id },
        data: { invoiceId: inv.id },
        include: enrollmentInclude,
      });
    });
    return { ...enrollment, studentLogin };
  }

  /**
   * Admin/staff menambahkan program ke siswa yang SUDAH ADA (backfill):
   * `paidInstallments` menandai N angsuran pertama sudah lunas; cicilan
   * berikutnya diterbitkan sebagai tagihan berjalan; sisanya tetap rencana
   * bulanan via billingPlan → ensureDueInstallments().
   */
  async createForStudent(dto: CreateStaffEnrollmentDto, actorId?: string) {
    const student = await this.prisma.student.findUnique({
      where: { id: dto.studentId },
      include: {
        user: { select: { name: true } },
        parentStudents: { select: { parentId: true }, take: 1 },
      },
    });
    if (!student) throw new BadRequestException('Siswa tidak ditemukan.');
    const [program, level] = await Promise.all([
      this.prisma.program.findUnique({ where: { id: dto.programId } }),
      this.prisma.level.findUnique({ where: { id: dto.levelId } }),
    ]);
    if (!program || !program.isActive) {
      throw new BadRequestException('Program tidak ditemukan atau nonaktif.');
    }
    if (!level || !level.isActive || level.programId !== program.id) {
      throw new BadRequestException('Jenjang tidak valid untuk program ini.');
    }
    const regFee = level.registrationFee
      ? Number(level.registrationFee)
      : program.registrationFee
        ? Number(program.registrationFee)
        : 0;
    const basePrice = level.price ? Number(level.price) : 0;
    // Paket terkonfigurasi (mis. "SNBT Intensif 24 sesi — Rp4.950.000"):
    // total tagihan = harga paket, dibagi sesuai cara bayar. Tarif jenjang
    // & biaya pendaftaran tidak ditambah — paket adalah harga deal.
    let pkg: {
      id: string;
      name: string;
      price: unknown;
      totalSessions: number;
    } | null = null;
    if (dto.packageId) {
      const found = await this.prisma.package.findUnique({
        where: { id: dto.packageId },
      });
      if (!found || !found.isActive || found.levelId !== level.id) {
        throw new BadRequestException('Paket tidak valid untuk jenjang ini.');
      }
      if (!(Number(found.price) > 0)) {
        throw new BadRequestException(
          `Harga paket "${found.name}" belum diatur — isi dulu di program/level.`,
        );
      }
      pkg = found;
    }
    if (!pkg && regFee + basePrice <= 0) {
      throw new BadRequestException(
        'Harga pendaftaran untuk jenjang ini belum diatur.',
      );
    }
    const dup = await this.prisma.enrollment.findFirst({
      where: {
        studentId: student.id,
        programId: program.id,
        status: { in: ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'PLACED'] },
      },
    });
    if (dup) {
      throw new ConflictException(
        `Siswa sudah terdaftar di ${program.name} — cek pendaftaran sebelumnya.`,
      );
    }
    // Harga akhir override (mode paket) — kesepakatan/promo manual yang
    // berbeda dari harga paket standar.
    let pkgEff = pkg;
    if (pkg && dto.priceOverride !== undefined && dto.priceOverride !== null) {
      const overridePrice = Number(dto.priceOverride);
      if (!Number.isFinite(overridePrice) || overridePrice < 0) {
        throw new BadRequestException('Harga akhir tidak valid.');
      }
      pkgEff = { ...pkg, price: overridePrice };
    }
    const plans = pkgEff
      ? this.buildPackageSchedule(
          program,
          level,
          pkgEff,
          dto as unknown as CreateEnrollmentDto,
        )
      : this.buildInvoiceSchedule(
          program,
          level,
          dto as unknown as CreateEnrollmentDto,
          regFee,
          basePrice,
        );
    const now = new Date();
    // Jangkar jatuh tempo cicilan: startDate (bulan siswa benar-benar mulai —
    // penting untuk migrasi: anak yang bayar sejak Juli diisi tanggal Juli
    // supaya cicilan ke-5 jatuh November, bukan 5 bulan setelah tanggal
    // input). Kosong → 7 jam setelah pendaftaran (perilaku lama).
    let anchorMs: number | null = null;
    if (dto.startDate) {
      const anchor = new Date(dto.startDate);
      if (Number.isNaN(anchor.getTime())) {
        throw new BadRequestException('Tanggal startDate tidak valid.');
      }
      anchorMs = anchor.getTime();
    }
    const baseMs = anchorMs ?? now.getTime() + 7 * 86400000;
    // dueStart ikut disimpan di tiap plan supaya cicilan terbit berikutnya
    // (ensureDueInstallments) memakai jangkar yang sama.
    for (const p of plans) {
      (p as { dueStart?: string }).dueStart = new Date(baseMs).toISOString();
    }
    // dueMonths: bulan penagihan eksplisit per angsuran (YYYY-MM) — meng
    // override offset berurutan. Offset dihitung selisih bulan terhadap
    // bulan startDate supaya ensureDueInstallments tetap konsisten.
    if (dto.dueMonths?.length) {
      if (dto.dueMonths.length > plans.length) {
        throw new BadRequestException(
          `dueMonths lebih panjang dari jumlah angsuran (${plans.length}).`,
        );
      }
      const base = new Date(baseMs);
      const baseMi = base.getFullYear() * 12 + base.getMonth();
      dto.dueMonths.forEach((ym, i) => {
        if (!ym) return; // kosong = pakai offset default berurutan
        const m = /^(\d{4})-(\d{2})/.exec(ym);
        if (!m) {
          throw new BadRequestException(
            `dueMonths[${i}] tidak valid — format YYYY-MM.`,
          );
        }
        const mi = Number(m[1]) * 12 + (Number(m[2]) - 1);
        (plans[i] as { dueOffsetMonths: number }).dueOffsetMonths = mi - baseMi;
      });
    }
    // Migrasi: tanggal uang benar-benar diterima untuk angsuran yang
    // ditandai lunas — paidAt & ledger pakai tanggal ini (default hari ini).
    const backfillPaidAt = dto.paidAt ? new Date(dto.paidAt) : now;
    if (Number.isNaN(backfillPaidAt.getTime())) {
      throw new BadRequestException('Tanggal paidAt tidak valid.');
    }
    // Tanggal daftar asli (migrasi) — null = createdAt. Dipakai untuk
    // melacak lama berjalan siswa di programnya.
    let registeredAt: Date | null = null;
    if (dto.registeredAt) {
      const rd = new Date(dto.registeredAt);
      if (Number.isNaN(rd.getTime())) {
        throw new BadRequestException('Tanggal registeredAt tidak valid.');
      }
      registeredAt = rd;
    }
    const discAmount = Math.max(0, Number(dto.discountAmount) || 0);
    const discMonths = dto.discountMonths ?? null;
    const discLabel = dto.discountReason?.trim() || 'Diskon';
    // Diskon per angsuran — replika aturan ensureDueInstallments: berlaku
    // sampai lunas (null) atau untuk N angsuran pertama.
    const itemsFor = (idx: number) => {
      const items = [...plans[idx].items];
      const within = discMonths === null || idx + 1 <= discMonths;
      if (discAmount > 0 && within) {
        items.push({
          description: `Diskon/Bantuan — ${discLabel}`,
          quantity: 1,
          unitPrice: -discAmount,
          amount: -discAmount,
        });
      }
      return items;
    };
    const totals = plans.map((_, idx) =>
      Math.max(
        0,
        itemsFor(idx).reduce((s, it) => s + it.amount, 0),
      ),
    );
    const grandTotal = totals.reduce((s, t) => s + t, 0);
    // Cakupan pembayaran per angsuran: paidSchedule (nominal per angsuran —
    // paling akurat untuk migrasi) → paidAmount (total, distribusi berurutan)
    // → paidInstallments (N angsuran pertama lunas — kompat lama).
    const covers: number[] = new Array(plans.length).fill(0);
    if (dto.paidSchedule?.length) {
      if (dto.paidSchedule.length > plans.length) {
        throw new BadRequestException(
          `paidSchedule lebih panjang dari jumlah angsuran (${plans.length}).`,
        );
      }
      dto.paidSchedule.forEach((amt, i) => {
        const n = Number(amt) || 0;
        if (n < 0) {
          throw new BadRequestException(
            `Nominal angsuran ke-${i + 1} tidak boleh negatif.`,
          );
        }
        if (n - totals[i] > 0.009) {
          throw new BadRequestException(
            `Nominal angsuran ke-${i + 1} melebihi tagihannya (${totals[i].toLocaleString('id-ID')}).`,
          );
        }
        covers[i] = n;
      });
    } else if (dto.paidAmount !== undefined && dto.paidAmount !== null) {
      const paidAmt = Number(dto.paidAmount);
      if (!Number.isFinite(paidAmt) || paidAmt < 0) {
        throw new BadRequestException('paidAmount tidak valid.');
      }
      if (paidAmt > grandTotal + 0.009) {
        throw new BadRequestException(
          `Total uang yang sudah dibayar melebihi total tagihan (${grandTotal.toLocaleString('id-ID')}).`,
        );
      }
      let rest = paidAmt;
      for (let i = 0; i < plans.length && rest > 0.009; i += 1) {
        covers[i] = Math.min(rest, totals[i]);
        rest -= covers[i];
      }
    } else {
      const paid = Math.min(
        Math.max(0, dto.paidInstallments ?? 0),
        plans.length,
      );
      for (let i = 0; i < paid; i += 1) covers[i] = totals[i];
    }
    const anyPaid = covers.some((c) => c > 0.009);
    const allPaid = covers.every((c, i) => c >= totals[i] - 0.009);
    return this.prisma.$transaction(async (tx) => {
      const enrollment = await tx.enrollment.create({
        data: {
          // Siswa tanpa akun ortu → parentId null (kolom sudah nullable).
          parentId: student.parentStudents[0]?.parentId ?? null,
          studentId: student.id,
          programId: program.id,
          levelId: level.id,
          childName: student.user.name,
          paymentPlan:
            program.category === 'REGULER'
              ? (dto.paymentPlan ?? 'MONTHLY')
              : null,
          studentCount: dto.studentCount ?? null,
          sessionCount:
            dto.sessionCount ??
            (pkg && level.priceUnit === 'SESSION' ? pkg.totalSessions : null),
          billingPlan:
            plans.length > 1
              ? (plans as unknown as Prisma.InputJsonValue)
              : undefined,
          discountAmount:
            discAmount > 0 ? new Prisma.Decimal(discAmount) : null,
          discountMonths: discAmount > 0 ? discMonths : null,
          discountReason: discAmount > 0 ? discLabel : null,
          status: allPaid ? 'PAID' : 'PENDING_PAYMENT',
          registeredAt: registeredAt ?? undefined,
          notes: 'Ditambahkan oleh admin/staff.',
        },
      });
      // Backfill: uang yang ditandai "sudah diterima" dicatat sebagai
      // pembayaran CASH VERIFIED + alokasi + kwitansi + ledger — replika
      // PaymentsService.allocateAndReceipt supaya uangnya benar-benar
      // tercatat masuk kas (Transaksi Harian), bukan cuma amountPaid di-set.
      const kas = anyPaid
        ? await tx.financialAccount.findFirst({
            where: { code: 'KAS', isActive: true },
          })
        : null;
      const pay = async (
        inv: { id: string; number: string; totalAmount: Prisma.Decimal },
        amount: number,
        paidAt: Date,
      ) => {
        const payment = await tx.payment.create({
          data: {
            invoiceId: inv.id,
            studentId: student.id,
            accountId: kas?.id ?? null,
            amount,
            method: 'CASH',
            channel: 'CASH',
            status: 'VERIFIED',
            verifiedBy: actorId ?? null,
            verifiedAt: now,
            paidAt,
            createdBy: actorId ?? null,
            proofNote:
              'Pembayaran dicatat saat program ditambahkan (backfill).',
          },
        });
        await tx.paymentAllocation.create({
          data: {
            paymentId: payment.id,
            invoiceId: inv.id,
            amount,
          },
        });
        await tx.invoice.update({
          where: { id: inv.id },
          data: { amountPaid: new Prisma.Decimal(amount) },
        });
        await tx.receipt.create({
          data: {
            number: await nextReceiptNumber(tx),
            paymentId: payment.id,
            invoiceId: inv.id,
            studentId: student.id,
            amount,
            method: 'CASH',
            status: 'VERIFIED',
            verifierId: actorId ?? null,
          },
        });
        if (kas) {
          await tx.ledgerEntry.create({
            data: {
              accountId: kas.id,
              direction: 'IN',
              amount,
              sourceType: 'PAYMENT',
              sourceId: payment.id,
              paymentId: payment.id,
              description: `Pembayaran CASH invoice ${inv.number}`,
              occurredAt: paidAt,
            },
          });
        }
      };
      const issue = async (idx: number) => {
        const plan = plans[idx];
        const items = itemsFor(idx);
        const total = totals[idx];
        const cover = covers[idx];
        // Jatuh tempo dijangkar ke startDate (bulan mulai sebenarnya) bila
        // diisi — bukan tanggal input migrasi — supaya urutan bulan benar.
        const due = new Date(baseMs);
        due.setMonth(due.getMonth() + plan.dueOffsetMonths);
        const inv = await tx.invoice.create({
          data: {
            number: await this.generateInvoiceNumber(tx),
            studentId: student.id,
            enrollmentId: enrollment.id,
            status: 'ISSUED',
            totalAmount: new Prisma.Decimal(total),
            amountPaid: new Prisma.Decimal(0),
            packageId:
              (plan as { packageId?: string }).packageId ?? null,
            dueDate: due,
            issuedAt: now,
            notes: `${idx === 0 ? 'Pendaftaran ' : ''}${enrollment.childName} — ${program.name} / ${level.name} (${plan.label})`,
            items: { create: items },
          },
        });
        if (cover > 0.009) {
          // Tanggal uang diterima per angsuran: paidAt eksplisit (legacy)
          // menang; defaultnya bulan jatuh tempo angsuran itu sendiri supaya
          // kas masuk tercatat di bulan siswa benar-benar membayar — kasus
          // migrasi "bayar sejak Juli" tercatat di Juli–November, bukan
          // semuanya di tanggal input.
          const pAt = dto.paidAt
            ? backfillPaidAt
            : due.getTime() < now.getTime()
              ? due
              : now;
          await pay(inv, cover, pAt);
        }
        return inv;
      };
      const first = await issue(0);
      await tx.enrollment.update({
        where: { id: enrollment.id },
        data: { invoiceId: first.id },
      });
      // Terbitkan angsuran yang masih tercakup pembayaran + satu angsuran
      // berjalan pertama yang belum terbayar apa pun (hanya bila ada uang
      // masuk — tanpa backfill cukup invoice pertama saja yang terbit).
      let idx = 1;
      while (idx < plans.length && covers[idx] > 0.009) {
        await issue(idx);
        idx += 1;
      }
      if (anyPaid && idx < plans.length) await issue(idx);
      const paymentSummary =
        covers
          .map((c, i) => ({ c, i }))
          .filter((x) => x.c > 0.009)
          .map((x) =>
            x.c >= totals[x.i] - 0.009
              ? `angsuran ${x.i + 1} lunas`
              : `angsuran ${x.i + 1} terbayar ${x.c.toLocaleString('id-ID')}`,
          )
          .join(', ') || '';
      return { ...enrollment, paymentSummary };
    });
  }

  /**
   * Terbitkan invoice cicilan yang sudah jatuh tempo untuk pendaftaran yang
   * menyimpan `billingPlan` (cicilan bulanan/2x). Dipanggil lazy saat daftar
   * invoice dibaca — tidak perlu cron. Diskon per-siswa ikut diterapkan ke
   * invoice baru sesuai discountMonths.
   */
  async ensureDueInstallments() {
    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        billingPlan: { not: Prisma.DbNull },
        status: { in: ['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'PLACED'] },
      },
      select: {
        id: true,
        studentId: true,
        childName: true,
        createdAt: true,
        billingPlan: true,
        discountAmount: true,
        discountMonths: true,
        discountReason: true,
        program: { select: { name: true } },
        level: { select: { name: true } },
        // Hitung SEMUA invoice (termasuk void) supaya ordinal cicilan stabil.
        invoices: { select: { id: true } },
      },
      take: 500,
    });
    type Plan = {
      label: string;
      dueOffsetMonths: number;
      items: { description: string; quantity: number; unitPrice: number; amount: number }[];
    };
    for (const e of enrollments) {
      const plans = (e.billingPlan as Plan[] | null) ?? [];
      let issued = e.invoices.length;
      await this.prisma.$transaction(async (tx) => {
        for (let i = issued; i < plans.length; i += 1) {
          const plan = plans[i];
          // Replika rumus dueDate saat pendaftaran: jangkar dueStart (bulan
          // mulai sebenarnya — migrasi) atau createdAt+7h untuk data lama,
          // ditambah offset bulan cicilan.
          const dueStartMs = (plan as { dueStart?: string }).dueStart
            ? Date.parse((plan as { dueStart?: string }).dueStart!)
            : e.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000;
          const due = new Date(dueStartMs);
          due.setMonth(due.getMonth() + plan.dueOffsetMonths);
          if (due.getTime() > Date.now()) break; // belum bulannya
          const items = [...plan.items];
          // Diskon per siswa: berlaku sampai lunas (null) atau N angsuran
          // pertama (ordinal invoice i+1 <= discountMonths).
          const disc = e.discountAmount ? Number(e.discountAmount) : 0;
          const withinLimit =
            e.discountMonths === null || i + 1 <= e.discountMonths;
          if (disc > 0 && withinLimit) {
            items.push({
              description: `Diskon/Bantuan — ${e.discountReason?.trim() || 'Diskon'}`,
              quantity: 1,
              unitPrice: -disc,
              amount: -disc,
            });
          }
          const total = items.reduce((s, it) => s + it.amount, 0);
          await tx.invoice.create({
            data: {
              number: await this.generateInvoiceNumber(tx),
              studentId: e.studentId,
              enrollmentId: e.id,
              status: 'ISSUED',
              totalAmount: new Prisma.Decimal(Math.max(0, total)),
              packageId: (plan as { packageId?: string }).packageId ?? null,
              dueDate: due,
              issuedAt: new Date(),
              notes: `Angsuran ${e.childName} — ${e.program.name} / ${e.level.name} (${plan.label})`,
              items: { create: items },
            },
          });
          issued += 1;
        }
      });
    }
  }

  /**
   * Susun jadwal invoice dari cara bayar — mengembalikan array item invoice
   * beserta offset bulan jatuh tempo untuk cicilan.
   */
  private buildInvoiceSchedule(
    program: { name: string; category: string },
    level: {
      name: string;
      priceUnit: string | null;
      fullPayPrice: unknown;
      installment2x: unknown;
      monthlyAmount: unknown;
      monthlyCount: number | null;
      sessionPrices: unknown;
      price: unknown;
    },
    dto: CreateEnrollmentDto,
    regFee: number,
    basePrice: number,
  ) {
    const num = (v: unknown) => (v !== null && v !== undefined ? Number(v) : 0);
    const regItem =
      regFee > 0
        ? [
            {
              description: `Biaya Pendaftaran — ${program.name}`,
              quantity: 1,
              unitPrice: regFee,
              amount: regFee,
            },
          ]
        : [];
    type Item = { description: string; quantity: number; unitPrice: number; amount: number };
    type Plan = { label: string; dueOffsetMonths: number; items: Item[] };

    if (program.category === 'REGULER' || level.priceUnit === 'YEAR') {
      const plan = dto.paymentPlan ?? 'MONTHLY';
      if (plan === 'FULL') {
        const price = num(level.fullPayPrice) || basePrice;
        return [
          {
            label: 'lunas di awal',
            dueOffsetMonths: 0,
            items: [
              ...regItem,
              {
                description: `Biaya Les 1 Tahun Ajaran (lunas di awal) — ${level.name} (${program.name})`,
                quantity: 1,
                unitPrice: price,
                amount: price,
              },
            ],
          },
        ] as Plan[];
      }
      if (plan === 'TWO_TIMES') {
        const each = num(level.installment2x) || Math.round(basePrice / 2);
        return [0, 1].map((i) => ({
          label: `angsuran ${i + 1} dari 2`,
          dueOffsetMonths: i,
          items: [
            ...(i === 0 ? regItem : []),
            {
              description: `Angsuran ${i + 1}/2 — ${level.name} (${program.name})`,
              quantity: 1,
              unitPrice: each,
              amount: each,
            },
          ],
        })) as Plan[];
      }
      const count = level.monthlyCount && level.monthlyCount > 0 ? level.monthlyCount : 10;
      const each = num(level.monthlyAmount) || Math.round(basePrice / count);
      return Array.from({ length: count }, (_, i) => ({
        label: `angsuran bulan ${i + 1} dari ${count}`,
        dueOffsetMonths: i,
        items: [
          ...(i === 0 ? regItem : []),
          {
            description: `Angsuran bulan ${i + 1}/${count} — ${level.name} (${program.name})`,
            quantity: 1,
            unitPrice: each,
            amount: each,
          },
        ],
      })) as Plan[];
    }

    if (level.priceUnit === 'SESSION') {
      // Privat: bayar di awal; harga menurut jumlah siswa dalam kelas privat.
      const studentCount = Math.min(Math.max(dto.studentCount ?? 1, 1), 5);
      const sessionCount = Math.min(Math.max(dto.sessionCount ?? 8, 1), 48);
      const tiers = (level.sessionPrices ?? {}) as Record<string, number>;
      const perSession =
        studentCount > 1 && tiers[String(studentCount)]
          ? Number(tiers[String(studentCount)])
          : basePrice;
      return [
        {
          label: `${sessionCount} pertemuan privat (${studentCount} siswa)`,
          dueOffsetMonths: 0,
          items: [
            ...regItem,
            {
              description: `Biaya Les Privat ${sessionCount} pertemuan (${studentCount} siswa) — ${level.name} (${program.name})`,
              quantity: sessionCount,
              unitPrice: perSession,
              amount: perSession * sessionCount,
            },
          ],
        },
      ] as Plan[];
    }

    // Extra (per bulan) & paket lama: invoice pertama saja.
    const unitLabel =
      level.priceUnit === 'PACKAGE' ? 'paket pertama' : 'bulan pertama';
    return [
      {
        label: unitLabel,
        dueOffsetMonths: 0,
        items: [
          ...regItem,
          {
            description: `Biaya Les ${unitLabel} — ${level.name} (${program.name})`,
            quantity: 1,
            unitPrice: basePrice,
            amount: basePrice,
          },
        ],
      },
    ] as Plan[];
  }

  /**
   * Jadwal invoice dari Paket terkonfigurasi: harga paket = total deal,
   * dibagi sesuai cara bayar (REGULER/YEAR mengikuti paymentPlan; selain
   * itu satu invoice paket). packageId ikut disimpan di tiap plan supaya
   * invoice cicilan berikutnya (ensureDueInstallments) tetap tertaut.
   */
  private buildPackageSchedule(
    program: { name: string; category: string },
    level: {
      name: string;
      priceUnit: string | null;
      monthlyCount: number | null;
    },
    pkg: { id: string; name: string; price: unknown; totalSessions: number },
    dto: CreateEnrollmentDto & { installmentCount?: number },
  ) {
    type Item = { description: string; quantity: number; unitPrice: number; amount: number };
    type Plan = { label: string; dueOffsetMonths: number; packageId: string; items: Item[] };
    const price = Math.round(Number(pkg.price) * 100) / 100;
    const item = (amount: number, quantity = 1): Item => ({
      description: `Paket ${pkg.name} — ${level.name} (${program.name})`,
      quantity,
      unitPrice: Math.round(amount / quantity),
      amount: Math.round(amount),
    });
    // Bagi rata harga paket ke N angsuran — rupiah bulat (tidak ada sen),
    // sisa pembulatan di angsuran akhir.
    const split = (n: number) => {
      const each = Math.floor(price / n);
      return Array.from({ length: n }, (_, i) =>
        i === n - 1 ? price - each * (n - 1) : each,
      );
    };
    if (program.category === 'REGULER' || level.priceUnit === 'YEAR') {
      const plan = dto.paymentPlan ?? 'MONTHLY';
      if (plan === 'FULL') {
        return [
          {
            label: 'paket lunas di awal',
            dueOffsetMonths: 0,
            packageId: pkg.id,
            items: [item(price)],
          },
        ] as Plan[];
      }
      const count =
        plan === 'TWO_TIMES'
          ? 2
          : dto.installmentCount && dto.installmentCount > 0
            ? Math.min(36, dto.installmentCount)
            : level.monthlyCount && level.monthlyCount > 0
              ? level.monthlyCount
              : 10;
      // Nominal kustom per angsuran (misal bulan 1 = 450rb, bulan 2 = 500rb)
      // menggantikan pembagian rata — totalnya wajib sama dengan harga paket.
      const custom = (dto as { installmentAmounts?: number[] }).installmentAmounts;
      let amounts: number[];
      if (custom && custom.length > 0) {
        if (custom.length !== count) {
          throw new BadRequestException(
            `Jumlah nominal angsuran (${custom.length}) tidak cocok dengan jumlah angsuran (${count}).`,
          );
        }
        const total = custom.reduce((acc, v) => acc + (Number(v) || 0), 0);
        if (custom.some((v) => !Number.isFinite(Number(v)) || Number(v) < 0)) {
          throw new BadRequestException('Nominal angsuran tidak valid.');
        }
        if (Math.round(total) !== Math.round(price)) {
          throw new BadRequestException(
            `Total nominal angsuran (Rp ${Math.round(total).toLocaleString('id-ID')}) harus sama dengan harga akhir paket (Rp ${Math.round(price).toLocaleString('id-ID')}).`,
          );
        }
        amounts = custom.map((v) => Math.round(Number(v)));
      } else {
        amounts = split(count);
      }
      return amounts.map((a, i) => ({
        label: `angsuran ${i + 1} dari ${count}`,
        dueOffsetMonths: i,
        packageId: pkg.id,
        items: [item(a)],
      })) as Plan[];
    }
    // Privat (per-sesi) / extra (per-bulan): paket = total tetap 1 invoice;
    // untuk sesi, jumlah pertemuan ikut paket bila tidak diisi manual.
    const qty =
      level.priceUnit === 'SESSION'
        ? (dto.sessionCount ?? pkg.totalSessions ?? 1)
        : 1;
    return [
      {
        label: `paket ${pkg.name}`,
        dueOffsetMonths: 0,
        packageId: pkg.id,
        items: [item(price, qty)],
      },
    ] as Plan[];
  }

  /** Ortu: daftar pendaftaran miliknya. */
  async mine(actor: AuthenticatedUser) {
    const parent = await this.myParentOrThrow(actor.id);
    return this.prisma.enrollment.findMany({
      where: { parentId: parent.id },
      include: enrollmentInclude,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Include lengkap yang dibutuhkan alur surat pernyataan ortu. */
  private statementEnrollmentInclude() {
    return {
      parent: { select: { id: true, user: { select: { name: true, phone: true } } } },
      student: { select: { id: true, schoolOrigin: true, user: { select: { name: true } } } },
      program: { select: { name: true, category: true } },
      level: {
        select: {
          name: true,
          price: true,
          priceUnit: true,
          fullPayPrice: true,
          installment2x: true,
          monthlyAmount: true,
          monthlyCount: true,
          sessionPrices: true,
        },
      },
      invoices: {
        select: { id: true, dueDate: true, totalAmount: true },
        orderBy: { dueDate: 'asc' as const },
      },
      statement: true,
    } as const;
  }

  /**
   * Snapshot rincian pembayaran untuk surat pernyataan — disusun ulang dari
   * billingPlan/level di server (klien tidak boleh mengirim angka sendiri):
   * label sistem bayar, daftar angsuran 1..N, nominal per angsuran, dan total.
   */
  private statementSnapshot(e: {
    paymentPlan: string | null;
    sessionCount: number | null;
    studentCount: number | null;
    billingPlan: Prisma.JsonValue | null;
    level: {
      priceUnit: string | null;
      price: unknown;
      installment2x: unknown;
      monthlyAmount: unknown;
      monthlyCount: number | null;
      sessionPrices: unknown;
    };
    invoices: { totalAmount: unknown }[];
  }) {
    const num = (v: unknown) => (v !== null && v !== undefined ? Number(v) : 0);
    type Plan = { label: string; items: { amount: number }[] };
    const plans = (e.billingPlan as Plan[] | null) ?? [];
    const installments = plans.map((p) => ({
      label: p.label,
      amount: p.items.reduce((s, it) => s + Number(it.amount), 0),
    }));
    // billingPlan kosong → hanya tagihan pertama (extra per bulan / paket / privat).
    if (installments.length === 0) {
      installments.push({
        label: 'Tagihan pertama',
        amount: num(e.invoices[0]?.totalAmount),
      });
    }
    const totalAmount = installments.reduce((s, p) => s + p.amount, 0);

    let paymentLabel: string;
    let installmentAmount: number | null = null;
    let installmentCount: number | null = null;
    if (e.paymentPlan === 'FULL') {
      paymentLabel = 'Tunai (lunas di awal)';
    } else if (e.paymentPlan === 'TWO_TIMES') {
      paymentLabel = 'Angsuran 2x';
      installmentAmount = num(e.level.installment2x);
      installmentCount = 2;
    } else if (e.paymentPlan === 'MONTHLY') {
      const count = e.level.monthlyCount ?? installments.length;
      paymentLabel = `Angsuran ${count}x bulanan`;
      installmentAmount = num(e.level.monthlyAmount);
      installmentCount = count;
    } else if (e.level.priceUnit === 'SESSION') {
      paymentLabel = `Paket privat ${e.sessionCount ?? 0} pertemuan${
        e.studentCount && e.studentCount > 1 ? ` (${e.studentCount} siswa)` : ''
      }`;
      installmentCount = e.sessionCount;
      const tiers = (e.level.sessionPrices ?? {}) as Record<string, number>;
      installmentAmount =
        e.studentCount && e.studentCount > 1 && tiers[String(e.studentCount)]
          ? Number(tiers[String(e.studentCount)])
          : num(e.level.price);
    } else {
      paymentLabel = e.level.priceUnit === 'MONTH' ? 'Per bulan' : 'Paket';
      installmentAmount = num(e.level.price) || installments[0].amount;
    }
    return { paymentLabel, installments, installmentAmount, installmentCount, totalAmount };
  }

  /**
   * Ortu: data surat pernyataan untuk satu pendaftaran — surat yang sudah
   * tersimpan (bila ada) beserta prefill dari profil ortu + data pendaftaran.
   */
  async statementForm(actor: AuthenticatedUser, enrollmentId: string) {
    const parent = await this.myParentOrThrow(actor.id);
    const e = await this.prisma.enrollment.findFirst({
      where: { id: enrollmentId, parentId: parent.id },
      include: this.statementEnrollmentInclude(),
    });
    if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
    const snap = this.statementSnapshot(e);
    return {
      statement: e.statement,
      status: e.status,
      form: {
        parentName: e.parent?.user.name ?? '',
        phone: e.parent?.user.phone ?? '',
        studentName: e.student?.user.name ?? e.childName,
        levelName: e.level.name,
        schoolOrigin: e.student?.schoolOrigin ?? '',
        programName: e.program.name,
        dueDay: e.invoices[0]?.dueDate ? new Date(e.invoices[0].dueDate).getDate() : null,
        ...snap,
      },
    };
  }

  /**
   * Ortu: tandatangani surat pernyataan — menyimpan snapshot data ortu,
   * anak, program, dan rincian pembayaran saat persetujuan diberikan.
   * Boleh diperbarui (typo) — agreedAt ikut diperbarui.
   */
  async submitStatement(
    actor: AuthenticatedUser,
    enrollmentId: string,
    dto: SubmitStatementDto,
  ) {
    const parent = await this.myParentOrThrow(actor.id);
    const e = await this.prisma.enrollment.findFirst({
      where: { id: enrollmentId, parentId: parent.id },
      include: this.statementEnrollmentInclude(),
    });
    if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
    if (e.status === 'REJECTED') {
      throw new BadRequestException(
        'Pendaftaran ini sudah ditolak — surat pernyataan tidak berlaku.',
      );
    }
    const snap = this.statementSnapshot(e);
    // Hanya terima data URL PNG/JPG dari signature pad — blokir konten lain.
    const signatureData =
      dto.signatureData && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(dto.signatureData)
        ? dto.signatureData
        : null;
    const data = {
      parentName: dto.parentName.trim(),
      address: dto.address?.trim() || null,
      phone: dto.phone?.trim() || e.parent?.user.phone || null,
      studentName: e.student?.user.name ?? e.childName,
      levelName: e.level.name,
      schoolOrigin: dto.schoolOrigin?.trim() || e.student?.schoolOrigin || null,
      programName: e.program.name,
      dueDay: dto.dueDay ?? (e.invoices[0]?.dueDate ? new Date(e.invoices[0].dueDate).getDate() : null),
      ...snap,
      installments: snap.installments as unknown as Prisma.InputJsonValue,
      signatureData,
      agreedAt: new Date(),
    };
    return this.prisma.parentStatement.upsert({
      where: { enrollmentId: e.id },
      create: {
        enrollmentId: e.id,
        parentId: parent.id,
        studentId: e.studentId,
        ...data,
      },
      update: data,
    });
  }

  /**
   * Admin: baca surat pernyataan satu pendaftaran (untuk cetak arsip).
   * Bentuk respons sama dengan statementForm ortu.
   */
  async adminStatement(enrollmentId: string) {
    const e = await this.prisma.enrollment.findUnique({
      where: { id: enrollmentId },
      include: this.statementEnrollmentInclude(),
    });
    if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
    const snap = this.statementSnapshot(e);
    return {
      statement: e.statement,
      status: e.status,
      form: {
        parentName: e.parent?.user.name ?? '',
        phone: e.parent?.user.phone ?? '',
        studentName: e.student?.user.name ?? e.childName,
        levelName: e.level.name,
        schoolOrigin: e.student?.schoolOrigin ?? '',
        programName: e.program.name,
        dueDay: e.invoices[0]?.dueDate ? new Date(e.invoices[0].dueDate).getDate() : null,
        ...snap,
      },
    };
  }

  /** Ortu: daftar anak yang tertaut ke akunnya — termasuk identitas login
   *  anak supaya ortu tahu akun mana yang dipakai anak untuk masuk. */
  async myChildren(actor: AuthenticatedUser) {
    const parent = await this.myParentOrThrow(actor.id);
    const links = await this.prisma.parentStudent.findMany({
      where: { parentId: parent.id },
      select: {
        student: {
          select: {
            id: true,
            isActive: true,
            dateOfBirth: true,
            schoolOrigin: true,
            gender: true,
            user: { select: { name: true, email: true, phone: true } },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return links.map((l) => ({
      id: l.student.id,
      name: l.student.user.name,
      isActive: l.student.isActive,
      dateOfBirth: l.student.dateOfBirth,
      schoolOrigin: l.student.schoolOrigin,
      gender: l.student.gender,
      email: l.student.user.email,
      phone: l.student.user.phone,
      /** false = email masih placeholder & no HP kosong → anak belum bisa login. */
      hasUsableLogin:
        Boolean(l.student.user.phone) ||
        !l.student.user.email.endsWith(CHILD_PLACEHOLDER_DOMAIN),
    }));
  }

  /**
   * Ortu mengubah data anak sendiri — termasuk identitas login (no HP/email)
   * dan kata sandi, supaya akun anak yang awalnya placeholder bisa dipakai.
   */
  async updateChild(
    actor: AuthenticatedUser,
    studentId: string,
    dto: UpdateChildDto,
  ) {
    const parent = await this.myParentOrThrow(actor.id);
    const link = await this.prisma.parentStudent.findUnique({
      where: {
        parentId_studentId: { parentId: parent.id, studentId },
      },
      select: {
        student: {
          select: {
            id: true,
            userId: true,
            user: { select: { email: true } },
          },
        },
      },
    });
    if (!link) {
      throw new NotFoundException('Anak tidak ditemukan di akun Anda.');
    }
    const userId = link.student.userId;

    // No HP baru: boleh berbagi dengan akun keluarga (ortu + anak lain
    // milik ortu ini), tapi tidak boleh menabrak nomor orang lain.
    const newPhone = dto.phone?.trim();
    if (newPhone) {
      const allowed = new Set(
        await this.familyUserIds(parent.id, parent.userId),
      );
      allowed.add(userId);
      const phoneTaken = await this.prisma.user.findFirst({
        where: {
          phone: { in: UsersService.phoneVariants(newPhone) },
          isActive: true,
          id: { notIn: [...allowed] },
        },
        select: { id: true },
      });
      if (phoneTaken) {
        throw new ConflictException(
          'Nomor HP sudah dipakai akun aktif lain di luar keluarga Anda.',
        );
      }
    }

    const email = dto.email?.trim();
    if (email) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        throw new BadRequestException('Email anak tidak valid.');
      }
      const clash = await this.prisma.user.findUnique({
        where: { email },
      });
      if (clash && clash.id !== userId) {
        throw new ConflictException('Email sudah dipakai akun lain.');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.student.update({
        where: { id: studentId },
        data: {
          dateOfBirth: dto.dateOfBirth
            ? new Date(dto.dateOfBirth)
            : undefined,
          schoolOrigin:
            dto.schoolOrigin !== undefined
              ? dto.schoolOrigin.trim() || null
              : undefined,
          gender: dto.gender !== undefined ? dto.gender : undefined,
        },
      });
      await tx.user.update({
        where: { id: userId },
        data: {
          name: dto.name?.trim() || undefined,
          phone:
            dto.phone !== undefined ? dto.phone.trim() || null : undefined,
          email:
            dto.email !== undefined
              ? email ||
                // Email dikosongkan → kembali ke placeholder unik.
                `siswa.${randomBytes(4).toString('hex')}${CHILD_PLACEHOLDER_DOMAIN}`
              : undefined,
        },
      });
      if (dto.password) {
        const passwordHash = await bcrypt.hash(
          dto.password,
          PASSWORD_SALT_ROUNDS,
        );
        await tx.user.update({ where: { id: userId }, data: { passwordHash } });
        // Revoke sesi lama — password baru langsung berlaku.
        await tx.refreshToken.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      // Nama pada enrollment historis ikut selaras bila nama anak diubah.
      if (dto.name?.trim()) {
        await tx.enrollment.updateMany({
          where: { studentId },
          data: { childName: dto.name.trim() },
        });
      }
    });
    return { updated: true };
  }

  /**
   * Ortu menghapus data anak sendiri — hanya bila anak belum punya jejak
   * bisnis: semua pendaftaran masih PENDING_PAYMENT/REJECTED, belum ada
   * tagihan yang dibayar, belum masuk kelompok, dan belum ada absensi.
   * Bila sudah ada jejak → 400, diarahkan hubungi admin (data keuangan &
   * akademik tidak boleh dihapus mandiri).
   */
  async removeChild(actor: AuthenticatedUser, studentId: string) {
    const parent = await this.myParentOrThrow(actor.id);
    const link = await this.prisma.parentStudent.findUnique({
      where: { parentId_studentId: { parentId: parent.id, studentId } },
      select: { student: { select: { id: true, userId: true, user: { select: { name: true } } } } },
    });
    if (!link) {
      throw new NotFoundException('Anak tidak ditemukan di akun Anda.');
    }
    const enrollments = await this.prisma.enrollment.findMany({
      where: { studentId },
      include: {
        invoice: { select: { id: true, amountPaid: true } },
        invoices: { select: { id: true, amountPaid: true } },
      },
    });
    if (
      enrollments.some((e) =>
        ['PAID', 'ACCEPTED', 'PLACED'].includes(e.status),
      )
    ) {
      throw new BadRequestException(
        'Pendaftaran anak sudah diproses — hubungi admin untuk pembatalan.',
      );
    }
    const invoiceIds = [
      ...new Set(
        enrollments.flatMap((e) =>
          [e.invoice, ...(e.invoices ?? [])]
            .filter((i) => i !== null && i !== undefined)
            .map((i) => i.id),
        ),
      ),
    ];
    if (invoiceIds.length) {
      const paid = await this.prisma.invoice.count({
        where: { id: { in: invoiceIds }, amountPaid: { gt: 0 } },
      });
      if (paid > 0) {
        throw new BadRequestException(
          'Ada tagihan yang sudah dibayar — hubungi admin untuk pembatalan/refund.',
        );
      }
    }
    const inGroup = await this.prisma.groupMember.count({ where: { studentId } });
    if (inGroup > 0) {
      throw new BadRequestException(
        'Anak sudah masuk kelompok — hubungi admin.',
      );
    }
    const hasAttendance = await this.prisma.attendance.count({
      where: { studentId },
    });
    if (hasAttendance > 0) {
      throw new BadRequestException(
        'Anak memiliki riwayat absensi — tidak bisa dihapus.',
      );
    }

    await this.prisma.$transaction(async (tx) => {
      if (invoiceIds.length) {
        await tx.paymentAllocation.deleteMany({
          where: { invoiceId: { in: invoiceIds } },
        });
        await tx.invoiceItem.deleteMany({
          where: { invoiceId: { in: invoiceIds } },
        });
        // enrollment.invoiceId SetNull otomatis saat invoice dihapus.
        await tx.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
      }
      await tx.enrollment.deleteMany({ where: { studentId } });
      await tx.parentStudent.deleteMany({ where: { studentId } });
      await tx.userRole.deleteMany({ where: { userId: link.student.userId } });
      // Student cascade dari User.
      await tx.user.delete({ where: { id: link.student.userId } });
    });
    return { deleted: true, name: link.student.user.name };
  }

  /**
   * Staff menghapus SATU pendaftaran paket dari siswa — hanya bila belum ada
   * jejak bisnis: status belum PAID/ACCEPTED/PLACED dan invoice terkait
   * belum dibayar sama sekali. Invoice-nya ikut terhapus (belum ada uang
   * masuk, jadi tidak ada jejak keuangan yang hilang).
   */
  async removeEnrollment(id: string) {
    const e = await this.prisma.enrollment.findUnique({
      where: { id },
      include: {
        invoice: { select: { id: true, amountPaid: true } },
        invoices: { select: { id: true, amountPaid: true } },
      },
    });
    if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
    // Status ACCEPTED/PLACED hanya menghalangi bila penempatannya NYATA —
    // pendaftaran yang statusnya terlanjur PLACED padahal tidak punya
    // kelompok (misal anggota sudah dikeluarkan / data migrasi) tetap bisa
    // dihapus setelah tagihannya di-refund penuh.
    if (['ACCEPTED', 'PLACED'].includes(e.status)) {
      const membership = await this.prisma.groupMember.findFirst({
        where: { studentId: e.studentId, groupId: e.groupId ?? '__none__' },
        select: { id: true },
      });
      if (e.groupId && membership) {
        throw new BadRequestException(
          'Pendaftaran sudah ditempatkan ke kelompok — keluarkan siswa dari kelompok dulu, baru hapus program.',
        );
      }
    }
    const invoiceIds = [
      ...new Set(
        [e.invoice, ...(e.invoices ?? [])]
          .filter((i): i is NonNullable<typeof i> => i != null)
          .map((i) => i.id),
      ),
    ];
    if (invoiceIds.length) {
      const paid = await this.prisma.invoice.count({
        where: { id: { in: invoiceIds }, amountPaid: { gt: 0 } },
      });
      if (paid > 0) {
        throw new BadRequestException(
          'Ada tagihan yang sudah dibayar — refund dulu lewat tombol refund di halaman Invoice, baru program bisa dihapus.',
        );
      }
    }
    await this.prisma.$transaction(async (tx) => {
      if (invoiceIds.length) {
        // Invoice yang pernah di-refund dipertahankan sebagai jejak
        // keuangan (FK Refund = Restrict) — cukup dilepas dari pendaftaran
        // ini, bukan dihapus.
        const refunded = await tx.refund.findMany({
          where: { invoiceId: { in: invoiceIds } },
          select: { invoiceId: true },
        });
        const refundedIds = new Set(refunded.map((r) => r.invoiceId));
        const keepIds = invoiceIds.filter((id) => refundedIds.has(id));
        const delIds = invoiceIds.filter((id) => !refundedIds.has(id));
        if (keepIds.length) {
          await tx.invoice.updateMany({
            where: { id: { in: keepIds } },
            data: { enrollmentId: null },
          });
        }
        if (delIds.length) {
          await tx.paymentAllocation.deleteMany({
            where: { invoiceId: { in: delIds } },
          });
          await tx.payment.deleteMany({
            where: {
              invoiceId: { in: delIds },
              status: { not: 'VERIFIED' },
              allocations: { none: {} },
              receipts: { none: {} },
              ledgerEntries: { none: {} },
            },
          });
          await tx.payment.updateMany({
            where: { invoiceId: { in: delIds } },
            data: { invoiceId: null },
          });
          await tx.invoiceItem.deleteMany({
            where: { invoiceId: { in: delIds } },
          });
          await tx.invoice.deleteMany({ where: { id: { in: delIds } } });
        }
      }
      await tx.enrollment.delete({ where: { id } });
    });
    return { deleted: true };
  }

  /** Staff (finance/academic/owner): daftar pendaftaran, filter status/siswa opsional. */
  list(query: { status?: string; studentId?: string }) {
    const where: Record<string, unknown> = {};
    if (query.studentId) where.studentId = query.studentId;
    if (query.status) {
      const s = query.status.toUpperCase();
      if (
        !['PENDING_PAYMENT', 'PAID', 'ACCEPTED', 'PLACED', 'REJECTED'].includes(s)
      ) {
        throw new BadRequestException('Status pendaftaran tidak valid.');
      }
      where.status = s;
    }
    return this.prisma.enrollment.findMany({
      where,
      include: enrollmentInclude,
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  private async getOrThrow(id: string) {
    const e = await this.prisma.enrollment.findUnique({
      where: { id },
      include: enrollmentInclude,
    });
    if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
    return e;
  }

  /** Finance: terima pendaftaran → akun siswa diaktifkan. */
  async accept(actor: AuthenticatedUser, id: string, dto: ReviewEnrollmentDto) {
    const e = await this.getOrThrow(id);
    if (e.status !== 'PAID') {
      throw new BadRequestException(
        e.status === 'PENDING_PAYMENT'
          ? 'Invoice pendaftaran belum lunas — pendaftaran belum bisa diverifikasi.'
          : `Pendaftaran berstatus ${e.status} tidak bisa diverifikasi.`,
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.student.update({
        where: { id: e.studentId },
        data: { isActive: true, user: { update: { isActive: true } } },
      });
      return tx.enrollment.update({
        where: { id },
        data: {
          status: 'ACCEPTED',
          reviewedById: actor.id,
          reviewedAt: new Date(),
          notes: dto.notes ?? e.notes,
        },
        include: enrollmentInclude,
      });
    });
  }

  /** Finance: tolak pendaftaran — akun siswa tetap nonaktif. */
  async reject(actor: AuthenticatedUser, id: string, dto: ReviewEnrollmentDto) {
    const e = await this.getOrThrow(id);
    if (!['PENDING_PAYMENT', 'PAID'].includes(e.status)) {
      throw new BadRequestException(
        `Pendaftaran berstatus ${e.status} tidak bisa ditolak.`,
      );
    }
    return this.prisma.enrollment.update({
      where: { id },
      data: {
        status: 'REJECTED',
        reviewedById: actor.id,
        reviewedAt: new Date(),
        notes: dto.notes ?? e.notes,
      },
      include: enrollmentInclude,
    });
  }

  /**
   * Diskon/bantuan/promo per siswa — `amount` dipotong PER invoice angsuran
   * (bukan total dibagi). `months` null = semua angsuran sampai lunas;
   * N = hanya N angsuran pertama (ordinal invoice berdasar dueDate).
   * Kebijakan disimpan di enrollment sehingga invoice cicilan yang diterbitkan
   * kemudian (billingPlan) ikut terdiskon. Paket/jenjang tidak berubah.
   */
  async applyDiscount(
    enrollmentId: string,
    amount: number,
    reason: string,
    months: number | null = null,
  ) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Nominal diskon harus lebih dari 0.');
    }
    if (months !== null && (!Number.isFinite(months) || months < 1)) {
      throw new BadRequestException('Batas bulan diskon harus minimal 1.');
    }
    const label = reason?.trim() || 'Diskon';
    return this.prisma.$transaction(async (tx) => {
      const e = await tx.enrollment.findUnique({
        where: { id: enrollmentId },
        include: { student: { select: { user: { select: { name: true } } } } },
      });
      if (!e) throw new NotFoundException('Pendaftaran tidak ditemukan.');
      const invoices = await tx.invoice.findMany({
        where: { enrollmentId },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
      });
      // Target: seluruh invoice (sampai lunas) atau N angsuran pertama.
      const targets =
        months === null ? invoices : invoices.slice(0, Math.floor(months));
      let applied = 0;
      const touched: string[] = [];
      for (const inv of targets) {
        if (inv.status !== 'ISSUED') continue;
        const outstanding = Number(inv.totalAmount) - Number(inv.amountPaid);
        if (outstanding <= 0.009) continue;
        const cut = Math.min(amount, outstanding);
        await tx.invoiceItem.create({
          data: {
            invoiceId: inv.id,
            description: `Diskon/Bantuan — ${label}`,
            quantity: 1,
            unitPrice: new Prisma.Decimal(String(-cut)),
            amount: new Prisma.Decimal(String(-cut)),
          },
        });
        await tx.invoice.update({
          where: { id: inv.id },
          data: {
            totalAmount: new Prisma.Decimal(String(Number(inv.totalAmount) - cut)),
          },
        });
        applied += cut;
        touched.push(inv.number);
      }
      // Simpan kebijakan — invoice cicilan yang belum terbit ikut terdiskon.
      await tx.enrollment.update({
        where: { id: enrollmentId },
        data: {
          discountAmount: new Prisma.Decimal(String(amount)),
          discountMonths: months,
          discountReason: label,
        },
      });
      if (applied <= 0.009 && !(e.billingPlan as unknown[] | null)?.length) {
        throw new BadRequestException(
          'Tidak ada tagihan outstanding pada pendaftaran ini.',
        );
      }
      return {
        applied: Math.round(applied * 100) / 100,
        perInstallment: amount,
        months,
        invoices: touched,
      };
    });
  }

  /** Academic: tempatkan siswa ke kelompok (status ACCEPTED → PLACED). */
  async place(id: string, dto: PlaceEnrollmentDto) {
    const e = await this.getOrThrow(id);
    if (e.status !== 'ACCEPTED') {
      throw new BadRequestException(
        'Hanya pendaftaran yang sudah diverifikasi finance yang bisa ditempatkan.',
      );
    }
    const group = await this.prisma.learningGroup.findUnique({
      where: { id: dto.groupId },
      include: { _count: { select: { members: true } } },
    });
    if (!group || !group.isActive) {
      throw new BadRequestException('Kelompok tidak ditemukan atau nonaktif.');
    }
    if (group.programId !== e.programId) {
      throw new BadRequestException(
        `Kelompok "${group.name}" bukan bagian dari program ${e.program.name}.`,
      );
    }
    if (group.levelId && group.levelId !== e.levelId) {
      throw new BadRequestException(
        `Kelompok "${group.name}" untuk jenjang lain — pilih kelompok jenjang ${e.level.name}.`,
      );
    }
    if (group.capacity && group._count.members >= group.capacity) {
      throw new ConflictException(`Kelompok "${group.name}" sudah penuh.`);
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.groupMember.upsert({
        where: {
          groupId_studentId: { groupId: group.id, studentId: e.studentId },
        },
        create: { groupId: group.id, studentId: e.studentId },
        update: {},
      });
      // Placement resmi oleh staff → siswa daftar-mandiri menjadi siswa GFS.
      await tx.student.updateMany({
        where: { id: e.studentId, isExternal: true },
        data: { isExternal: false },
      });
      // Roster semua sesi SCHEDULED mendatang ikut diisi — siswa yang ditempatkan
      // setelah sesi digenerate tetap muncul di daftar absen tutor.
      const futureSessions = await tx.session.findMany({
        where: { groupId: group.id, status: 'SCHEDULED', startsAt: { gte: new Date() } },
        select: { id: true },
      });
      if (futureSessions.length) {
        await tx.sessionStudent.createMany({
          data: futureSessions.map((s) => ({ sessionId: s.id, studentId: e.studentId })),
          skipDuplicates: true,
        });
      }
      return tx.enrollment.update({
        where: { id },
        data: { status: 'PLACED', groupId: group.id },
        include: enrollmentInclude,
      });
    });
  }
}
