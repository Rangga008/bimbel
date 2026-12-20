import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/permissions.decorator';
import { PERMISSION_CODES } from '../rbac/permissions.constants';
import { AuditService } from '../../common/audit/audit.service';
import { RefundsService } from './refunds.service';
import { NotificationEventsService } from '../notifications/notification-events.service';
import { CreateRefundDto, CreateTransactionCategoryDto, ManualLedgerEntryDto, SetArReminderDto, UpdateTransactionCategoryDto } from './dto/refund.dto';

function ctx(req: Request) {
  return { ipAddress: req.ip, userAgent: req.headers['user-agent'] };
}

@Controller()
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class RefundsController {
  constructor(
    private readonly refunds: RefundsService,
    private readonly audit: AuditService,
    private readonly events: NotificationEventsService,
  ) {}

  @Get('ar')
  @RequirePermissions(PERMISSION_CODES.AR_VIEW)
  listAr(
    @Query('search') search?: string,
    @Query('reminderStatus') reminderStatus?: string,
    @Query('overdue') overdue?: string,
    @Query('studentId') studentId?: string,
    @Query('programId') programId?: string,
    @Query('levelId') levelId?: string,
    @Query('groupId') groupId?: string,
  ) {
    return this.refunds.listAr({
      search,
      reminderStatus,
      overdue,
      studentId,
      programId,
      levelId,
      groupId,
    });
  }

  // Koreksi flag reminder piutang (bukan pengiriman WA — itu Fase 5).
  // Permission refund.manage (aksi tulis finansial), bukan ar.view yang read-only.
  @Patch('ar/:invoiceId/reminder')
  @RequirePermissions(PERMISSION_CODES.REFUND_MANAGE)
  async reminder(
    @Param('invoiceId') invoiceId: string,
    @Body() dto: SetArReminderDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const updated = await this.refunds.setReminder(invoiceId, dto.status);
    await this.audit.log({
      actorId: actor.id,
      action: 'AR_REMINDER_UPDATED',
      entity: 'Invoice',
      entityId: invoiceId,
      newData: { reminderStatus: dto.status },
      ...ctx(req),
    });
    return updated;
  }

  /**
   * Kirim pengingat WA ke orang tua untuk invoice outstanding (Fase 5b).
   * Masuk antrean outbox → worker mengirim lewat provider aktif.
   * Sekaligus menandai reminderStatus=SENT.
   */
  @Post('ar/:invoiceId/send-reminder')
  @RequirePermissions(PERMISSION_CODES.REFUND_MANAGE)
  async sendReminder(
    @Param('invoiceId') invoiceId: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.events.paymentReminder(invoiceId);
    await this.audit.log({
      actorId: actor.id,
      action: 'AR_REMINDER_SENT',
      entity: 'Invoice',
      entityId: invoiceId,
      newData: result,
      ...ctx(req),
    });
    return result;
  }

  /**
   * Reminder jatuh tempo massal — kirim WA ke ortu untuk semua invoice
   * outstanding yang jatuh tempo dalam `days` hari (default 7, termasuk
   * yang sudah lewat). Per-invoice dilewatkan ke events.paymentReminder
   * (outbox + tanda SENT); kegagalan satu invoice tidak menghentikan lainnya.
   */
  @Post('ar/send-due-reminders')
  @RequirePermissions(PERMISSION_CODES.REFUND_MANAGE)
  async sendDueReminders(
    @Query('days') days: string | undefined,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const due = await this.refunds.dueInvoices(days ? Number(days) || 7 : 7);
    let sent = 0;
    let failed = 0;
    for (const inv of due) {
      try {
        await this.events.paymentReminder(inv.id);
        sent += 1;
      } catch {
        failed += 1;
      }
    }
    const result = { invoices: due.length, sent, failed };
    await this.audit.log({
      actorId: actor.id,
      action: 'AR_DUE_REMINDERS_SENT',
      entity: 'Invoice',
      entityId: '*',
      newData: result,
      ...ctx(req),
    });
    return result;
  }

  @Get('refunds')
  @RequirePermissions(PERMISSION_CODES.AR_VIEW)
  listRefunds(@Query('invoiceId') invoiceId?: string) {
    return this.refunds.listRefunds(invoiceId);
  }

  @Post('refunds')
  @RequirePermissions(PERMISSION_CODES.REFUND_MANAGE)
  async create(
    @Body() dto: CreateRefundDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.refunds.getInvoiceForAudit(dto.invoiceId);
    const created = await this.refunds.createRefund(actor.id, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'REFUND_CREATED',
      entity: 'Refund',
      entityId: created.id,
      oldData: { invoiceId: dto.invoiceId, invoiceBefore: before },
      newData: {
        invoiceId: dto.invoiceId,
        amount: dto.amount,
        cashOut: created.cashOut,
        reason: dto.reason,
        invoiceAfter: created.invoice,
      },
      ...ctx(req),
    });
    return created;
  }

  /**
   * Hapus jejak salah input: purge refund + seluruh rantai pembayaran invoice
   * yang sudah ter-refund penuh (payment, kwitansi, mutasi ledger, invoice).
   * Hanya untuk koreksi salah input — uang yang benar-benar masuk/keluar
   * kas tidak boleh dihilangkan jejaknya, makanya diguard ketat di service.
   */
  @Delete('refunds/:id')
  @RequirePermissions(PERMISSION_CODES.REFUND_MANAGE)
  async purge(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.refunds.purgeRefundChain(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'REFUND_CHAIN_PURGED',
      entity: 'Refund',
      entityId: id,
      newData: result as unknown as Record<string, unknown>,
      ...ctx(req),
    });
    return result;
  }

  @Get('ledger')
  @RequirePermissions(PERMISSION_CODES.LEDGER_VIEW)
  ledger(
    @Query('accountId') accountId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.refunds.listLedger({ accountId, from, to });
  }

  /** Rekap cashflow satu rentang tanggal (masuk/keluar/netto per sumber & akun). */
  @Get('ledger/summary')
  @RequirePermissions(PERMISSION_CODES.LEDGER_VIEW)
  ledgerSummary(
    @Query('accountId') accountId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.refunds.ledgerSummary({ accountId, from, to });
  }

  // ===== Tipe pemasukan/pengeluaran transaksi harian =====

  /** Daftar tipe — picker memakai default (aktif saja); ?all=1 untuk manajemen. */
  @Get('transaction-categories')
  @RequirePermissions(PERMISSION_CODES.LEDGER_VIEW)
  listTransactionCategories(
    @Query('direction') direction?: string,
    @Query('all') all?: string,
  ) {
    return this.refunds.listTransactionCategories({
      direction: direction === 'IN' || direction === 'OUT' ? direction : undefined,
      includeInactive: all === '1',
    });
  }

  @Post('transaction-categories')
  @RequirePermissions(PERMISSION_CODES.EXPENSE_MANAGE)
  async createTransactionCategory(
    @Body() dto: CreateTransactionCategoryDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const created = await this.refunds.createTransactionCategory(dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'TRANSACTION_CATEGORY_CREATED',
      entity: 'TransactionCategoryDef',
      entityId: created.id,
      newData: { name: dto.name, direction: dto.direction },
      ...ctx(req),
    });
    return created;
  }

  @Patch('transaction-categories/:id')
  @RequirePermissions(PERMISSION_CODES.EXPENSE_MANAGE)
  async updateTransactionCategory(
    @Param('id') id: string,
    @Body() dto: UpdateTransactionCategoryDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const updated = await this.refunds.updateTransactionCategory(id, dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'TRANSACTION_CATEGORY_UPDATED',
      entity: 'TransactionCategoryDef',
      entityId: id,
      newData: dto as unknown as Record<string, unknown>,
      ...ctx(req),
    });
    return updated;
  }

  @Delete('transaction-categories/:id')
  @RequirePermissions(PERMISSION_CODES.EXPENSE_MANAGE)
  async deleteTransactionCategory(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const result = await this.refunds.deleteTransactionCategory(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'TRANSACTION_CATEGORY_DELETED',
      entity: 'TransactionCategoryDef',
      entityId: id,
      ...ctx(req),
    });
    return result;
  }

  /**
   * Transaksi harian ad-hoc — kas masuk/keluar di luar siklus invoice
   * (mis. melayani tamu, belanja mendadak di luar RAB bulanan).
   */
  @Post('ledger/manual')
  @RequirePermissions(PERMISSION_CODES.EXPENSE_MANAGE)
  async manualEntry(
    @Body() dto: ManualLedgerEntryDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const created = await this.refunds.createManualEntry(dto);
    await this.audit.log({
      actorId: actor.id,
      action: 'LEDGER_MANUAL_CREATED',
      entity: 'LedgerEntry',
      entityId: created.id,
      newData: { direction: dto.direction, amount: dto.amount, accountId: dto.accountId },
      ...ctx(req),
    });
    return created;
  }

  /** Hapus entry MANUAL saja — entry dari invoice/refund/gaji tidak bisa. */
  @Delete('ledger/manual/:id')
  @RequirePermissions(PERMISSION_CODES.EXPENSE_MANAGE)
  async deleteManualEntry(
    @Param('id') id: string,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.refunds.deleteManualEntry(id);
    await this.audit.log({
      actorId: actor.id,
      action: 'LEDGER_MANUAL_DELETED',
      entity: 'LedgerEntry',
      entityId: id,
      ...ctx(req),
    });
    return before;
  }
}
