import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { nextReceiptNumber } from '../../common/billing/receipt-number';
import { PhoneVerificationService } from '../../common/phone-verification/phone-verification.service';
import { NotificationEventsService } from '../notifications/notification-events.service';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import {
  DummyGatewayProvider,
  PaymentGatewayProvider,
} from './gateway/payment-gateway.provider';
import { MidtransGatewayProvider } from './gateway/midtrans.provider';
import { SettingsService } from '../settings/settings.service';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { receiptDetailInclude } from './receipt.includes';
import {
  CreateCashPaymentDto,
  CreateManualProofDto,
  GatewayWebhookDto,
  InitiateGatewayDto,
  SimulateGatewayDto,
} from './dto/payment.dto';

export { receiptDetailInclude };

export const paymentDetailInclude = {
  account: {
    select: { id: true, name: true, code: true, type: true, accountNumber: true, holderName: true },
  },
  allocations: {
    include: {
      invoice: {
        select: {
          id: true,
          number: true,
          studentId: true,
          student: {
            select: {
              id: true,
              user: { select: { id: true, name: true, email: true } },
              parentStudents: {
                select: {
                  parent: { select: { user: { select: { name: true } } } },
                },
                take: 2,
              },
            },
          },
          // Program/kelas si siswa — ditampilkan di daftar uang masuk.
          // enrollment = relasi balik invoice utama; enrollmentLink = cicilan
          // yang tertaut via invoice.enrollmentId.
          enrollmentLink: {
            select: {
              program: { select: { name: true, code: true } },
              level: { select: { name: true } },
              group: { select: { name: true } },
            },
          },
          enrollment: {
            select: {
              program: { select: { name: true, code: true } },
              level: { select: { name: true } },
              group: { select: { name: true } },
            },
          },
          items: { select: { description: true }, take: 3 },
        },
      },
    },
  },
  receipts: { orderBy: { createdAt: 'asc' as const } },
} as const;

/**
 * Fase 2b — 3 jalur pembayaran. SEMUA mutasi finansial dibungkus DB transaction.
 * - Cash: admin input → VERIFIED instan + receipt langsung.
 * - Manual: ortu upload → PENDING; admin APPROVE → VERIFIED + alokasi + receipt.
 * - Gateway dummy: initiate → PENDING; webhook valid → VERIFIED + alokasi + receipt.
 */
