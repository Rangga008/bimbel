"use client";
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, History, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { ListPager } from '@/components/shared/list-pager';
import { ComboboxField } from '@/components/shared/combobox-field';
import { apiFetch } from '@/lib/api-client';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { PaymentsEmpty, PaymentsTable, VerifyDialog, usePaymentsList } from '@/components/phase2b/payment-shared';
import { FilterSheet } from '@/components/shared/filter-sheet';
import { useSheetDraft } from '@/lib/use-sheet-draft';

/** Bulan ini, format input[type=month] → YYYY-MM. */
function defaultMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function monthRange(month: string) {
  // month = "YYYY-MM" → { from: awal bulan, to: akhir bulan }
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return {};
  return { from: `${month}-01`, to: `${month}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
}

interface GroupLite { id: string; name: string; level?: { id: string; name: string } | null }
interface Opts {
  students: { id: string; user: { name: string } }[];
  groups: GroupLite[];
  levels: { id: string; name: string }[];
}
interface SharedFilters {
  channel: string;
  studentId: string;
  groupId: string;
  levelId: string;
}

const SEL = 'h-9 rounded-md border border-input bg-background px-3 text-sm';

/**
 * Filter bersama antrean & riwayat bukti. Sinkron:
 * - pilih jenjang → opsi kelompok dibatasi kelompok jenjang itu;
 * - pilih kelompok → jenjang otomatis terisi jenjang kelompoknya;
 * - pilih kelompok → opsi siswa dibatasi anggota kelompok (dari detail grup).
 */
function FilterSelects({
  f,
  set,
  o,
  memberIds,
  removeChip,
  onApply,
}: {
  f: SharedFilters;
  set: (k: keyof SharedFilters, v: string) => void;
  o: Opts;
  /** ID anggota kelompok terpilih — bila ada, opsi siswa dibatasi. */
  memberIds: Set<string> | null;
  /** Chip di luar sheet menulis state terapan langsung (bukan draft). */
  removeChip?: (k: keyof SharedFilters) => void;
  /** Diteruskan ke FilterSheet — draft diterapkan saat sheet ditutup. */
  onApply?: () => void;
}) {
  const groupOptions = f.levelId ? o.groups.filter((g) => g.level?.id === f.levelId) : o.groups;
  const studentOptions = memberIds ? o.students.filter((s) => memberIds.has(s.id)) : o.students;
  return (
    <FilterSheet
      title="Filter Pembayaran"
      activeCount={[f.levelId, f.groupId, f.studentId, f.channel].filter(Boolean).length}
      chips={[
        ...(f.levelId ? [{ label: `Jenjang: ${o.levels.find((x) => x.id === f.levelId)?.name ?? 'terpilih'}`, onRemove: () => (removeChip ? removeChip('levelId') : set('levelId', '')) }] : []),
        ...(f.groupId ? [{ label: `Kelompok: ${o.groups.find((x) => x.id === f.groupId)?.name ?? 'terpilih'}`, onRemove: () => (removeChip ? removeChip('groupId') : set('groupId', '')) }] : []),
        ...(f.studentId ? [{ label: `Siswa: ${o.students.find((x) => x.id === f.studentId)?.user.name ?? 'terpilih'}`, onRemove: () => (removeChip ? removeChip('studentId') : set('studentId', '')) }] : []),
        ...(f.channel ? [{ label: `Channel ${f.channel}`, onRemove: () => (removeChip ? removeChip('channel') : set('channel', '')) }] : []),
      ]}
      onReset={() => {
        // Reset berlaku langsung (di luar sheet) — menulis state terapan.
        if (removeChip) {
          removeChip('levelId'); removeChip('groupId'); removeChip('studentId'); removeChip('channel');
        } else {
          set('levelId', ''); set('groupId', ''); set('studentId', ''); set('channel', '');
        }
      }}
      onApply={onApply}
    >
      <ComboboxField
        id="proof-level-filter"
        label="Jenjang"
        value={f.levelId}
        onChange={(v) => set('levelId', v)}
        options={o.levels.map((l) => ({ value: l.id, label: l.name }))}
        placeholder="Semua jenjang"
      />
      <ComboboxField
        id="proof-group-filter"
        label="Kelompok"
        value={f.groupId}
        onChange={(v) => set('groupId', v)}
        options={groupOptions.map((g) => ({ value: g.id, label: g.name }))}
        placeholder="Semua kelompok"
      />
      <ComboboxField
        id="proof-student-filter"
        label="Siswa"
        value={f.studentId}
        onChange={(v) => set('studentId', v)}
        options={studentOptions.map((s) => ({ value: s.id, label: s.user.name }))}
        placeholder={memberIds ? 'Semua anggota kelompok' : 'Semua siswa'}
      />
      <ComboboxField
        id="proof-channel-filter"
        label="Channel"
        value={f.channel}
        onChange={(v) => set('channel', v)}
        options={[
          { value: 'MANUAL', label: 'MANUAL' },
          { value: 'GATEWAY', label: 'GATEWAY' },
          { value: 'CASH', label: 'CASH' },
        ]}
        placeholder="Semua channel"
      />
    </FilterSheet>
  );
}

/** Tampilan lanjutan: riwayat pembayaran per bulan + filter + pager. */
function ProofsHistory({
  o,
  filters,
  setFilter,
  memberIds,
  onBack,
  draftFilters,
  setDraft,
  removeChip,
  onApply,
}: {
  o: Opts;
  filters: SharedFilters;
  setFilter: (k: keyof SharedFilters, v: string) => void;
  memberIds: Set<string> | null;
  onBack: () => void;
  /** Nilai draft untuk kontrol di dalam sheet — query tetap memakai `filters` terapan. */
  draftFilters: SharedFilters;
  setDraft: (k: keyof SharedFilters, v: string) => void;
  removeChip: (k: keyof SharedFilters) => void;
  onApply: () => void;
}) {
  const [histMonth, setHistMonth] = useState(defaultMonth);
  const [histStatus, setHistStatus] = useState('');
  const [histSearch, setHistSearch] = useState('');
  const debouncedSearch = useDebouncedValue(histSearch);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const histQ = usePaymentsList({
    status: histStatus,
    search: debouncedSearch || undefined,
    ...filters,
    ...monthRange(histMonth),
  });
  const rows = histQ.data ?? [];
  const pageCount = Math.ceil(rows.length / pageSize);
  const paged = rows.slice(page * pageSize, (page + 1) * pageSize);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Riwayat Bukti Pembayaran</h1>
          <p className="text-sm text-muted-foreground">
            {histQ.data ? `${rows.length} pembayaran` : 'Memuat…'} — pilih bulan & filter di bawah.
          </p>
        </div>
        <Button variant="outline" onClick={onBack}>
          <ArrowLeft className="size-4" /> Kembali ke Antrean
        </Button>
      </div>

      <div className="flex flex-wrap gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-9 w-56"
            placeholder="Cari nama / nomor…"
            value={histSearch}
            onChange={(e) => { setHistSearch(e.target.value); setPage(0); }}
          />
        </div>
        <input
          type="month"
          className={SEL}
          value={histMonth}
          onChange={(e) => { setHistMonth(e.target.value); setPage(0); }}
          aria-label="Bulan riwayat"
        />
        <div className="w-full sm:w-44">
          <ComboboxField
            id="proof-history-status"
            value={histStatus}
            onChange={(v) => { setHistStatus(v); setPage(0); }}
            options={[
              { value: 'VERIFIED', label: 'Terverifikasi' },
              { value: 'REJECTED', label: 'Ditolak' },
              { value: 'PENDING', label: 'Pending' },
            ]}
            placeholder="Semua status"
          />
        </div>
        <FilterSelects f={draftFilters} set={(k, v) => setDraft(k, v)} removeChip={(k) => { removeChip(k); setPage(0); }} onApply={() => { onApply(); setPage(0); }} o={o} memberIds={memberIds} />
      </div>

      {histQ.isLoading ? <Skeleton className="h-32 w-full" /> : null}
      {paged.length > 0 ? (
        <PaymentsTable items={paged} canVerify={false} onVerify={() => undefined} />
      ) : null}
      {!histQ.isLoading && rows.length === 0 ? (
        <Card><CardContent className="py-8 text-center text-sm text-muted-foreground">Tidak ada pembayaran pada bulan/filter ini.</CardContent></Card>
      ) : null}
      <ListPager
        page={page}
        pageCount={pageCount}
        total={rows.length}
        shown={pageSize}
        onPageChange={setPage}
        pageSize={pageSize}
        onPageSizeChange={(s) => { setPageSize(s); setPage(0); }}
      />
    </div>
  );
}

/**
 * Fase 2b — Halaman "Bukti" (Admin Finance).
 * Tampilan utama: antrean PENDING saja. Riwayat dibuka sebagai tampilan
 * lanjutan (filter per bulan + status/channel/siswa/kelompok + pager).
 */
export function ProofsManager({ canVerify = true }: { canVerify?: boolean }) {
  const [view, setView] = useState<'queue' | 'history'>('queue');
  const [channel, setChannel] = useState('');
  const [studentId, setStudentId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [levelId, setLevelId] = useState('');
  const [verifyId, setVerifyId] = useState<string | null>(null);

  const studentsQ = useQuery({
    queryKey: ['students-lite'],
    queryFn: () => apiFetch<{ id: string; user: { name: string } }[]>('/students'),
  });
  const groupsQ = useQuery({
    queryKey: ['groups-lite'],
    queryFn: () => apiFetch<GroupLite[]>('/groups'),
  });
  const levelsQ = useQuery({
    queryKey: ['levels-lite'],
    queryFn: () => apiFetch<{ id: string; name: string }[]>('/levels'),
  });
  // Detail kelompok dipakai untuk membatasi opsi siswa ke anggota kelompok.
  // Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
  const filterDraft = useSheetDraft(
    { channel, studentId, groupId, levelId },
    (v) => { setChannel(v.channel); setStudentId(v.studentId); setGroupId(v.groupId); setLevelId(v.levelId); },
  );

  const draftGroupId = filterDraft.values.groupId;
  const groupDetailQ = useQuery({
    queryKey: ['group-detail', draftGroupId],
    queryFn: () =>
      apiFetch<{ members: { student: { id: string; user: { name: string } } }[] }>(`/groups/${draftGroupId}`),
    enabled: !!draftGroupId,
  });
  const memberIds = draftGroupId
    ? new Set((groupDetailQ.data?.members ?? []).map((m) => m.student.id))
    : null;

  const filters: SharedFilters = { channel, studentId, groupId, levelId };
  const setFilter = (k: keyof SharedFilters, v: string) => {
    if (k === 'channel') setChannel(v);
    else if (k === 'studentId') setStudentId(v);
    else if (k === 'levelId') {
      setLevelId(v);
      // Jenjang berubah → reset kelompok bila kelompok terpilih bukan
      // kelompok jenjang tersebut.
      if (v && groupId) {
        const g = (groupsQ.data ?? []).find((x) => x.id === groupId);
        if (g && g.level?.id !== v) setGroupId('');
      }
    } else {
      setGroupId(v);
      // Kelompok berubah → jenjang ikut sinkron + reset pilihan siswa.
      if (v) {
        const g = (groupsQ.data ?? []).find((x) => x.id === v);
        if (g?.level?.id) setLevelId(g.level.id);
      }
      setStudentId('');
    }
  };
  // Setter draft — cascade yang sama seperti setFilter, tetapi menulis draft
  // dan membaca nilai draft terkini (bukan state terapan).
  const setDraftFilter = (k: keyof SharedFilters, v: string) => {
    if (k === 'channel' || k === 'studentId') {
      filterDraft.set(k, v);
      return;
    }
    if (k === 'levelId') {
      const curGroup = (groupsQ.data ?? []).find((x) => x.id === filterDraft.values.groupId);
      if (v && filterDraft.values.groupId && curGroup && curGroup.level?.id !== v) {
        filterDraft.setMany({ levelId: v, groupId: '' });
      } else {
        filterDraft.set('levelId', v);
      }
      return;
    }
    // groupId — jenjang ikut sinkron + siswa direset, seperti setFilter.
    const g = (groupsQ.data ?? []).find((x) => x.id === v);
    filterDraft.setMany({
      groupId: v,
      levelId: v && g?.level?.id ? g.level.id : filterDraft.values.levelId,
      studentId: '',
    });
  };

  const opts: Opts = {
    students: studentsQ.data ?? [],
    groups: groupsQ.data ?? [],
    levels: levelsQ.data ?? [],
  };
  const queueQ = usePaymentsList({ status: 'PENDING', ...filters });

  if (view === 'history') {
    return (
      <ProofsHistory
        o={opts}
        filters={filters}
        setFilter={setFilter}
        memberIds={memberIds}
        onBack={() => setView('queue')}
        draftFilters={filterDraft.values}
        setDraft={setDraftFilter}
        removeChip={(k) => setFilter(k, '')}
        onApply={filterDraft.apply}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Bukti Pembayaran</h1>
          <p className="text-sm text-muted-foreground">Antrean bukti yang menunggu verifikasi.</p>
        </div>
        <Button variant="outline" onClick={() => setView('history')}>
          <History className="size-4" /> Riwayat Verifikasi
        </Button>
      </div>

      <div className="flex flex-wrap gap-2"><FilterSelects f={filterDraft.values} set={setDraftFilter} removeChip={(k) => setFilter(k, '')} onApply={filterDraft.apply} o={opts} memberIds={memberIds} /></div>

      <h2 className="text-lg font-medium">Menunggu verifikasi ({queueQ.data?.length ?? '…'})</h2>
      <PaymentsEmpty isLoading={queueQ.isLoading} isError={queueQ.isError} count={queueQ.data?.length} />
      {(queueQ.data?.length ?? 0) > 0 ? (
        <PaymentsTable items={queueQ.data ?? []} canVerify={canVerify} onVerify={setVerifyId} />
      ) : null}
      <p className="text-xs text-muted-foreground">Kolom Aksi di tiap baris: setujui (terbit kwitansi) atau tolak dengan alasan.</p>

      <VerifyDialog verifyId={verifyId} onClose={() => setVerifyId(null)} />
    </div>
  );
}

export function useMeInvoices(childId: string) {
  return useQuery({
    queryKey: ['me-invoices', childId],
    queryFn: () => apiFetch<ChildInvoiceRow[]>(`/me/invoices${childId ? `?studentId=${childId}` : ''}`),
  });
}

export interface ChildInvoiceRow {
  id: string;
  number: string;
  totalAmount: string | number;
  amountPaid: string | number;
  dueDate?: string | null;
  student: { id: string; user: { name: string } };
  package?: { name: string } | null;
  enrollmentLink?: {
    program: { name: string } | null;
    level: { name: string } | null;
    group: { name: string } | null;
  } | null;
  enrollment?: {
    program: { name: string } | null;
    level: { name: string } | null;
    group: { name: string } | null;
  } | null;
  items: Array<{ description: string }>;
}

export function sisaInv(inv: ChildInvoiceRow) {
  return Number(inv.totalAmount) - Number(inv.amountPaid);
}
