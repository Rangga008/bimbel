"use client";

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Plus, Search } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { CurrencyInput } from '@/components/shared/currency-input';
import { ComboboxField } from '@/components/shared/combobox-field';
import { apiFetch, ApiError } from '@/lib/api-client';
import type { LevelItem, MasterItem, ProgramItem } from '@/lib/phase1a-types';
import { Phase1aSelectField } from '@/components/phase1a/phase1a-form-dialog';
import { FilterSheet } from '@/components/shared/filter-sheet';
import { useSheetDraft } from '@/lib/use-sheet-draft';

function err(e: unknown, fb: string) {
  return e instanceof ApiError ? e.message : fb;
}

interface LevelFormState {
  programId: string;
  name: string;
  sortOrder: string;
  isActive: boolean;
  gradeLevelId: string;
  subjectId: string;
  price: string;
  priceUnit: string;
  subjectIds: string;
}

const EMPTY_FORM: LevelFormState = {
  programId: '',
  name: '',
  sortOrder: '0',
  isActive: true,
  gradeLevelId: '',
  subjectId: '',
  price: '',
  priceUnit: 'MONTH',
  subjectIds: '',
};

const PRICE_UNIT_OPTIONS = [
  { value: 'MONTH', label: 'Per bulan' },
  { value: 'SESSION', label: 'Per pertemuan' },
  { value: 'YEAR', label: 'Per tahun ajaran' },
];

/**
 * Halaman "Level" — tampilan lintas program dari semua Level (flat + searchable),
 * pelengkap dari alur Program -> Level bertingkat di halaman "Program".
 * CRUD lewat endpoint yang sama (`/levels`).
 */