@Injectable()
export class PaymentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentsService.name);
  private proofSweepTimer: NodeJS.Timeout | null = null;
  private readonly dummyGateway: DummyGatewayProvider;
  private readonly webhookSecret: string;
  private midtransGateway: MidtransGatewayProvider | null = null;
  private midtransKey = '';

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly events: NotificationEventsService,
    private readonly settings: SettingsService,
    private readonly enrollments: EnrollmentsService,
    private readonly phoneVerification: PhoneVerificationService,
  ) {
    // Tanpa env, pakai secret acak per-boot — webhook DUMMY yang ditempa
    // dengan secret publik "dev-webhook-secret" tidak akan pernah lolos.
    // Simulasi lokal tetap jalan karena sign & verify memakai instance sama.
    this.webhookSecret =
      this.config.get<string>('PAYMENT_WEBHOOK_SECRET') ??
      randomBytes(32).toString('hex');
    if (!this.config.get<string>('PAYMENT_WEBHOOK_SECRET')) {
      this.logger.warn(
        'PAYMENT_WEBHOOK_SECRET tidak diset — memakai secret acak per-boot. ' +
          'Set env ini bila webhook DUMMY perlu diverifikasi lintas restart.',
      );
    }
    this.dummyGateway = new DummyGatewayProvider(this.webhookSecret);
  }

  /**
   * Gateway aktif dibaca dari Pengaturan (midtrans.enabled + serverKey) —
   * bisa diubah admin tanpa restart. Default: provider DUMMY (sandbox lokal).
   */
  private async resolveGateway(): Promise<PaymentGatewayProvider> {
    const mt = await this.settings.get('midtrans', { raw: true });
    if (mt.enabled && mt.serverKey) {
      const key = `${mt.serverKey}|${mt.isProduction}`;
      if (!this.midtransGateway || this.midtransKey !== key) {
        this.midtransGateway = new MidtransGatewayProvider(
          mt.serverKey,
          mt.isProduction,
        );
        this.midtransKey = key;
      }
      return this.midtransGateway;
    }
    return this.dummyGateway;
  }

  async gatewayProviderName() {
    return (await this.resolveGateway()).name;
  }

  signWebhookPayload(rawBody: string): string {
    return createHmac('sha256', this.webhookSecret)
      .update(rawBody)
      .digest('hex');
  }

  private async allowedStudentIds(userId: string): Promise<string[]> {
    const parent = await this.prisma.parent.findUnique({
      where: { userId },
      include: { parentStudents: { select: { studentId: true } } },
    });
    if (!parent) {
      // Siswa yang membuka tagihannya sendiri (aplikasi mobile) — profil
      // siswanya sendiri adalah satu-satunya studentId yang boleh diakses.
      const self = await this.prisma.student.findUnique({
        where: { userId },
        select: { id: true },
      });
      return self ? [self.id] : [];
    }
    // Pendaftaran atas nama ortu ini juga membuktikan kepemilikan anak —
    // jangan bergantung pada link saja (link bisa terhapus terpisah dari
    // enrollment, mis. unlink admin), supaya tagihannya tetap bisa dibayar.
    const enrollments = await this.prisma.enrollment.findMany({
      where: {
        parentId: parent.id,
        status: { not: 'REJECTED' },
      },
      select: { studentId: true },
    });
    return [
      ...new Set([
        ...parent.parentStudents.map((p) => p.studentId),
        ...enrollments.map((e) => e.studentId),
      ]),
    ];
  }

  async allowedStudentsOrThrow(userId: string): Promise<string[]> {
    const ids = await this.allowedStudentIds(userId);
    if (ids.length === 0)
      throw new ForbiddenException(
        'Akun ini tidak terhubung ke data orang tua.',
      );
    return ids;
  }

  private async requireIssuedInvoice(invoiceId: string) {
    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });
    if (!invoice) throw new NotFoundException('Invoice tidak ditemukan.');
    if (invoice.status !== 'ISSUED') {
      throw new BadRequestException(
        'Hanya invoice berstatus ISSUED yang bisa dibayar.',
      );
    }
    return invoice;
  }

  private remaining(invoice: {
    totalAmount: unknown;
    amountPaid: unknown;
  }): number {
    return Number(invoice.totalAmount) - Number(invoice.amountPaid);
  }

  private receiptNumber(tx: Prisma.TransactionClient): Promise<string> {
    return nextReceiptNumber(tx);
  }

  // Inti Fase 2b: alokasi + update invoice.amountPaid + generate Receipt —
  // SELALU dipanggil di dalam $transaction yang sama dengan update payment.
  private async allocateAndReceipt(
    tx: Prisma.TransactionClient,
    args: {
      paymentId: string;
      invoiceId: string;
      studentId: string;
      amount: Prisma.Decimal;
      method: string;
      verifierId: string;
    },
  ) {
    const invoice = await tx.invoice.findUniqueOrThrow({
      where: { id: args.invoiceId },
    });
    const sisa = Number(invoice.totalAmount) - Number(invoice.amountPaid);
    const nominal = Number(args.amount);
    if (nominal <= 0)
      throw new BadRequestException('Nominal pembayaran tidak valid.');
    if (nominal - sisa > 0.009) {
      throw new BadRequestException(
        `Nominal melebihi sisa tagihan (sisa ${Math.round(sisa).toLocaleString('id-ID')}).`,
      );
    }
    await tx.paymentAllocation.upsert({
      where: {
        paymentId_invoiceId: {
          paymentId: args.paymentId,
          invoiceId: args.invoiceId,
        },
      },
      create: {
        paymentId: args.paymentId,
        invoiceId: args.invoiceId,
        amount: args.amount,
      },
      update: { amount: args.amount },
    });
    const newPaid = Number(invoice.amountPaid) + nominal;
    await tx.invoice.update({
      where: { id: args.invoiceId },
      data: {
        amountPaid: new Prisma.Decimal(newPaid),
      },
    });
    // Pendaftaran siswa: invoice lunas → status PAID (menunggu verifikasi finance).
    if (newPaid >= Number(invoice.totalAmount)) {
      await tx.enrollment.updateMany({
        where: { invoiceId: args.invoiceId, status: 'PENDING_PAYMENT' },
        data: { status: 'PAID' },
      });
    }
    const existingReceipt = await tx.receipt.findFirst({
      where: { paymentId: args.paymentId },
    });
    if (!existingReceipt) {
      const number = await this.receiptNumber(tx);
      await tx.receipt.create({
        data: {
          number,
          paymentId: args.paymentId,
          invoiceId: args.invoiceId,
          studentId: args.studentId,
          amount: args.amount,
          method: args.method,
          status: 'VERIFIED',
          verifierId: args.verifierId,
        },
      });
    }
    const pay = await tx.payment.findUnique({
      where: { id: args.paymentId },
      select: { accountId: true, paidAt: true, createdAt: true },
    });
    if (pay?.accountId) {
      const already = await tx.ledgerEntry.findFirst({
        where: { paymentId: args.paymentId, sourceType: 'PAYMENT' },
      });
      if (!already) {
        await tx.ledgerEntry.create({
          data: {
            accountId: pay.accountId,
            direction: 'IN',
            amount: args.amount,
            sourceType: 'PAYMENT',
            sourceId: args.paymentId,
            paymentId: args.paymentId,
            description: `Pembayaran ${args.method} invoice ${invoice.number}`,
            occurredAt: pay.paidAt ?? pay.createdAt,
          },
        });
      }
    }
  }

  async list(query: {
    status?: string;
    channel?: string;
    studentId?: string;
    groupId?: string;
    levelId?: string;
    search?: string;
    from?: string;
    to?: string;
  }) {
    const where: Record<string, unknown> = {};
    if (query.from || query.to) {
      const paidAt: { gte?: Date; lte?: Date } = {};
      if (query.from) {
        const d = new Date(query.from);
        if (Number.isNaN(d.getTime())) throw new BadRequestException('Format tanggal "from" tidak valid.');
        paidAt.gte = d;
      }
      if (query.to) {
        const d = new Date(query.to);
        if (Number.isNaN(d.getTime())) throw new BadRequestException('Format tanggal "to" tidak valid.');
        paidAt.lte = d;
      }
      where.paidAt = paidAt;
    }
    if (query.status) {
      const s = query.status.toUpperCase();
      if (!['PENDING', 'VERIFIED', 'REJECTED'].includes(s)) {
        throw new BadRequestException(
          'Status tidak valid (PENDING/VERIFIED/REJECTED).',
        );
      }
      where.status = s;
    }
    if (query.channel) {
      const c = query.channel.toUpperCase();
      if (!['CASH', 'MANUAL', 'GATEWAY'].includes(c)) {
        throw new BadRequestException(
          'Channel tidak valid (CASH/MANUAL/GATEWAY).',
        );
      }
      where.channel = c;
    }
    if (query.studentId) where.studentId = query.studentId;
    // Kelompok: cocok via pendaftaran penaut invoice MAUPUN keanggotaan
    // kelompok siswa (Payment tidak punya relasi student — pakai daftar id).
    if (query.groupId) {
      const memberIds = (
        await this.prisma.groupMember.findMany({
          where: { groupId: query.groupId },
          select: { studentId: true },
        })
      ).map((m) => m.studentId);
      where.AND = [
        {
          OR: [
            {
              allocations: {
                some: {
                  invoice: { enrollmentLink: { groupId: query.groupId } },
                },
              },
            },
            {
              studentId: {
                in: memberIds.length > 0 ? memberIds : ['__no_member__'],
              },
            },
          ],
        },
      ];
    }
    if (query.levelId) {
      const and = (where.AND as unknown[] | undefined) ?? [];
      and.push({
        allocations: {
          some: {
            invoice: {
              OR: [
                { enrollmentLink: { levelId: query.levelId } },
                { enrollment: { levelId: query.levelId } },
              ],
            },
          },
        },
      });
      where.AND = and;
    }
    if (query.search) {
      where.OR = [
        { providerRef: { contains: query.search, mode: 'insensitive' } },
        {
          allocations: {
            some: {
              invoice: {
                number: { contains: query.search, mode: 'insensitive' },
              },
            },
          },
        },
      ];
    }
    return this.prisma.payment.findMany({
      where,
      include: paymentDetailInclude,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async get(id: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: paymentDetailInclude,
    });
    if (!payment) throw new NotFoundException('Pembayaran tidak ditemukan.');
    return payment;
  }

  // 1. Cash di kantor: admin input → VERIFIED instan + alokasi + receipt (1 transaksi).
  async createCash(actorId: string, dto: CreateCashPaymentDto) {
    const invoice = await this.requireIssuedInvoice(dto.invoiceId);
    const amount = new Prisma.Decimal(String(dto.amount));
    let accountId = dto.accountId;
    if (!accountId) {
      const kas = await this.prisma.financialAccount.findFirst({
        where: { code: 'KAS', isActive: true },
      });
      if (!kas)
        throw new BadRequestException('Akun Kas (KAS) belum dikonfigurasi.');
      accountId = kas.id;
    } else {
      const acc = await this.prisma.financialAccount.findUnique({
        where: { id: accountId },
      });
      if (!acc || !acc.isActive)
        throw new BadRequestException('Akun kas/bank tidak valid.');
    }
    const now = new Date();
    // Backfill: staff bisa mengisi tanggal uang benar-benar diterima
    // (receivedAt) — paidAt memakai tanggal itu, verifiedAt tetap sekarang.
    const paidAt = dto.receivedAt ? new Date(dto.receivedAt) : now;
    if (Number.isNaN(paidAt.getTime())) {
      throw new BadRequestException('Tanggal terima tidak valid.');
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const payment = await tx.payment.create({
        data: {
          invoiceId: invoice.id,
          studentId: invoice.studentId,
          accountId,
          amount,
          method: 'CASH',
          channel: 'CASH',
          status: 'VERIFIED',
          verifiedBy: actorId,
          verifiedAt: now,
          paidAt,
          createdBy: actorId,
          proofNote: dto.note,
        },
      });
      await this.allocateAndReceipt(tx, {
        paymentId: payment.id,
        invoiceId: invoice.id,
        studentId: invoice.studentId,
        amount,
        method: 'CASH',
        verifierId: actorId,
      });
      return tx.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: paymentDetailInclude,
      });
    });
    // Fase 5b: "pembayaran terverifikasi" -> notif in-app + WA outbox.
    await this.events.paymentVerified(result.id);
    return result;
  }

  /** Rekening tujuan transfer yang ditampilkan ke orang tua — hanya akun
   *  aktif bertipe BANK/CASH, field publik (nama bank, no rekening, a.n.). */
  listPaymentAccounts() {
    return this.prisma.financialAccount.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        type: true,
        accountNumber: true,
        holderName: true,
      },
    });
  }

  // 2. Manual upload bukti (Ortu) — selalu PENDING; Fase 5b: notif admin via
  // NotificationEventsService.paymentProofSubmitted (bukan di controller).
  async submitManualProof(userId: string, dto: CreateManualProofDto) {
    // Bayar butuh nomor HP terverifikasi — akun daftar-mandiri harus
    // membuktikan nomornya dulu lewat OTP WhatsApp.
    await this.phoneVerification.assertVerified(userId);
    const invoice = await this.requireIssuedInvoice(dto.invoiceId);
    const allowed = await this.allowedStudentIds(userId);
    if (!allowed.includes(invoice.studentId)) {
      throw new ForbiddenException('Invoice tersebut bukan milik anak Anda.');
    }
    const sisa = this.remaining(invoice);
    if (Number(dto.amount) - sisa > 0.009) {
      throw new BadRequestException(
        `Nominal melebihi sisa tagihan (sisa ${Math.round(sisa).toLocaleString('id-ID')}).`,
      );
    }
    // Rekening tujuan transfer yang dipilih ortu — dicatat agar admin tahu
    // dana masuk ke akun mana.
    if (dto.accountId) {
      const acc = await this.prisma.financialAccount.findUnique({
        where: { id: dto.accountId },
        select: { id: true, isActive: true },
      });
      if (!acc || !acc.isActive) {
        throw new BadRequestException('Rekening tujuan tidak ditemukan / nonaktif.');
      }
    }
    const created = await this.prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        studentId: invoice.studentId,
        accountId: dto.accountId ?? null,
        amount: new Prisma.Decimal(String(dto.amount)),
        method: 'TRANSFER_MANUAL',
        channel: 'MANUAL',
        status: 'PENDING',
        proofUrl: dto.proofUrl,
        proofNote: dto.proofNote,
        createdBy: userId,
      },
      include: paymentDetailInclude,
    });
    // Fase 5b: notif admin finance/owner — ada bukti menunggu verifikasi.
    await this.events.paymentProofSubmitted(created.id);
    return created;
  }

  async myChildrenInvoices(userId: string, studentId?: string) {
    // Terbitkan cicilan bulan ini dulu (lazy billing plan) sebelum daftar
    // invoice dibaca — kegagalan generator tidak boleh memutus listing.
    await this.enrollments.ensureDueInstallments().catch(() => undefined);
    const allowed = await this.allowedStudentsOrThrow(userId);
    const ids = studentId
      ? allowed.includes(studentId)
        ? [studentId]
        : []
      : allowed;
    if (studentId && ids.length === 0)
      throw new ForbiddenException(
        'Anak tersebut tidak terhubung ke akun ini.',
      );
    // Cicilan: invoice bulan berikutnya baru tampil saat bulannya tiba —
    // ortu tidak disodori semua invoice sekaligus.
    const endOfMonth = new Date();
    endOfMonth.setMonth(endOfMonth.getMonth() + 1, 0);
    endOfMonth.setHours(23, 59, 59, 999);
    const rows = await this.prisma.invoice.findMany({
      where: {
        studentId: { in: ids.length ? ids : ['__none__'] },
        status: 'ISSUED',
        OR: [{ dueDate: null }, { dueDate: { lte: endOfMonth } }],
      },
      include: {
        student: {
          select: { id: true, user: { select: { id: true, name: true } } },
        },
        package: { select: { name: true } },
        enrollmentLink: {
          select: {
            program: { select: { name: true } },
            level: { select: { name: true } },
            group: { select: { name: true } },
          },
        },
        enrollment: {
          select: {
            program: { select: { name: true } },
            level: { select: { name: true } },
            group: { select: { name: true } },
          },
        },
        items: { orderBy: { createdAt: 'asc' } },
        allocations: {
          include: {
            payment: { select: { id: true, status: true, method: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    // Invoice ISSUED yang sudah lunas (amountPaid >= total) bukan tagihan —
    // jangan tampilkan lagi di daftar bayar ortu.
    return rows.filter(
      (i) => Number(i.totalAmount) - Number(i.amountPaid) > 0.009,
    );
  }

  /**
   * Ortu: timeline angsuran per anak — menggabungkan invoice yang sudah
   * terbit dengan sisa billingPlan (cicilan yang belum terbit) menjadi satu
   * daftar berurut. Ordinal invoice ke-i selalu berpasangan dengan plan ke-i
   * (ensureDueInstallments menghitung SEMUA invoice, termasuk yang void).
   * Dipakai halaman Pembayaran ortu yang baru (pilih anak → angsuran → bayar).
   */
  async myPaymentPlan(userId: string, studentId?: string) {
    await this.enrollments.ensureDueInstallments().catch(() => undefined);
    const allowed = await this.allowedStudentsOrThrow(userId);
    const ids = studentId
      ? allowed.includes(studentId)
        ? [studentId]
        : []
      : allowed;
    if (studentId && ids.length === 0)
      throw new ForbiddenException('Anak tersebut tidak terhubung ke akun ini.');
    const scope = ids.length ? ids : ['__none__'];
    return this.paymentPlanForScope(scope);
  }

  /** Staff/admin: timeline angsuran satu siswa — dipakai detail "Paket &
   *  Rincian Harga" di Kelola Siswa (sama seperti tampilan ortu). */
  async adminPaymentPlan(studentId: string) {
    await this.enrollments.ensureDueInstallments().catch(() => undefined);
    return this.paymentPlanForScope([studentId]);
  }

  private async paymentPlanForScope(scope: string[]) {
    const today = new Date(new Date().toDateString());
    const endOfMonth = new Date();
    endOfMonth.setMonth(endOfMonth.getMonth() + 1, 0);
    endOfMonth.setHours(23, 59, 59, 999);

    const students = await this.prisma.student.findMany({
      where: { id: { in: scope } },
      select: { id: true, user: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const enrollments = await this.prisma.enrollment.findMany({
      where: { studentId: { in: scope }, status: { not: 'REJECTED' } },
      select: {
        id: true,
        studentId: true,
        status: true,
        paymentPlan: true,
        createdAt: true,
        billingPlan: true,
        discountAmount: true,
        discountMonths: true,
        program: { select: { name: true } },
        level: {
          select: {
            name: true,
            monthlyAmount: true,
            monthlyCount: true,
            installment2x: true,
          },
        },
        group: { select: { name: true } },
        invoices: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            number: true,
            status: true,
            totalAmount: true,
            amountPaid: true,
            dueDate: true,
            items: {
              select: { description: true },
              orderBy: { createdAt: 'asc' },
              take: 3,
            },
            receipts: {
              select: { id: true, number: true },
              orderBy: { issuedAt: 'desc' },
              take: 1,
            },
            allocations: {
              where: { payment: { status: 'PENDING' } },
              select: { id: true },
              take: 1,
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    // Invoice lepas — bukan cicilan pendaftaran (paket / tagihan manual admin).
    const standalone = await this.prisma.invoice.findMany({
      where: {
        studentId: { in: scope },
        enrollmentId: null,
        enrollment: null,
        status: 'ISSUED',
      },
      select: {
        id: true,
        number: true,
        studentId: true,
        status: true,
        totalAmount: true,
        amountPaid: true,
        dueDate: true,
        items: {
          select: { description: true },
          orderBy: { createdAt: 'asc' },
          take: 3,
        },
        receipts: {
          select: { id: true, number: true },
          orderBy: { issuedAt: 'desc' },
          take: 1,
        },
        allocations: {
          where: { payment: { status: 'PENDING' } },
          select: { id: true },
          take: 1,
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });

    type Plan = {
      label: string;
      dueOffsetMonths: number;
      items: { amount: number }[];
    };
    const planAmount = (e: (typeof enrollments)[number], i: number, plan: Plan) => {
      const base = plan.items.reduce((s, it) => s + Number(it.amount), 0);
      const disc = e.discountAmount ? Number(e.discountAmount) : 0;
      const withinLimit = e.discountMonths === null || i + 1 <= e.discountMonths;
      return disc > 0 && withinLimit ? base - disc : base;
    };
    const invState = (inv: {
      status: string;
      totalAmount: unknown;
      amountPaid: unknown;
      dueDate: Date | null;
      allocations: { id: string }[];
    }) => {
      const sisa = Number(inv.totalAmount) - Number(inv.amountPaid);
      if (inv.status === 'VOID') return { state: 'VOID', sisa };
      if (sisa <= 0.009) return { state: 'PAID', sisa };
      if (inv.allocations.length > 0) return { state: 'VERIFYING', sisa };
      if (inv.dueDate && new Date(inv.dueDate) <= today)
        return { state: 'DUE', sisa };
      return { state: 'UPCOMING', sisa };
    };

    const byStudent = new Map<
      string,
      { enrollments: unknown[]; otherInvoices: unknown[] }
    >();
    for (const s of students) byStudent.set(s.id, { enrollments: [], otherInvoices: [] });

    for (const e of enrollments) {
      const plans = (e.billingPlan as Plan[] | null) ?? [];
      // Enrollment lama tanpa billingPlan: proyeksikan sisa angsuran dari
      // paymentPlan + pricelist jenjang supaya timeline tetap menampilkan
      // cicilan yang belum terbit (extra per-bulan/privat tidak diproyeksikan).
      const expected =
        e.paymentPlan === 'TWO_TIMES'
          ? 2
          : e.paymentPlan === 'MONTHLY'
            ? (e.level.monthlyCount ?? 0) || 10
            : 0;
      const perInstallment =
        e.paymentPlan === 'TWO_TIMES'
          ? Number(e.level.installment2x ?? 0)
          : e.paymentPlan === 'MONTHLY'
            ? Number(e.level.monthlyAmount ?? 0)
            : 0;
      const count = Math.max(plans.length, e.invoices.length, expected);
      const installments = [];
      for (let i = 0; i < count; i += 1) {
        const inv = e.invoices[i];
        const plan = plans[i];
        // Estimasi nominal cicilan terproyeksi (tanpa plan tersimpan).
        const projected = plan
          ? planAmount(e, i, plan)
          : (() => {
              const disc = e.discountAmount ? Number(e.discountAmount) : 0;
              const within =
                e.discountMonths === null || i + 1 <= e.discountMonths;
              const base =
                perInstallment ||
                (e.invoices[0] ? Number(e.invoices[0].totalAmount) : 0);
              return disc > 0 && within ? base - disc : base;
            })();
        const projectedLabel =
          plan?.label ??
          (e.paymentPlan === 'TWO_TIMES'
            ? `angsuran ${i + 1} dari 2`
            : e.paymentPlan === 'MONTHLY'
              ? `angsuran bulan ${i + 1} dari ${expected || count}`
              : `tagihan ${i + 1}`);
        if (inv) {
          const { state, sisa } = invState(inv);
          installments.push({
            no: i + 1,
            label: plan?.label ?? projectedLabel,
            amount: Number(inv.totalAmount),
            sisa,
            dueDate: inv.dueDate,
            state,
            invoice: {
              id: inv.id,
              number: inv.number,
              totalAmount: Number(inv.totalAmount),
              amountPaid: Number(inv.amountPaid),
              dueDate: inv.dueDate,
              items: inv.items,
            },
            receipts: inv.receipts,
          });
        } else {
          const due = new Date(e.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
          due.setMonth(due.getMonth() + (plan?.dueOffsetMonths ?? i));
          installments.push({
            no: i + 1,
            label: projectedLabel,
            amount: projected,
            sisa: projected,
            dueDate: due,
            state: 'PLANNED',
            invoice: null,
            receipts: [],
          });
        }
      }
      const sisa = installments.reduce((s, x) => s + x.sisa, 0);
      const total = installments.reduce((s, x) => s + x.amount, 0);
      byStudent.get(e.studentId)?.enrollments.push({
        id: e.id,
        status: e.status,
        paymentPlan: e.paymentPlan,
        program: e.program.name,
        level: e.level.name,
        group: e.group?.name ?? null,
        total,
        sisa,
        installments,
      });
    }
    for (const inv of standalone) {
      const { state, sisa } = invState(inv);
      byStudent.get(inv.studentId)?.otherInvoices.push({
        id: inv.id,
        number: inv.number,
        description: inv.items[0]?.description ?? 'Tagihan',
        totalAmount: Number(inv.totalAmount),
        amountPaid: Number(inv.amountPaid),
        sisa,
        dueDate: inv.dueDate,
        state,
        receipts: inv.receipts,
      });
    }

    return students.map((s) => {
      const bucket = byStudent.get(s.id) ?? { enrollments: [], otherInvoices: [] };
      const enrs = bucket.enrollments as {
        installments: { state: string; sisa: number; dueDate: Date | null }[];
      }[];
      const others = bucket.otherInvoices as {
        state: string;
        sisa: number;
        dueDate: Date | null;
      }[];
      const active = [
        ...enrs.flatMap((e) => e.installments),
        ...others,
      ].filter((x) => x.state !== 'PAID' && x.state !== 'VOID');
      return {
        studentId: s.id,
        name: s.user.name,
        // Tagihan yang tampil & bisa dibayar sekarang — sama dengan aturan
        // /me/invoices (jatuh tempo sampai akhir bulan ini).
        dueNow: active
          .filter(
            (x) =>
              // PLANNED belum punya invoice — tidak bisa dibayar, jangan
              // hitung sebagai tagihan bulan ini.
              x.state !== 'PLANNED' &&
              (!x.dueDate || new Date(x.dueDate) <= endOfMonth),
          )
          .reduce((sum, x) => sum + x.sisa, 0),
        totalDue: active.reduce((sum, x) => sum + x.sisa, 0),
        enrollments: bucket.enrollments,
        otherInvoices: bucket.otherInvoices,
      };
    });
  }

  async myPayments(userId: string) {
    return this.prisma.payment.findMany({
      where: { createdBy: userId },
      include: paymentDetailInclude,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  // Admin verifikasi bukti PENDING → APPROVE (VERIFIED + alokasi + receipt) / REJECT.
  // Idempotent: payment non-PENDING dikembalikan apa adanya.
  async verify(
    actorId: string,
    paymentId: string,
    action: 'APPROVE' | 'REJECT',
    opts: { accountId?: string; reason?: string },
  ) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('Pembayaran tidak ditemukan.');
    if (payment.status !== 'PENDING') return this.get(paymentId);
    // DoD anti-bypass: payment channel GATEWAY TIDAK boleh di-APPROVE manual.
    // Satu-satunya jalan VERIFIED untuk gateway adalah webhook server bertanda tangan.
    // REJECT tetap diizinkan (mis. tagihan kedaluwarsa tanpa webhook).
    if (
      action === 'APPROVE' &&
      (payment as { channel?: string }).channel === 'GATEWAY'
    ) {
      throw new BadRequestException(
        'Pembayaran gateway hanya bisa lunas via webhook server — tidak bisa di-approve manual.',
      );
    }
    if (action === 'REJECT') {
      if (!opts.reason?.trim())
        throw new BadRequestException('Alasan penolakan wajib diisi.');
      const now = new Date();
      const rejected = await this.prisma.payment.update({
        where: { id: paymentId },
        data: {
          status: 'REJECTED',
          rejectReason: opts.reason.trim(),
          verifiedBy: actorId,
          verifiedAt: now,
        },
        include: paymentDetailInclude,
      });
      await this.events.paymentRejected(paymentId);
      return rejected;
    }
    const invId = (payment as { invoiceId?: string | null }).invoiceId;
    const stuId = (payment as { studentId?: string | null }).studentId;
    if (!invId || !stuId) {
      throw new BadRequestException(
        'Payment ini tidak terikat invoice/siswa — tidak bisa diverifikasi.',
      );
    }
    const invoiceId: string = invId;
    const studentId: string = stuId;
    let accountId = opts.accountId ?? payment.accountId;
    if (!accountId) {
      const bank = await this.prisma.financialAccount.findFirst({
        where: { code: 'BANK', isActive: true },
      });
      const fallback =
        bank ??
        (await this.prisma.financialAccount.findFirst({
          where: { isActive: true },
        }));
      if (!fallback)
        throw new BadRequestException('Akun kas/bank belum dikonfigurasi.');
      accountId = fallback.id;
    }
    const now = new Date();
    const verified = await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: 'VERIFIED',
          accountId,
          verifiedBy: actorId,
          verifiedAt: now,
          paidAt: now,
          rejectReason: null,
        },
      });
      await this.allocateAndReceipt(tx, {
        paymentId,
        invoiceId,
        studentId,
        amount: payment.amount,
        method: payment.method,
        verifierId: actorId,
      });
      return tx.payment.findUniqueOrThrow({
        where: { id: paymentId },
        include: paymentDetailInclude,
      });
    });
    // Fase 5b: "pembayaran terverifikasi" -> notif in-app + WA outbox.
    await this.events.paymentVerified(paymentId);
    return verified;
  }

  // 3. Gateway dummy — initiate (PENDING, tanpa sentuh invoice) + webhook (server).
  async initiateGateway(
    userId: string,
    dto: InitiateGatewayDto,
    scopeStudentIds?: string[],
  ) {
    // Jalur ortu (scopeStudentIds terisi) butuh nomor HP terverifikasi.
    if (scopeStudentIds) {
      await this.phoneVerification.assertVerified(userId);
    }
    const invoice = await this.requireIssuedInvoice(dto.invoiceId);
    if (scopeStudentIds && !scopeStudentIds.includes(invoice.studentId)) {
      throw new ForbiddenException('Invoice tersebut bukan milik anak Anda.');
    }
    const sisa = this.remaining(invoice);
    if (Number(dto.amount) - sisa > 0.009) {
      throw new BadRequestException(
        `Nominal melebihi sisa tagihan (sisa ${Math.round(sisa).toLocaleString('id-ID')}).`,
      );
    }
    const gateway = await this.resolveGateway();
    const bill = await gateway.createBill({
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      amount: Number(dto.amount),
    });
    const created = await this.prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        studentId: invoice.studentId,
        amount: new Prisma.Decimal(String(dto.amount)),
        method: 'GATEWAY',
        channel: 'GATEWAY',
        status: 'PENDING',
        provider: gateway.name,
        providerRef: bill.providerRef,
        paymentUrl: bill.redirectUrl,
        createdBy: userId,
      },
      include: paymentDetailInclude,
    });
    return {
      ...created,
      redirectUrl: bill.redirectUrl,
      expiresAt: bill.expiresAt,
    };
  }

  // Webhook server-to-server (provider DUMMY). TANPA signature valid → 401
  // & status tetap PENDING. Idempotent: providerRef yang sudah VERIFIED
  // tidak diproses ulang.
  async handleWebhook(
    rawBody: string,
    dto: GatewayWebhookDto,
    signature: string | undefined,
  ) {
    const ok = this.dummyGateway.verifyWebhookSignature(rawBody, signature);
    if (!ok) throw new UnauthorizedException('Signature webhook tidak valid.');
    const payment = await this.prisma.payment.findFirst({
      where: { providerRef: dto.providerRef, channel: 'GATEWAY' },
    });
    if (!payment)
      throw new NotFoundException('Transaksi gateway tidak ditemukan.');
    return this.applyGatewayOutcome(payment, dto.status, Number(dto.amount));
  }

  /**
   * Webhook notifikasi Midtrans (server-to-server). Signature dibawa di body
   * (`signature_key`), diverifikasi dengan serverKey dari Pengaturan.
   */
  async handleMidtransWebhook(body: Record<string, unknown>) {
    const gateway = await this.resolveGateway();
    if (!(gateway instanceof MidtransGatewayProvider)) {
      throw new BadRequestException('Gateway Midtrans belum diaktifkan.');
    }
    if (!gateway.verifyNotification(body)) {
      throw new UnauthorizedException('Signature webhook Midtrans tidak valid.');
    }
    const parsed = gateway.parseNotification(body);
    if (!parsed.providerRef) {
      throw new BadRequestException('Notifikasi Midtrans tanpa order_id.');
    }
    const payment = await this.prisma.payment.findFirst({
      where: { providerRef: parsed.providerRef, channel: 'GATEWAY' },
    });
    if (!payment)
      throw new NotFoundException('Transaksi gateway tidak ditemukan.');
    // Status non-final (pending/dsb) — akui 200 tanpa mengubah payment.
    if (!parsed.status) {
      return { success: true, status: payment.status, ignored: true };
    }
    const updated = await this.applyGatewayOutcome(
      payment,
      parsed.status,
      parsed.amount ?? Number(payment.amount),
    );
    return { success: true, status: updated.status };
  }

  /**
   * Cek status payment gateway langsung ke provider (dipanggil ortu/staff saat
   * kembali dari halaman Snap — webhook bisa terlambat/tidak sampai di dev).
   * Hanya membaca status dari provider & menyalurkannya lewat applyGatewayOutcome
   * yang sama dengan webhook → receipt + WA tetap lewat jalur yang idempotent.
   */
  async checkGatewayStatus(actor: AuthenticatedUser, paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('Pembayaran tidak ditemukan.');
    const isStaff = actor.permissions.includes(PERMISSION_CODES.PAYMENT_VERIFY);
    if (!isStaff && payment.createdBy !== actor.id) {
      throw new ForbiddenException('Transaksi ini bukan milik Anda.');
    }
    if (payment.channel !== 'GATEWAY' || !payment.providerRef) {
      throw new BadRequestException('Bukan transaksi gateway.');
    }
    // Sudah final (VERIFIED/REJECTED) — tidak ada yang perlu disinkronkan.
    if (payment.status !== 'PENDING') return this.get(payment.id);
    const gateway = await this.resolveGateway();
    if (!(gateway instanceof MidtransGatewayProvider)) {
      // Provider tanpa status API (DUMMY) — status hanya berubah via webhook/simulasi.
      return this.get(payment.id);
    }
    let parsed;
    try {
      parsed = await gateway.checkStatus(payment.providerRef);
    } catch (err) {
      // Endpoint ini dipanggil berulang saat ortu kembali dari Snap menunggu
      // status berubah — kegagalan menghubungi Midtrans (timeout, egress,
      // respons non-OK) bukan status final, jadi jangan balas 502 ke klien.
      // Cukup catat server-side dan biarkan payment tetap PENDING; webhook /
      // percobaan berikutnya yang menyelesaikan transaksi.
      if (err instanceof BadGatewayException) {
        this.logger.warn(
          `check-status payment ${payment.id}: ${err.message}`,
        );
        return this.get(payment.id);
      }
      throw err;
    }
    if (!parsed.valid || !parsed.status) {
      // Transaksi belum final di Midtrans (pending) — status tetap PENDING.
      return this.get(payment.id);
    }
    return this.applyGatewayOutcome(
      payment,
      parsed.status,
      parsed.amount ?? Number(payment.amount),
    );
  }

  /**
   * Terapkan hasil webhook (SUCCESS/FAILED/EXPIRED) ke payment PENDING:
   * SUCCESS -> VERIFIED + alokasi + kwitansi + notif; lainnya -> REJECTED.
   * Dipakai bersama oleh webhook dummy dan Midtrans.
   */
  private async applyGatewayOutcome(
    payment: {
      id: string;
      status: string;
      amount: Prisma.Decimal;
      accountId: string | null;
      invoiceId?: string | null;
      studentId?: string | null;
    },
    status: 'SUCCESS' | 'FAILED' | 'EXPIRED',
    amount: number,
  ) {
    if (payment.status === 'VERIFIED') return this.get(payment.id);
    if (status !== 'SUCCESS') {
      // Klaim atomik: hanya 1 dari webhook/cek-status paralel yang lolos
      // update PENDING → REJECTED; yang kalah balik state terkini tanpa
      // menotifikasi ulang.
      const claim = await this.prisma.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          rejectReason: `Gateway: ${status}`,
          paidAt: null,
        },
      });
      if (claim.count === 0) return this.get(payment.id);
      const rejected = await this.prisma.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: paymentDetailInclude,
      });
      await this.events.paymentRejected(payment.id);
      return rejected;
    }
    if (Math.abs(amount - Number(payment.amount)) > 0.009) {
      throw new BadRequestException(
        'Nominal webhook tidak cocok dengan tagihan.',
      );
    }
    const wInvId = payment.invoiceId;
    const wStuId = payment.studentId;
    if (!wInvId || !wStuId) {
      throw new BadRequestException(
        'Payment gateway tidak terikat invoice/siswa.',
      );
    }
    const wInvoiceId: string = wInvId;
    const wStudentId: string = wStuId;
    const now = new Date();
    const bank = await this.prisma.financialAccount.findFirst({
      where: { code: 'BANK', isActive: true },
    });
    const verified = await this.prisma.$transaction(async (tx) => {
      // Klaim atomik di dalam transaksi: dua webhook/settlement paralel
      // untuk payment yang sama — hanya satu yang mengubah PENDING →
      // VERIFIED, yang lain rollback dan membaca hasil akhir. Mencegah
      // alokasi ganda / kwitansi ganda saat traffic padat.
      const claim = await tx.payment.updateMany({
        where: { id: payment.id, status: 'PENDING' },
        data: {
          status: 'VERIFIED',
          accountId: bank?.id ?? payment.accountId,
          verifiedBy: null,
          verifiedAt: now,
          paidAt: now,
        },
      });
      if (claim.count === 0) return null;
      await this.allocateAndReceipt(tx, {
        paymentId: payment.id,
        invoiceId: wInvoiceId,
        studentId: wStudentId,
        amount: payment.amount,
        method: 'GATEWAY',
        verifierId: 'GATEWAY-WEBHOOK',
      });
      return tx.payment.findUniqueOrThrow({
        where: { id: payment.id },
        include: paymentDetailInclude,
      });
    });
    if (!verified) return this.get(payment.id);
    // Fase 5b: "pembayaran terverifikasi" -> notif in-app + WA outbox.
    await this.events.paymentVerified(payment.id);
    return verified;
  }

  // =====================================================================
  // File bukti pembayaran (upload nyata — bukan lagi string bebas).
  // Disimpan di disk lokal <cwd>/uploads/payment-proofs dengan nama acak;
  // pembacaan lewat endpoint terproteksi (pembuat / staff payment.verify).
  // =====================================================================
  private readonly proofDir = join(process.cwd(), 'uploads', 'payment-proofs');

  private static readonly PROOF_MIME_EXT: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
  };

  /** Masa simpan file bukti yatim (upload tapi payment tak pernah dibuat). */
  private static readonly PROOF_ORPHAN_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

  onModuleInit() {
    // Sweep harian: bukti yang diupload tapi tidak pernah direferensikan
    // payment (user batal submit) dibersihkan agar disk tidak membengkak.
    void this.sweepOrphanProofs();
    this.proofSweepTimer = setInterval(
      () => void this.sweepOrphanProofs(),
      24 * 3600 * 1000,
    );
    this.proofSweepTimer.unref();
  }

  onModuleDestroy() {
    if (this.proofSweepTimer) clearInterval(this.proofSweepTimer);
  }

  /** Hapus file proofDir yang tidak direferensikan payment & lebih tua 7 hari. */
  private async sweepOrphanProofs() {
    try {
      const files = await readdir(this.proofDir);
      const rows = await this.prisma.payment.findMany({
        where: { proofUrl: { startsWith: 'proofs/' } },
        select: { proofUrl: true },
      });
      const referenced = new Set(
        rows.map((r) => basename(r.proofUrl ?? '')),
      );
      const cutoff =
        Date.now() - PaymentsService.PROOF_ORPHAN_MAX_AGE_MS;
      let removed = 0;
      for (const name of files) {
        if (referenced.has(name)) continue;
        const p = join(this.proofDir, name);
        try {
          const st = await stat(p);
          if (st.mtimeMs < cutoff) {
            await unlink(p);
            removed++;
          }
        } catch {
          // Abaikan file yang hilang/tak bisa dibaca.
        }
      }
      if (removed) {
        this.logger.log(`Sweep bukti yatim: ${removed} file dihapus.`);
      }
    } catch (e) {
      this.logger.warn(`Sweep bukti yatim gagal: ${String(e)}`);
    }
  }

  async saveProofFile(file: { buffer: Buffer; mimetype: string } | undefined) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('File bukti kosong atau tidak terbaca.');
    }
    if (!PaymentsService.PROOF_MIME_EXT[file.mimetype]) {
      throw new BadRequestException(
        'Format bukti harus JPG, PNG, WebP, atau PDF.',
      );
    }
    // Foto struk/kamera dikompresi → WebP 1600px (biasanya 8MB → ±150KB);
    // PDF disimpan apa adanya.
    let buf = file.buffer;
    let ext = PaymentsService.PROOF_MIME_EXT[file.mimetype];
    if (file.mimetype !== 'application/pdf') {
      buf = await MediaService.optimizeImage(buf, 1600);
      ext = '.webp';
    }
    await mkdir(this.proofDir, { recursive: true });
    const filename = `${randomUUID()}${ext}`;
    await writeFile(join(this.proofDir, filename), buf);
    return { proofUrl: `proofs/${filename}` };
  }

  private proofMime(ext: string) {
    const found = Object.entries(PaymentsService.PROOF_MIME_EXT).find(
      ([, e]) => e === ext,
    );
    return found?.[0] ?? 'application/octet-stream';
  }

  async getProofFile(paymentId: string, actor: AuthenticatedUser) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw new NotFoundException('Pembayaran tidak ditemukan.');
    const isStaff = actor.permissions.includes(PERMISSION_CODES.PAYMENT_VERIFY);
    if (!isStaff && payment.createdBy !== actor.id) {
      throw new ForbiddenException('Bukti ini bukan milik pembayaran Anda.');
    }
    if (!payment.proofUrl?.startsWith('proofs/')) {
      throw new NotFoundException('Tidak ada file bukti tersimpan.');
    }
    // basename() menahan path traversal — hanya nama file di dalam proofDir.
    const filename = basename(payment.proofUrl);
    const path = join(this.proofDir, filename);
    try {
      await access(path);
    } catch {
      throw new NotFoundException('File bukti tidak ditemukan di storage.');
    }
    return { path, contentType: this.proofMime(extname(filename)) };
  }

  /**
   * Simulasi hasil gateway DUMMY (sandbox/dev). Payload ditandatangani dengan
   * secret lalu dilewatkan ke jalur webhook yang sama — DoD anti-bypass tetap
   * berlaku (tanda tangan diverifikasi oleh handleWebhook).
   */
  async simulateGateway(actor: AuthenticatedUser, dto: SimulateGatewayDto) {
    // Simulate harus diaktifkan eksplisit — di produksi endpoint ini membuat
    // ortu bisa menyetujui pembayarannya sendiri bila provider = DUMMY.
    const flag = this.config.get<string>('PAYMENT_GATEWAY_SIMULATE_ENABLED');
    const allowed =
      flag === 'true' ||
      flag === '1' ||
      this.config.get<string>('NODE_ENV') !== 'production';
    if (!allowed) {
      throw new ForbiddenException(
        'Simulasi gateway tidak aktif di environment ini.',
      );
    }
    const gateway = await this.resolveGateway();
    if (gateway.name !== 'DUMMY') {
      throw new BadRequestException(
        'Simulasi hanya tersedia untuk provider DUMMY.',
      );
    }
    const payment = await this.prisma.payment.findFirst({
      where: { providerRef: dto.providerRef, channel: 'GATEWAY' },
    });
    if (!payment) {
      throw new NotFoundException('Transaksi gateway tidak ditemukan.');
    }
    const isStaff = actor.permissions.includes(PERMISSION_CODES.PAYMENT_VERIFY);
    if (!isStaff && payment.createdBy !== actor.id) {
      throw new ForbiddenException('Transaksi ini bukan milik Anda.');
    }
    const payload = {
      amount: Number(payment.amount),
      providerRef: dto.providerRef,
      status: dto.status,
    };
    const canonical = JSON.stringify(payload);
    const signature = this.signWebhookPayload(canonical);
    return this.handleWebhook(canonical, payload, signature);
  }

  async listReceipts(query: {
    studentId?: string;
    groupId?: string;
    levelId?: string;
    invoiceId?: string;
    search?: string;
  }) {
    const where: Record<string, unknown> = {};
    if (query.studentId) where.studentId = query.studentId;
    if (query.invoiceId) where.invoiceId = query.invoiceId;
    if (query.levelId) {
      where.AND = [
        {
          invoice: {
            OR: [
              { enrollmentLink: { levelId: query.levelId } },
              { enrollment: { levelId: query.levelId } },
            ],
          },
        },
      ];
    }
    if (query.groupId) {
      const memberIds = (
        await this.prisma.groupMember.findMany({
          where: { groupId: query.groupId },
          select: { studentId: true },
        })
      ).map((m) => m.studentId);
      where.OR = [
        { invoice: { enrollmentLink: { groupId: query.groupId } } },
        {
          studentId: {
            in: memberIds.length > 0 ? memberIds : ['__no_member__'],
          },
        },
      ];
    }
    if (query.search) {
      const searchOr = [
        { number: { contains: query.search, mode: 'insensitive' } },
        {
          invoice: {
            number: { contains: query.search, mode: 'insensitive' },
          },
        },
      ];
      // Gabungkan dengan OR filter kelompok (dan AND jenjang) bila keduanya aktif.
      if (where.OR) {
        where.AND = [...((where.AND as unknown[]) ?? []), { OR: where.OR }, { OR: searchOr }];
        delete where.OR;
      } else {
        where.AND = [...((where.AND as unknown[]) ?? []), { OR: searchOr }];
      }
    }
    return this.prisma.receipt.findMany({
      where,
      include: receiptDetailInclude,
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async getReceipt(id: string) {
    const receipt = await this.prisma.receipt.findUnique({
      where: { id },
      include: receiptDetailInclude,
    });
    if (!receipt) throw new NotFoundException('Kwitansi tidak ditemukan.');
    const [student, verifier] = await Promise.all([
      this.prisma.student.findUnique({
        where: { id: receipt.studentId },
        select: {
          id: true,
          user: { select: { id: true, name: true, email: true } },
        },
      }),
      receipt.verifierId && receipt.verifierId !== 'GATEWAY-WEBHOOK'
        ? this.prisma.user.findUnique({
            where: { id: receipt.verifierId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
    ]);
    // Nomor angsuran: urutan invoice pendaftaran yang sama (fallback: paket).
    // Diurutkan per bulan jatuh tempo (dueDate) supaya "Pembayaran ke-3"
    // selalu = invoice bulan ke-3; fallback issuedAt/createdAt bila dueDate kosong.
    let installmentNo: number | null = null;
    const inv = receipt.invoice;
    if (inv) {
      const pivot = inv.dueDate ?? inv.issuedAt ?? inv.createdAt;
      const earlier = await this.prisma.invoice.count({
        where: {
          studentId: inv.studentId,
          id: { not: inv.id },
          ...(inv.enrollmentId
            ? { enrollmentId: inv.enrollmentId }
            : { packageId: inv.packageId ?? undefined }),
          OR: [
            { dueDate: { lt: pivot } },
            {
              AND: [
                { dueDate: pivot },
                { createdAt: { lt: inv.createdAt } },
              ],
            },
            {
              dueDate: null,
              issuedAt: { lt: inv.issuedAt ?? inv.createdAt },
            },
            {
              dueDate: null,
              issuedAt: null,
              createdAt: { lt: inv.createdAt },
            },
          ],
        },
      });
      installmentNo = earlier + 1;
    }
    return {
      ...receipt,
      student,
      verifier,
      installmentNo,
      remaining: inv
        ? Number(inv.totalAmount) - Number(inv.amountPaid)
        : null,
    };
  }

  /**
   * Hapus pembayaran salah input — membalik alokasinya (amountPaid invoice
   * dikurangi kembali) lalu menghapus payment + kwitansi + mutasi ledger.
   * Hasilnya seolah uang tidak pernah masuk. Hanya untuk koreksi salah
   * input; pembayaran gateway (uang sungguhan lewat Midtrans dsb.) ditolak —
   * pakai refund agar jejak uangnya tetap ada. Tercatat di audit log.
   */
  async purge(id: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      include: {
        allocations: { select: { invoiceId: true, amount: true } },
      },
    });
    if (!payment) throw new NotFoundException('Pembayaran tidak ditemukan.');
    if (payment.providerRef) {
      throw new BadRequestException(
        'Pembayaran gateway tidak bisa dihapus — uangnya benar-benar bergerak di luar sistem. Gunakan refund.',
      );
    }
    return this.prisma.$transaction(async (tx) => {
      // Balik amountPaid tiap invoice yang dialokasi payment ini.
      for (const al of payment.allocations) {
        const inv = await tx.invoice.findUnique({
          where: { id: al.invoiceId },
          select: { amountPaid: true },
        });
        if (!inv) continue;
        const restored = Math.max(
          0,
          Number(inv.amountPaid) - Number(al.amount),
        );
        await tx.invoice.update({
          where: { id: al.invoiceId },
          data: { amountPaid: new Prisma.Decimal(restored) },
        });
      }
      const ledger = await tx.ledgerEntry.deleteMany({
        where: {
          OR: [{ paymentId: id }, { sourceType: 'PAYMENT', sourceId: id }],
        },
      });
      await tx.receipt.deleteMany({ where: { paymentId: id } });
      await tx.paymentAllocation.deleteMany({ where: { paymentId: id } });
      await tx.payment.delete({ where: { id } });
      return {
        purged: true,
        allocations: payment.allocations.length,
        ledgerEntries: ledger.count,
        amount: Number(payment.amount),
      };
    });
  }
}
