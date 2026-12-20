"use client";
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { BellRing, Flag, MessageCircle, Undo2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { ComboboxField } from '@/components/shared/combobox-field';
import { CurrencyInput } from '@/components/shared/currency-input';
import { apiFetch, ApiError } from '@/lib/api-client';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { rupiah } from '@/components/phase2a/invoices-manager';
import type { ArInvoice, RefundRow } from '@/lib/phase2c-types';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FilterSheet } from '@/components/shared/filter-sheet';
import { ListPager } from '@/components/shared/list-pager';
import { useSheetDraft } from '@/lib/use-sheet-draft';

function err(e: unknown, fb: string) {
  return e instanceof ApiError ? e.message : fb;
}

function reminderBadge(s: string) {
  if (s === 'SENT') return 'secondary' as const;
  if (s === 'PENDING') return 'outline' as const;
  return 'outline' as const;
}

const DAY_MS = 86400000;
function daysUntil(dueDate: string | null): number | null {
  if (!dueDate) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(dueDate);
  due.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - today.getTime()) / DAY_MS);
}

/** Kelompok urgensi: lewat tempo → jatuh tempo ≤7 hari → belum jatuh tempo. */
function bucketOf(inv: ArInvoice): 'overdue' | 'dueSoon' | 'later' {
  const d = daysUntil(inv.dueDate);
  if (inv.isOverdue || (d !== null && d < 0)) return 'overdue';
  if (d !== null && d <= 7) return 'dueSoon';
  return 'later';
}

const BUCKET_META = {
  overdue: {
    title: 'Lewat jatuh tempo',
    cls: 'border-destructive/40 bg-destructive/5',
  },
  dueSoon: {
    title: 'Jatuh tempo ≤ 7 hari',
    cls: 'border-warning-300 bg-warning-50/60',
  },
  later: { title: 'Belum jatuh tempo', cls: '' },
} as const;

/**
 * Penagihan & Reminder — invoice outstanding yang dikelompokkan menurut
 * urgensi jatuh tempo. Fokus utama: kirim reminder WA ke orang tua.
 */