export function LevelsManager({ canManage }: { canManage: boolean }) {
  const qc = useQueryClient();
  const [programFilter, setProgramFilter] = useState('');
  const [gradeFilter, setGradeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  // Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
  const filterDraft = useSheetDraft(
    { programFilter, gradeFilter, statusFilter },
    (v) => { setProgramFilter(v.programFilter); setGradeFilter(v.gradeFilter); setStatusFilter(v.statusFilter); },
  );
  const [search, setSearch] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingLevel, setEditingLevel] = useState<LevelItem | null>(null);
  const [form, setForm] = useState<LevelFormState>(EMPTY_FORM);

  const levelsQ = useQuery({
    queryKey: ['levels', programFilter],
    queryFn: () => apiFetch<LevelItem[]>(`/levels${programFilter ? `?programId=${programFilter}` : ''}`),
  });

  const programsQ = useQuery({
    queryKey: ['programs-lite'],
    queryFn: () => apiFetch<ProgramItem[]>('/programs'),
  });

  const subjectsQ = useQuery({
    queryKey: ['master-subjects'],
    queryFn: () => apiFetch<MasterItem[]>('/master/subjects'),
  });
  const gradeLevelsQ = useQuery({
    queryKey: ['master-grade-levels'],
    queryFn: () => apiFetch<MasterItem[]>('/master/grade-levels'),
  });

  const saveM = useMutation({
    mutationFn: () => {
      if (editingLevel) {
        return apiFetch(`/levels/${editingLevel.id}`, {
          method: 'PATCH',
          body: {
            name: form.name || undefined,
            gradeLevelId:
              form.gradeLevelId === '__none__' ? null : form.gradeLevelId || undefined,
            subjectId:
              form.subjectId === '__none__' ? null : form.subjectId || undefined,
            sortOrder: form.sortOrder === '' ? undefined : Number(form.sortOrder),
            price: form.price === '' ? null : Number(form.price),
            priceUnit: form.priceUnit === '__none__' ? null : form.priceUnit || undefined,
            subjectIds: form.subjectIds.split(',').filter(Boolean),
            isActive: form.isActive,
          },
        });
      }
      return apiFetch('/levels', {
        method: 'POST',
        body: {
          programId: form.programId,
          gradeLevelId: form.gradeLevelId || undefined,
          subjectId: form.subjectId || undefined,
          name: form.name || undefined,
          price: form.price === '' ? undefined : Number(form.price),
          priceUnit: form.priceUnit === '__none__' ? undefined : form.priceUnit || undefined,
          subjectIds: form.subjectIds.split(',').filter(Boolean),
          sortOrder: form.sortOrder === '' ? undefined : Number(form.sortOrder),
        },
      });
    },
    onSuccess: () => {
      toast.success(editingLevel ? 'Level diperbarui.' : 'Level dibuat.');
      closeDialog();
      qc.invalidateQueries({ queryKey: ['levels'] });
      qc.invalidateQueries({ queryKey: ['levels-lite'] });
    },
    onError: (e) => toast.error(err(e, editingLevel ? 'Gagal memperbarui level.' : 'Gagal membuat level.')),
  });

  const closeDialog = () => {
    setDialogOpen(false);
    setEditingLevel(null);
    setForm(EMPTY_FORM);
  };

  const openCreate = () => {
    setEditingLevel(null);
    setForm({ ...EMPTY_FORM, programId: programFilter });
    setDialogOpen(true);
  };

  const openEdit = (level: LevelItem) => {
    setEditingLevel(level);
    setForm({
      programId: level.programId,
      name: level.name,
      sortOrder: String(level.sortOrder ?? 0),
      isActive: level.isActive,
      gradeLevelId: level.gradeLevelId ?? '__none__',
      subjectId: level.subjectId ?? '__none__',
      price: level.price === null || level.price === undefined ? '' : String(level.price),
      priceUnit: level.priceUnit ?? 'MONTH',
      subjectIds: (level.levelSubjects ?? []).map((ls) => ls.subjectId).join(','),
    });
    setDialogOpen(true);
  };

  const levels = levelsQ.data ?? [];
  const q = search.trim().toLowerCase();
  const filteredLevels = levels.filter((l) => {
    if (gradeFilter && l.gradeLevelId !== gradeFilter) return false;
    if (statusFilter === 'aktif' && !l.isActive) return false;
    if (statusFilter === 'nonaktif' && l.isActive) return false;
    if (!q) return true;
    return (
      l.name.toLowerCase().includes(q) ||
      (l.program?.name ?? '').toLowerCase().includes(q) ||
      (l.gradeLevel?.name ?? '').toLowerCase().includes(q) ||
      (l.subject?.name ?? l.program?.subject?.name ?? '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Level</h1>
        <p className="text-sm text-muted-foreground">
          Daftar semua Jenjang lintas Program — kelola dari halaman ini atau dari detail &quot;Program&quot;.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <FilterSheet
          title="Filter Level"
          activeCount={[programFilter, gradeFilter, statusFilter].filter(Boolean).length}
          chips={[
            ...(programFilter
              ? [{ label: `Program: ${programsQ.data?.find((x) => x.id === programFilter)?.name ?? 'terpilih'}`, onRemove: () => setProgramFilter('') }]
              : []),
            ...(gradeFilter
              ? [{ label: `Kelas: ${gradeLevelsQ.data?.find((x) => x.id === gradeFilter)?.code ?? 'terpilih'}`, onRemove: () => setGradeFilter('') }]
              : []),
            ...(statusFilter
              ? [{ label: statusFilter === 'aktif' ? 'Aktif' : 'Non-aktif', onRemove: () => setStatusFilter('') }]
              : []),
          ]}
          onReset={() => { filterDraft.reset(); setProgramFilter(''); setGradeFilter(''); setStatusFilter(''); }}
          onApply={filterDraft.apply}
        >
          <ComboboxField
            id="lvl-program-filter"
            label="Program"
            value={filterDraft.values.programFilter}
            onChange={(v) => filterDraft.set('programFilter', v)}
            options={programsQ.data?.map((p) => ({ value: p.id, label: p.name })) || []}
            placeholder="Semua program"
          />
          <ComboboxField
            id="lvl-grade-filter"
            label="Level Kelas"
            value={filterDraft.values.gradeFilter}
            onChange={(v) => filterDraft.set('gradeFilter', v)}
            options={(gradeLevelsQ.data ?? []).map((g) => ({ value: g.id, label: `${g.code} — ${g.name}` }))}
            placeholder="Semua level kelas"
          />
          <Phase1aSelectField
            id="lvl-status-filter"
            label="Status"
            value={filterDraft.values.statusFilter}
            onChange={(v) => filterDraft.set('statusFilter', v)}
            options={[
              { value: 'aktif', label: 'Aktif' },
              { value: 'nonaktif', label: 'Non-aktif' },
            ]}
            placeholder="Semua status"
          />
        </FilterSheet>
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            id="lvl-search"
            placeholder="Cari nama level/program/mapel..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        {canManage && (
          <Button className="w-full sm:w-auto" onClick={openCreate}>
            <Plus className="size-4" />
            Tambah Level
          </Button>
        )}
      </div>

      {levelsQ.isLoading ? <Skeleton className="h-24 w-full" /> : null}
      {levelsQ.isError ? <p className="text-sm text-destructive">Gagal memuat level.</p> : null}
      {!levelsQ.isLoading && filteredLevels.length === 0 ? (
        <p className="text-sm text-muted-foreground">Belum ada level untuk filter ini.</p>
      ) : null}

      {filteredLevels.length > 0 ? (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-muted/50 text-xs uppercase tracking-wide text-muted-foreground">
                <th className="px-3 py-2.5 text-left font-medium">Level</th>
                <th className="px-3 py-2.5 text-left font-medium">Program</th>
                <th className="px-3 py-2.5 text-left font-medium">Level Kelas</th>
                <th className="px-3 py-2.5 text-left font-medium">Mapel</th>
                <th className="px-3 py-2.5 text-right font-medium">Harga</th>
                <th className="px-3 py-2.5 text-center font-medium">Urutan</th>
                <th className="px-3 py-2.5 text-center font-medium">Status</th>
                {canManage ? <th className="px-3 py-2.5 text-left font-medium">Aksi</th> : null}
              </tr>
            </thead>
            <tbody className="divide-y">
              {filteredLevels.map((level) => (
                <tr key={level.id} className="align-top hover:bg-muted/30">
                  <td className="px-3 py-2.5 font-medium">{level.name}</td>
                  <td className="px-3 py-2.5">{level.program?.name ?? '—'}</td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    {level.gradeLevel ? (
                      <Badge variant="outline">{level.gradeLevel.code} — {level.gradeLevel.name}</Badge>
                    ) : '—'}
                  </td>
                  <td className="px-3 py-2.5">
                    <p>{level.subject?.name ?? level.program?.subject?.name ?? '—'}</p>
                    {(level.levelSubjects ?? []).length > 0 ? (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {(level.levelSubjects ?? []).map((ls) => (
                          <Badge key={ls.subjectId} variant="outline" className="text-[11px]">
                            {ls.subject?.name ?? ls.subjectId}
                          </Badge>
                        ))}
                      </div>
                    ) : null}
                  </td>
                  <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                    {level.price !== null && level.price !== undefined
                      ? `Rp ${Number(level.price).toLocaleString('id-ID')}`
                      : '—'}
                    {level.priceUnit ? (
                      <p className="text-xs font-normal text-muted-foreground">
                        {PRICE_UNIT_OPTIONS.find((u) => u.value === level.priceUnit)?.label.toLowerCase() ?? level.priceUnit}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-3 py-2.5 text-center tabular-nums">{level.sortOrder}</td>
                  <td className="px-3 py-2.5 text-center">
                    {level.isActive ? (
                      <Badge variant="secondary">Aktif</Badge>
                    ) : (
                      <Badge variant="destructive">Non-aktif</Badge>
                    )}
                  </td>
                  {canManage ? (
                    <td className="px-3 py-2.5">
                      <Button variant="outline" size="sm" onClick={() => openEdit(level)}>
                        Edit
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <Dialog open={dialogOpen} onOpenChange={(o) => { if (!o) closeDialog(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{editingLevel ? `Edit Level — ${editingLevel.name}` : 'Tambah Level'}</DialogTitle>
            <DialogDescription>
              {editingLevel ? 'Perbarui nama, urutan, atau status aktif level ini.' : 'Buat level baru di bawah sebuah Program.'}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              saveM.mutate();
            }}
          >
            {!editingLevel && (
              <div className="flex flex-col gap-1.5">
                <Phase1aSelectField
                  id="lvl-program"
                  label="Program"
                  value={form.programId}
                  onChange={(v) => setForm({ ...form, programId: v })}
                  options={programsQ.data?.map((p) => ({ value: p.id, label: p.name })) || []}
                  required
                />
              </div>
            )}
            <div className="flex flex-col gap-1.5">
              <Phase1aSelectField
                id="lvl-grade"
                label="Level Kelas"
                value={form.gradeLevelId}
                onChange={(v) => {
                  const gl = gradeLevelsQ.data?.find((g) => g.id === v);
                  setForm({
                    ...form,
                    gradeLevelId: v,
                    // Auto-isi nama & urutan dari master (masih bisa diedit).
                    ...(v && !editingLevel
                      ? {
                          name: form.name || gl?.name || '',
                          sortOrder:
                            form.sortOrder && form.sortOrder !== '0'
                              ? form.sortOrder
                              : String(gl?.sortOrder ?? 0),
                        }
                      : {}),
                  });
                }}
                options={[
                  ...(editingLevel
                    ? [{ value: '__none__', label: '— Tanpa level kelas —' }]
                    : []),
                  ...(gradeLevelsQ.data ?? []).map((g) => ({
                    value: g.id,
                    label: `${g.code} — ${g.name}`,
                  })),
                ]}
                placeholder="Pilih dari master data"
                emptyText="Belum ada level kelas — tambah di Master Data."
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Phase1aSelectField
                id="lvl-subject"
                label="Mata Pelajaran"
                value={form.subjectId}
                onChange={(v) => setForm({ ...form, subjectId: v })}
                options={[
                  ...(editingLevel
                    ? [{ value: '__none__', label: '— Ikuti program —' }]
                    : []),
                  ...(subjectsQ.data ?? []).map((s) => ({
                    value: s.id,
                    label: `${s.code} — ${s.name}`,
                  })),
                ]}
                placeholder="Ikuti mapel program / pilih lain"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lvl-name">Nama Level *</Label>
              <Input
                id="lvl-name"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Contoh: SMP — otomatis dari Level Kelas"
                required={!form.gradeLevelId || form.gradeLevelId === '__none__'}
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <CurrencyInput
                id="lvl-price"
                label="Harga"
                value={form.price}
                onChange={(v) => setForm({ ...form, price: v })}
                placeholder="450000"
              />
              <div className="flex flex-col gap-1.5">
                <Phase1aSelectField
                  id="lvl-price-unit"
                  label="Satuan"
                  value={form.priceUnit}
                  onChange={(v) => setForm({ ...form, priceUnit: v })}
                  options={PRICE_UNIT_OPTIONS}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <p className="text-sm font-medium">Mapel dalam jenjang (opsional)</p>
              <div className="flex max-h-36 flex-wrap gap-2 overflow-y-auto rounded-md border p-2">
                {(subjectsQ.data ?? []).map((s) => {
                  const selected = form.subjectIds.split(',').includes(s.id);
                  return (
                    <label key={s.id} htmlFor={`lvl-ms-${s.id}`} className="flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs has-checked:bg-accent">
                      <input
                        id={`lvl-ms-${s.id}`}
                        type="checkbox"
                        checked={selected}
                        onChange={() => {
                          const set = new Set(form.subjectIds.split(',').filter(Boolean));
                          if (set.has(s.id)) set.delete(s.id);
                          else set.add(s.id);
                          setForm({ ...form, subjectIds: [...set].join(',') });
                        }}
                        className="size-3.5"
                      />
                      {s.code} — {s.name}
                    </label>
                  );
                })}
              </div>
            </div>

            {editingLevel && (
              <div className="flex items-center gap-2">
                <input
                  id="lvl-active"
                  type="checkbox"
                  checked={form.isActive}
                  onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                  className="h-4 w-4"
                />
                <Label htmlFor="lvl-active">Aktif</Label>
              </div>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeDialog}>
                Batal
              </Button>
              <Button type="submit" disabled={saveM.isPending || (!editingLevel && !form.programId)}>
                {saveM.isPending ? 'Menyimpan...' : editingLevel ? 'Simpan Perubahan' : 'Buat Level'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