export function ArManager({ canRefund }: { canRefund: boolean }) {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search);
  const [reminder, setReminder] = useState('');
  const [overdue, setOverdue] = useState(false);
  const [programId, setProgramId] = useState('');
  const [levelId, setLevelId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [studentId, setStudentId] = useState('');
  // Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
  const filterDraft = useSheetDraft(
    { reminder, studentId, programId, levelId, groupId },
    (v) => { setReminder(v.reminder); setStudentId(v.studentId); setProgramId(v.programId); setLevelId(v.levelId); setGroupId(v.groupId); },
  );
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [refundInv, setRefundInv] = useState<ArInvoice | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');

  const listQ = useQuery({
    queryKey: ['ar', debouncedSearch, reminder, overdue, programId, levelId, groupId, studentId],
    queryFn: () => {
      const p = new URLSearchParams();
      if (debouncedSearch) p.set('search', debouncedSearch);
      if (reminder) p.set('reminderStatus', reminder);
      if (overdue) p.set('overdue', '1');
      if (studentId) p.set('studentId', studentId);
      if (programId) p.set('programId', programId);
      if (levelId) p.set('levelId', levelId);
      if (groupId) p.set('groupId', groupId);
      const qs = p.toString();
      return apiFetch<ArInvoice[]>(`/ar${qs ? `?${qs}` : ''}`);
    },
  });

  // Filter/pencarian baru = kembali ke halaman pertama.
  useEffect(() => {
    setPage(0);
  }, [debouncedSearch, reminder, overdue, programId, levelId, groupId, studentId]);

  // Opsi filter — daftar read-only yang sudah ada.
  const stale = { staleTime: 5 * 60 * 1000, retry: 1 };
  const programsQ = useQuery({
    queryKey: ['ar-opt-programs'],
    queryFn: () =>
      apiFetch<{ id: string; name: string; levels: { id: string; name: string }[] }[]>(
        '/programs/options',
      ),
    ...stale,
  });
  const groupsQ = useQuery({
    queryKey: ['ar-opt-groups'],
    queryFn: () =>
      apiFetch<{ id: string; name: string; code: string | null; programId: string; levelId: string | null }[]>(
        '/groups',
      ),
    ...stale,
  });
  const studentsQ = useQuery({
    queryKey: ['ar-opt-students'],
    queryFn: () =>
      apiFetch<{ id: string; user: { name: string } }[]>('/students'),
    ...stale,
  });
  const levelOpts =
    (filterDraft.values.programId
      ? programsQ.data?.find((p) => p.id === filterDraft.values.programId)?.levels
      : programsQ.data?.flatMap((p) => p.levels)) ?? [];
  const groupOpts = (groupsQ.data ?? []).filter(
    (g) =>
      (!filterDraft.values.programId || g.programId === filterDraft.values.programId) &&
      (!filterDraft.values.levelId || g.levelId === filterDraft.values.levelId),
  );

  const remindM = useMutation({
    mutationFn: (args: { id: string; status: 'NONE' | 'PENDING' | 'SENT' }) =>
      apiFetch<ArInvoice>(`/ar/${args.id}/reminder`, { method: 'PATCH', body: { status: args.status } }),
    onSuccess: () => {
      toast.success('Status reminder diperbarui.');
      qc.invalidateQueries({ queryKey: ['ar'] });
    },
    onError: (e) => toast.error(err(e, 'Gagal mengubah reminder.')),
  });

  const sendRemindM = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ sent: number; skipped: number }>(`/ar/${id}/send-reminder`, { method: 'POST' }),
    onSuccess: (r) => {
      toast.success(
        `Pengingat WA masuk antrean untuk ${r.sent} orang tua${r.skipped ? ` (${r.skipped} tanpa nomor WA)` : ''}.`,
      );
      qc.invalidateQueries({ queryKey: ['ar'] });
    },
    onError: (e) => toast.error(err(e, 'Gagal mengirim pengingat WA.')),
  });

  // Reminder jatuh tempo massal — semua invoice outstanding yang jatuh tempo
  // ≤7 hari (termasuk lewat tempo) dikirimi WA ke ortu masing-masing.
  const sendDueM = useMutation({
    mutationFn: () =>
      apiFetch<{ invoices: number; sent: number; failed: number }>('/ar/send-due-reminders?days=7', { method: 'POST' }),
    onSuccess: (r) => {
      if (r.invoices === 0) {
        toast.info('Tidak ada tagihan yang jatuh tempo dalam 7 hari.');
      } else {
        toast.success(`Reminder jatuh tempo dikirim untuk ${r.sent}/${r.invoices} invoice${r.failed ? ` (${r.failed} gagal)` : ''}.`);
      }
      qc.invalidateQueries({ queryKey: ['ar'] });
    },
    onError: (e) => toast.error(err(e, 'Gagal mengirim reminder massal.')),
  });

  const refundM = useMutation({
    mutationFn: () =>
      apiFetch<RefundRow>('/refunds', {
        method: 'POST',
        body: { invoiceId: refundInv!.id, amount: Number(amount), reason },
      }),
    onSuccess: (r) => {
      toast.success(`Refund ${r.number} tercatat.`);
      setRefundInv(null);
      setAmount('');
      setReason('');
      qc.invalidateQueries({ queryKey: ['ar'] });
      qc.invalidateQueries({ queryKey: ['ledger'] });
      qc.invalidateQueries({ queryKey: ['invoices'] });
    },
    onError: (e) => toast.error(err(e, 'Gagal memproses refund.')),
  });

  function dueLabel(inv: ArInvoice, d: number | null) {
    if (d === null) return '—';
    const dateStr = new Date(inv.dueDate!).toLocaleDateString('id-ID');
    if (d < 0) return `${dateStr} · lewat ${Math.abs(d)} hari`;
    if (d === 0) return `${dateStr} · hari ini`;
    return `${dateStr} · ${d} hari lagi`;
  }

  function renderRow(inv: ArInvoice) {
    const d = daysUntil(inv.dueDate);
    const enr = inv.enrollmentLink ?? inv.enrollment;
    const program = enr
      ? [enr.program?.name, enr.level?.name, enr.group?.name].filter(Boolean).join(' · ')
      : (inv.package?.name ?? '—');
    const parent = (inv.student.parentStudents ?? []).map((p) => p.parent?.user?.name).join(', ') || '—';
    return (
      <tr key={inv.id} className="border-b last:border-0">
        <td className="px-3 py-2 align-top font-medium whitespace-nowrap">{inv.number}</td>
        <td className="px-3 py-2 align-top whitespace-nowrap">{inv.student?.user?.name}</td>
        <td className="px-3 py-2 align-top text-muted-foreground whitespace-nowrap">{parent}</td>
        <td className="max-w-52 px-3 py-2 align-top text-muted-foreground">
          <p className="truncate" title={program}>{program}</p>
        </td>
        <td className="px-3 py-2 align-top whitespace-nowrap">
          <span className={d !== null && d < 0 ? 'font-medium text-destructive' : ''}>{dueLabel(inv, d)}</span>
        </td>
        <td className="px-3 py-2 align-top text-right font-medium tabular-nums whitespace-nowrap">
          {rupiah(inv.outstanding)}
          <p className="text-xs font-normal text-muted-foreground">dari {rupiah(inv.totalAmount)}</p>
        </td>
        <td className="px-3 py-2 align-top whitespace-nowrap">
          <Badge variant={reminderBadge(inv.reminderStatus)}>{inv.reminderStatus}</Badge>
          {inv.remindedAt ? (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {new Date(inv.remindedAt).toLocaleDateString('id-ID')}
            </p>
          ) : null}
        </td>
        <td className="px-3 py-2 align-top whitespace-nowrap text-right">
          <span className="inline-flex items-center justify-end gap-0.5">
            <Button
              size="icon-sm"
              variant="default"
              aria-label={`Kirim reminder WhatsApp untuk ${inv.number}`}
              title="Kirim reminder WhatsApp"
              disabled={sendRemindM.isPending}
              onClick={() => sendRemindM.mutate(inv.id)}
            >
              <MessageCircle className="size-4" />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Tandai ${inv.number} perlu ditagih`}
              title="Tandai perlu ditagih"
              disabled={remindM.isPending}
              onClick={() => remindM.mutate({ id: inv.id, status: 'PENDING' })}
            >
              <Flag className="size-4 text-warning-600" />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Tandai ${inv.number} sudah diingatkan`}
              title="Tandai sudah diingatkan"
              disabled={remindM.isPending}
              onClick={() => remindM.mutate({ id: inv.id, status: 'SENT' })}
            >
              <BellRing className="size-4 text-primary" />
            </Button>
            {canRefund ? (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Refund ${inv.number}`}
                title="Refund — kembalikan uang yang sudah dibayar"
                onClick={() => { setRefundInv(inv); setAmount(String(Math.round(inv.outstanding))); setReason(''); }}
              >
                <Undo2 className="size-4 text-muted-foreground" />
              </Button>
            ) : null}
          </span>
        </td>
      </tr>
    );
  }

  // Daftar diurutkan menurut urgensi (overdue → ≤7 hari → nanti) lalu diiris
  // per halaman — bucket digroup dari irisan halaman aktif, jadi tampilan
  // tetap terbatas berapa pun jumlah datanya.
  const rank = { overdue: 0, dueSoon: 1, later: 2 } as const;
  const allInv = listQ.data ?? [];
  const ordered = [...allInv].sort((a, b) => rank[bucketOf(a)] - rank[bucketOf(b)]);
  const pageCount = Math.max(1, Math.ceil(ordered.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const pageSlice = ordered.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const groups = (['overdue', 'dueSoon', 'later'] as const).map((b) => ({
    key: b,
    meta: BUCKET_META[b],
    items: pageSlice.filter((inv) => bucketOf(inv) === b),
    totalCount: allInv.filter((inv) => bucketOf(inv) === b).length,
  }));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Penagihan &amp; Reminder</h1>
          <p className="text-sm text-muted-foreground">
            Tagihan yang belum lunas — kirim reminder WhatsApp ke orang tua yang
            sudah jatuh tempo atau sebentar lagi jatuh tempo.
          </p>
        </div>
        {canRefund ? (
          <Button onClick={() => sendDueM.mutate()} disabled={sendDueM.isPending}>
            <MessageCircle className="size-4" />
            {sendDueM.isPending ? 'Mengirim...' : 'Kirim Semua Reminder Jatuh Tempo'}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="destructive">Lewat tempo: {groups[0].totalCount}</Badge>
        <Badge variant="warning">≤7 hari lagi: {groups[1].totalCount}</Badge>
        <Badge variant="outline">Total outstanding: {listQ.data?.length ?? 0}</Badge>
      </div>

      <div className="flex flex-wrap gap-2">
        <Input placeholder="Cari nomor / nama siswa" value={search} onChange={(e) => setSearch(e.target.value)} className="max-w-xs" />
        <FilterSheet
          title="Filter Piutang"
          activeCount={[reminder, studentId, programId, levelId, groupId].filter(Boolean).length}
          chips={[
            ...(reminder ? [{ label: `Reminder: ${reminder === 'NONE' ? 'Belum dikirim' : reminder === 'SENT' ? 'Sudah dikirim' : 'PENDING'}`, onRemove: () => setReminder('') }] : []),
            ...(studentId ? [{ label: `Siswa: ${(studentsQ.data ?? []).find((x) => x.id === studentId)?.user.name ?? 'terpilih'}`, onRemove: () => setStudentId('') }] : []),
            ...(programId ? [{ label: `Program: ${(programsQ.data ?? []).find((x) => x.id === programId)?.name ?? 'terpilih'}`, onRemove: () => { setProgramId(''); setLevelId(''); setGroupId(''); } }] : []),
            ...(levelId ? [{ label: `Jenjang: ${levelOpts.find((x) => x.id === levelId)?.name ?? 'terpilih'}`, onRemove: () => { setLevelId(''); setGroupId(''); } }] : []),
            ...(groupId ? [{ label: `Kelompok: ${groupOpts.find((x) => x.id === groupId)?.name ?? 'terpilih'}`, onRemove: () => setGroupId('') }] : []),
          ]}
          onReset={() => { filterDraft.reset(); setReminder(''); setStudentId(''); setProgramId(''); setLevelId(''); setGroupId(''); }}
          onApply={filterDraft.apply}
        >
          <ComboboxField
            id="ar-reminder-filter"
            label="Status Reminder"
            value={filterDraft.values.reminder}
            onChange={(v) => filterDraft.set('reminder', v)}
            options={[
              { value: 'NONE', label: 'Belum dikirim' },
              { value: 'PENDING', label: 'PENDING' },
              { value: 'SENT', label: 'Sudah dikirim' },
            ]}
            placeholder="Semua reminder"
          />
          <ComboboxField
            id="ar-student-filter"
            label="Siswa"
            value={filterDraft.values.studentId}
            onChange={(v) => filterDraft.set('studentId', v)}
            options={(studentsQ.data ?? []).map((s) => ({ value: s.id, label: s.user.name }))}
            placeholder="Semua siswa"
          />
          <ComboboxField
            id="ar-program-filter"
            label="Program"
            value={filterDraft.values.programId}
            onChange={(v) => filterDraft.setMany({ programId: v, levelId: '', groupId: '' })}
            options={(programsQ.data ?? []).map((p) => ({ value: p.id, label: p.name }))}
            placeholder="Semua program"
          />
          <ComboboxField
            id="ar-level-filter"
            label="Jenjang"
            value={filterDraft.values.levelId}
            onChange={(v) => filterDraft.setMany({ levelId: v, groupId: '' })}
            options={levelOpts.map((l) => ({ value: l.id, label: l.name }))}
            placeholder="Semua jenjang"
          />
          <ComboboxField
            id="ar-group-filter"
            label="Kelompok"
            value={filterDraft.values.groupId}
            onChange={(v) => filterDraft.set('groupId', v)}
            options={groupOpts.map((g) => ({ value: g.id, label: g.code ? `${g.code} — ${g.name}` : g.name }))}
            placeholder="Semua kelompok"
          />
        </FilterSheet><label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} />
          Jatuh tempo saja
        </label>
      </div>

      {listQ.isLoading ? <Skeleton className="h-24 w-full" /> : null}
      {listQ.isError ? <p className="text-sm text-destructive">Gagal memuat piutang.</p> : null}
      {!listQ.isLoading && listQ.data?.length === 0 ? (
        <p className="text-sm text-muted-foreground">Tidak ada tagihan outstanding — semua lunas.</p>
      ) : null}

      {groups.map((g) =>
        g.items.length > 0 ? (
          <section key={g.key} className={`flex flex-col gap-2 ${g.meta.cls ? `rounded-lg border p-3 ${g.meta.cls}` : ''}`}>
            <h2 className="text-sm font-semibold">
              {g.meta.title}
              <span className="ml-2 font-normal text-muted-foreground">({g.totalCount})</span>
            </h2>
            <div className="overflow-x-auto rounded-md border bg-background">
              <table className="w-full min-w-[960px] text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Invoice</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Siswa</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Orang Tua</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Program</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Jatuh Tempo</th>
                    <th className="px-3 py-2 text-right font-medium whitespace-nowrap">Sisa</th>
                    <th className="px-3 py-2 text-left font-medium whitespace-nowrap">Reminder</th>
                    <th className="px-3 py-2 text-left font-medium"></th>
                  </tr>
                </thead>
                <tbody>{g.items.map(renderRow)}</tbody>
              </table>
            </div>
          </section>
        ) : null,
      )}

      <ListPager
        page={safePage}
        pageCount={pageCount}
        total={ordered.length}
        shown={pageSize}
        onPageChange={setPage}
        pageSize={pageSize}
        onPageSizeChange={(sz) => { setPageSize(sz); setPage(0); }}
      />

      <Dialog open={refundInv !== null} onOpenChange={(o) => { if (!o) setRefundInv(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Refund {refundInv?.number}</DialogTitle>
            <DialogDescription>
              Partial/full: mengurangi tagihan (outstanding). Jika melebihi sisa unpaid, selisih di-cash-out dari Kas.
              Alasan wajib. Tidak bisa dihapus.
            </DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); refundM.mutate(); }}>
            <p className="text-sm text-muted-foreground">
              Outstanding {refundInv ? rupiah(refundInv.outstanding) : '—'} · Dibayar {refundInv ? rupiah(refundInv.amountPaid) : '—'}
            </p>
            <CurrencyInput
              id="rf-amount"
              label="Nominal"
              required
              value={amount}
              onChange={setAmount}
            />
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="rf-reason">Alasan</Label>
              <Input id="rf-reason" required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Mis. siswa berhenti, sisa sesi dikembalikan" />
            </div>
            <DialogFooter>
              <Button type="submit" disabled={refundM.isPending}>{refundM.isPending ? 'Memproses...' : 'Simpan refund'}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
