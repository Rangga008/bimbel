"use client";

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronRight, Pencil, Search, Upload, Users } from 'lucide-react';
import { UserAvatar } from '@/components/shared/user-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { FilterSheet } from '@/components/shared/filter-sheet';
import { ComboboxField } from '@/components/shared/combobox-field';
import { useSheetDraft } from '@/lib/use-sheet-draft';
import { SkeletonCards } from '@/components/shared/skeletons';
import { EmptyState } from '@/components/shared/empty-state';
import { ListPager } from '@/components/shared/list-pager';
import { ImportDialog, ExportButton } from '@/components/shared/import-dialog';
import { apiFetch, ApiError } from '@/lib/api-client';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import type { ParentItem, StudentItem } from '@/lib/phase1a-types';
import {
  Phase1aFormDialog,
  Phase1aSelectField,
  type Phase1aField,
} from '@/components/phase1a/phase1a-form-dialog';

const CREATE_FIELDS: Phase1aField[] = [
  { name: 'name', label: 'Nama lengkap', placeholder: 'Nama siswa', required: true },
  { name: 'email', label: 'Email (isi email atau no HP — salah satu)', type: 'email', placeholder: 'siswa@contoh.id' },
  { name: 'password', label: 'Kata sandi awal (opsional — kosong = auto-generate)', type: 'password' },
  { name: 'phone', label: 'No. HP (wajib bila email kosong)', placeholder: '08...' },
  { name: 'dateOfBirth', label: 'Tanggal lahir (opsional)', type: 'date' },
  { name: 'address', label: 'Alamat (opsional)', placeholder: 'Jl. ...' },
  { name: 'schoolOrigin', label: 'Asal sekolah (opsional)', placeholder: 'SMPN 1 ...' },
  { name: 'schoolGrade', label: 'Kelas di sekolah (opsional)', placeholder: 'mis. 9' },
  { name: 'schoolLevel', label: 'Jenjang sekolah (opsional)', options: [
    { value: 'SD', label: 'SD' },
    { value: 'SMP', label: 'SMP' },
    { value: 'SMA', label: 'SMA' },
    { value: 'SMK', label: 'SMK' },
    { value: 'Lainnya', label: 'Lainnya (alumni / gap year / dll)' },
  ] },
  { name: 'nis', label: 'NIS bimbel (opsional)', placeholder: 'GFS262712-...' },
  { name: 'majorChoice1', label: 'Pilihan jurusan 1 (opsional)', placeholder: 'Teknologi Pangan (Universitas ...)' },
  { name: 'majorChoice2', label: 'Pilihan jurusan 2 (opsional)', placeholder: 'Gizi (Universitas ...)' },
];

const GENDER_OPTIONS = [
  { value: 'M', label: 'Laki-laki' },
  { value: 'F', label: 'Perempuan' },
  { value: 'OTHER', label: 'Lainnya' },
];

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiError ? error.message : fallback;
}

const EDIT_FIELDS: Phase1aField[] = [
  { name: 'name', label: 'Nama lengkap' },
  { name: 'email', label: 'Email (login)', type: 'email' },
  { name: 'phone', label: 'No. HP', placeholder: '08...' },
  { name: 'dateOfBirth', label: 'Tanggal lahir', type: 'date' },
  { name: 'address', label: 'Alamat', placeholder: 'Jl. ...' },
  { name: 'schoolOrigin', label: 'Asal sekolah', placeholder: 'SMPN 1 ...' },
  { name: 'schoolGrade', label: 'Kelas di sekolah', placeholder: 'mis. 9' },
  { name: 'schoolLevel', label: 'Jenjang sekolah', options: [
    { value: 'SD', label: 'SD' },
    { value: 'SMP', label: 'SMP' },
    { value: 'SMA', label: 'SMA' },
    { value: 'SMK', label: 'SMK' },
    { value: 'Lainnya', label: 'Lainnya (alumni / gap year / dll)' },
  ] },
  { name: 'nis', label: 'NIS bimbel', placeholder: 'GFS262712-...' },
  { name: 'majorChoice1', label: 'Pilihan jurusan 1', placeholder: 'Teknologi Pangan (Universitas ...)' },
  { name: 'majorChoice2', label: 'Pilihan jurusan 2', placeholder: 'Gizi (Universitas ...)' },
  { name: 'gender', label: 'Jenis kelamin', options: [ { value: 'M', label: 'Laki-laki' }, { value: 'F', label: 'Perempuan' }, { value: 'OTHER', label: 'Lainnya' } ] },
  { name: 'isActive', label: 'Status akun', options: [ { value: 'true', label: 'Aktif' }, { value: 'false', label: 'Nonaktif' } ] },
  { name: 'isExternal', label: 'Asal daftar', options: [ { value: 'true', label: 'Daftar mandiri / orang luar' }, { value: 'false', label: 'Siswa GFS' } ] },
];

/** Baris info sekolah: "Sma Kartika · Kelas 9 · SMP" — bagian kosong dihilangkan. */
function schoolInfoLine(student: StudentItem): string {
  const parts: string[] = [];
  if (student.schoolOrigin) parts.push(student.schoolOrigin);
  if (student.schoolGrade) parts.push(`Kelas ${student.schoolGrade}`);
  if (student.schoolLevel) parts.push(student.schoolLevel);
  return parts.join(' · ');
}

/** Kelas (kelompok) yang diikuti siswa — maks 3 badge, sisanya "+N". */
function KelasCell({ student, td }: { student: StudentItem; td: string }) {
  const names = (student.groupMembers ?? [])
    .map((m) => m.group?.name)
    .filter((n): n is string => !!n);
  if (names.length === 0) return <td className={`${td} text-muted-foreground`}>—</td>;
  return (
    <td className={td}>
      <span className="flex max-w-56 flex-wrap gap-1">
        {names.slice(0, 3).map((n, i) => (
          // Badge bawaan ber-h-5 tetap + overflow-hidden — teks panjang yang
          // wrap terpotong dan bertumpuk. Chip ini memang dirancang multi-baris.
          <span
            key={`${n}-${i}`}
            className="inline-flex max-w-full items-center rounded-full border border-border bg-input/30 px-2 py-0.5 text-left text-xs leading-tight break-words"
            title={n}
          >
            {n}
          </span>
        ))}
        {names.length > 3 ? (
          <Badge variant="outline" className="text-xs font-normal" title={names.slice(3).join(', ')}>
            +{names.length - 3}
          </Badge>
        ) : null}
      </span>
    </td>
  );
}

/** Jenjang siswa — gabungan jenjang dari kelompok & pendaftaran, dedupe. */
function JenjangCell({ student, td }: { student: StudentItem; td: string }) {
  const names = new Set<string>();
  for (const m of student.groupMembers ?? []) {
    if (m.group?.level?.name) names.add(m.group.level.name);
  }
  for (const e of student.enrollments ?? []) {
    if (e.level?.name) names.add(e.level.name);
  }
  if (names.size === 0) return <td className={`${td} text-muted-foreground`}>—</td>;
  return (
    <td className={td}>
      <span className="flex max-w-40 flex-wrap gap-1">
        {[...names].map((n) => (
          <span
            key={n}
            className="inline-flex max-w-full items-center rounded-full border border-transparent bg-secondary px-2 py-0.5 text-left text-xs leading-tight text-secondary-foreground break-words"
          >
            {n}
          </span>
        ))}
      </span>
    </td>
  );
}

/** Halaman "Siswa" — data nyata untuk Admin Finance/Academic & Owner. */
export function StudentsManager({ canManage, basePath }: { canManage: boolean; basePath: string }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search);
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [lastTempPassword, setLastTempPassword] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<StudentItem | null>(null);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const th = 'px-3 py-2 text-left font-medium whitespace-nowrap';
  const td = 'px-3 py-2 align-top';

  const [levelFilter, setLevelFilter] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [packageFilter, setPackageFilter] = useState('');

  const studentsQuery = useQuery({
    queryKey: ['students', debouncedSearch, levelFilter, groupFilter, packageFilter],
    queryFn: () => {
      const p = new URLSearchParams();
      if (debouncedSearch) p.set('search', debouncedSearch);
      if (levelFilter) p.set('levelId', levelFilter);
      if (groupFilter) p.set('groupId', groupFilter);
      if (packageFilter) p.set('packageId', packageFilter);
      const qs = p.toString();
      return apiFetch<Array<StudentItem & { tempPassword?: string }>>(
        `/students${qs ? `?${qs}` : ''}`,
      );
    },
  });

  // Opsi filter — jenjang, kelompok, paket.
  const levelsQuery = useQuery({
    queryKey: ['levels-filter'],
    queryFn: () =>
      apiFetch<Array<{ id: string; name: string }>>('/levels'),
    staleTime: 60_000,
  });
  const groupsFilterQuery = useQuery({
    queryKey: ['groups-filter'],
    queryFn: () =>
      apiFetch<Array<{ id: string; name: string }>>('/groups'),
    staleTime: 60_000,
  });
  const packagesQuery = useQuery({
    queryKey: ['packages-filter'],
    queryFn: () =>
      apiFetch<Array<{ id: string; name: string; level?: { name: string } | null }>>('/packages'),
    staleTime: 60_000,
  });

  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [sort, setSort] = useState<'newest' | 'az' | 'za'>('newest');
  // Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
  const filterDraft = useSheetDraft(
    { levelFilter, groupFilter, packageFilter, sort },
    (v) => {
      setLevelFilter(v.levelFilter);
      setGroupFilter(v.groupFilter);
      setPackageFilter(v.packageFilter);
      setSort(v.sort as 'newest' | 'az' | 'za');
      setPage(0);
    },
  );
  const students = studentsQuery.data ?? [];
  const sortedStudents = sort === 'newest' ? students : [...students].sort((a, b) => {
    const cmp = a.user.name.localeCompare(b.user.name, 'id');
    return sort === 'az' ? cmp : -cmp;
  });
  const pageCount = Math.max(1, Math.ceil(sortedStudents.length / pageSize));
  const shownStudents = sortedStudents.slice(page * pageSize, (page + 1) * pageSize);

  const parentsQuery = useQuery({
    queryKey: ['parents'],
    queryFn: () => apiFetch<ParentItem[]>('/parents'),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch<StudentItem & { tempPassword?: string }>('/students', {
        method: 'POST',
        body: {
          name: form.name,
          email: form.email?.trim() || undefined,
          password: form.password || undefined,
          phone: form.phone || undefined,
          dateOfBirth: form.dateOfBirth || undefined,
          gender: form.gender || undefined,
          address: form.address || undefined,
          schoolOrigin: form.schoolOrigin || undefined,
          schoolGrade: form.schoolGrade || undefined,
          schoolLevel: form.schoolLevel || undefined,
          nis: form.nis || undefined,
          majorChoice1: form.majorChoice1 || undefined,
          majorChoice2: form.majorChoice2 || undefined,
          parentIds: form.parentId ? [form.parentId] : undefined,
        },
      }),
    onSuccess: (created) => {
      toast.success('Siswa baru dibuat + akun login aktif.');
      setLastTempPassword(created.tempPassword ?? null);
      setCreateOpen(false);
      setForm({});
      queryClient.invalidateQueries({ queryKey: ['students'] });
    },
    onError: (error) => toast.error(errorMessage(error, 'Gagal membuat siswa.')),
  });

  const editMutation = useMutation({
    mutationFn: () =>
      apiFetch<StudentItem>(`/students/${editTarget?.id}`, {
        method: 'PATCH',
        body: {
          name: editForm.name || undefined,
          // '' → backend membuat placeholder dari no HP (hapus email login).
          email: editForm.email?.trim(),
          phone: editForm.phone || undefined,
          dateOfBirth: editForm.dateOfBirth || null,
          gender: editForm.gender || null,
          // null (bukan undefined) supaya field benar-benar dikosongkan —
          // undefined berarti "jangan ubah" sehingga nilai lama tidak bisa dihapus.
          address: editForm.address || null,
          schoolOrigin: editForm.schoolOrigin || null,
          schoolGrade: editForm.schoolGrade || null,
          schoolLevel: editForm.schoolLevel || null,
          nis: editForm.nis || null,
          majorChoice1: editForm.majorChoice1 || null,
          majorChoice2: editForm.majorChoice2 || null,
          isActive:
            editForm.isActive === ''
              ? undefined
              : editForm.isActive === 'true'
                ? true
                : editForm.isActive === 'false'
                  ? false
                  : undefined,
          isExternal:
            editForm.isExternal === ''
              ? undefined
              : editForm.isExternal === 'true'
                ? true
                : editForm.isExternal === 'false'
                  ? false
                  : undefined,
        },
      }),
    onSuccess: () => {
      toast.success('Data siswa diperbarui.');
      setEditTarget(null);
      setEditForm({});
      queryClient.invalidateQueries({ queryKey: ['students'] });
    },
    onError: (error) => toast.error(errorMessage(error, 'Gagal memperbarui siswa.')),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Siswa</h1>
          <p className="text-sm text-muted-foreground">
            {studentsQuery.data
              ? `${studentsQuery.data.length} siswa terdaftar`
              : 'Memuat data siswa...'}
          </p>
        </div>
        {canManage ? (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setImportOpen(true)}>
              <Upload className="size-4" /> Import
            </Button>
            <ExportButton entity="students" />
            <Button onClick={() => { setCreateOpen(true); setLastTempPassword(null); }}>Tambah Siswa</Button>
          </div>
        ) : null}
      </div>

      {lastTempPassword ? (
        <Card className="border-warning-300 bg-warning-50">
          <CardContent className="py-3 text-sm">
            Password sementara akun baru (tampilkan sekali, jangan simpan di layar):{' '}
            <span className="font-mono font-semibold">{lastTempPassword}</span>
          </CardContent>
        </Card>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full max-w-md">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Cari nama / email siswa..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(0);
            }}
            className="pl-9"
          />
        </div>
        <FilterSheet
          title="Filter & Urutan Siswa"
          activeCount={(levelFilter ? 1 : 0) + (groupFilter ? 1 : 0) + (packageFilter ? 1 : 0) + (sort !== 'newest' ? 1 : 0)}
          chips={[
            sort !== 'newest'
              ? { label: `Urutan: ${sort === 'az' ? 'Nama A-Z' : 'Nama Z-A'}`, onRemove: () => { setSort('newest'); setPage(0); } }
              : null,
            levelFilter
              ? { label: `Jenjang: ${(levelsQuery.data ?? []).find((l) => l.id === levelFilter)?.name ?? '…'}`, onRemove: () => { setLevelFilter(''); setPage(0); } }
              : null,
            groupFilter
              ? { label: `Kelompok: ${(groupsFilterQuery.data ?? []).find((g) => g.id === groupFilter)?.name ?? '…'}`, onRemove: () => { setGroupFilter(''); setPage(0); } }
              : null,
            packageFilter
              ? { label: `Paket: ${(packagesQuery.data ?? []).find((pk) => pk.id === packageFilter)?.name ?? '…'}`, onRemove: () => { setPackageFilter(''); setPage(0); } }
              : null,
          ].filter((c): c is { label: string; onRemove: () => void } => !!c)}
          onReset={
            levelFilter || groupFilter || packageFilter || sort !== 'newest'
              ? () => {
                  filterDraft.reset();
                  setLevelFilter('');
                  setGroupFilter('');
                  setPackageFilter('');
                  setSort('newest');
                  setPage(0);
                }
              : undefined
          }
          onApply={filterDraft.apply}
        >
          <label className="flex flex-col gap-1 text-xs">
            Urutan
            <select
              value={filterDraft.values.sort}
              onChange={(e) => filterDraft.set('sort', e.target.value)}
              className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            >
              <option value="newest">Terbaru</option>
              <option value="az">Nama A-Z</option>
              <option value="za">Nama Z-A</option>
            </select>
          </label>
          <ComboboxField
            id="siswa-filter-jenjang"
            label="Jenjang"
            value={filterDraft.values.levelFilter}
            onChange={(v) => filterDraft.set('levelFilter', v)}
            options={[...(levelsQuery.data ?? [])]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((l) => ({ value: l.id, label: l.name }))}
            placeholder="Semua Jenjang"
          />
          <ComboboxField
            id="siswa-filter-kelompok"
            label="Kelompok"
            value={filterDraft.values.groupFilter}
            onChange={(v) => filterDraft.set('groupFilter', v)}
            options={[...(groupsFilterQuery.data ?? [])]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((g) => ({ value: g.id, label: g.name }))}
            placeholder="Semua Kelompok"
          />
          <ComboboxField
            id="siswa-filter-paket"
            label="Paket"
            value={filterDraft.values.packageFilter}
            onChange={(v) => filterDraft.set('packageFilter', v)}
            options={[...(packagesQuery.data ?? [])]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((pk) => ({ value: pk.id, label: `${pk.name}${pk.level ? ` — ${pk.level.name}` : ''}` }))}
            placeholder="Semua Paket"
          />
        </FilterSheet>
      </div>

      {studentsQuery.isLoading ? <SkeletonCards /> : null}

      {studentsQuery.isError ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-destructive">
            Gagal memuat data siswa — cek koneksi / permission akun Anda.
          </CardContent>
        </Card>
      ) : null}

      {students.length === 0 && !studentsQuery.isLoading && !studentsQuery.isError ? (
        <Card>
          <CardContent>
            <EmptyState
              icon={Users}
              title={search ? 'Siswa tidak ditemukan' : 'Belum ada siswa'}
              description={
                search
                  ? `Tidak ada siswa yang cocok dengan "${search}".`
                  : 'Tambahkan siswa pertama untuk mulai mengelola data.'
              }
            />
          </CardContent>
        </Card>
      ) : null}

      {shownStudents.length > 0 ? (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className={th}>Siswa</th>
                <th className={th}>Kelas</th>
                <th className={th}>Jenjang</th>
                <th className={th}>Orang Tua</th>
                <th className={th}>Asal Daftar</th>
                <th className={th}>Status</th>
                <th className={th}></th>
              </tr>
            </thead>
            <tbody>
              {shownStudents.map((student) => (
                <tr key={student.id} className="border-b last:border-0">
                  <td className={td}>
                    <span className="flex items-center gap-2.5">
                      <UserAvatar name={student?.user?.name} avatarUrl={student?.user?.avatarUrl} className="size-8" />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{student?.user?.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">{student?.user?.email}</span>
                      </span>
                    </span>
                  </td>
                  <KelasCell student={student} td={td} />
                  <JenjangCell student={student} td={td} />
                  <td className={`${td} text-muted-foreground`}>
                    {student.parentStudents.length > 0
                      ? student.parentStudents.map((l) => l.parent?.user?.name).join(', ')
                      : '—'}
                  </td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge variant={student.isExternal ? 'warning' : 'secondary'}>
                      {student.isExternal ? 'Daftar sendiri' : 'Siswa GFS'}
                    </Badge>
                    {schoolInfoLine(student) ? (
                      <span className="block max-w-40 truncate text-xs text-muted-foreground" title={schoolInfoLine(student)}>
                        {schoolInfoLine(student)}
                      </span>
                    ) : null}
                  </td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge variant={student.isActive ? 'success' : 'outline'}>
                      {student.isActive ? 'Aktif' : 'Nonaktif'}
                    </Badge>
                  </td>
                  <td className={`${td} whitespace-nowrap text-right`}>
                    <span className="inline-flex items-center gap-1">
                      <Link href={`${basePath}/siswa/${student.id}`}>
                        <Button variant="ghost" size="sm" className="text-primary">Kelola <ChevronRight /></Button>
                      </Link>
                      {canManage ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditTarget(student);
                            setEditForm({
                              name: student?.user?.name,
                              email: student?.user?.email?.endsWith('@hp.bimbel.local')
                                ? ''
                                : student?.user?.email,
                              phone: student?.user?.phone ?? '',
                              dateOfBirth: student.dateOfBirth ? String(student.dateOfBirth).slice(0, 10) : '',
                              gender: student.gender ?? '',
                              address: student.address ?? '',
                              schoolOrigin: student.schoolOrigin ?? '',
                              schoolGrade: student.schoolGrade ?? '',
                              schoolLevel: student.schoolLevel ?? '',
                              nis: student.nis ?? '',
                              majorChoice1: student.majorChoice1 ?? '',
                              majorChoice2: student.majorChoice2 ?? '',
                              isActive: String(student.isActive),
                              isExternal: String(student.isExternal),
                            });
                          }}
                        >
                          <Pencil className="size-3.5" />
                          Edit
                        </Button>
                      ) : null}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <ListPager
        page={page}
        pageCount={pageCount}
        total={students.length}
        shown={shownStudents.length}
        onPageChange={setPage}
        pageSize={pageSize}
        onPageSizeChange={(sz) => {
          setPageSize(sz);
          setPage(0);
        }}
        pageSizeOptions={[5, 10, 20, 50, 100]}
      />

      <Phase1aFormDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="Tambah Siswa"
        description="Akun login siswa otomatis dibuat bersama profilnya + bisa langsung dihubungkan ke 1 orang tua (tambah ortu lain via Hubungkan Anak)."
        fields={CREATE_FIELDS}
        values={form}
        onChange={(name, value) => setForm((prev) => ({ ...prev, [name]: value }))}
        onSubmit={() => createMutation.mutate()}
        isSubmitting={createMutation.isPending || parentsQuery.isLoading}
        submitLabel="Buat Siswa"
        extra={
          <>
            <Phase1aSelectField
              id="fase1a-student-gender"
              label="Jenis kelamin (opsional)"
              value={form.gender ?? ''}
              onChange={(v) => setForm((prev) => ({ ...prev, gender: v }))}
              options={GENDER_OPTIONS}
              placeholder="- Pilih -"
            />
            <Phase1aSelectField
              id="fase1a-student-parentId"
              label="Orang tua (opsional — bisa tambah lagi nanti)"
              value={form.parentId ?? ''}
              onChange={(v) => setForm((prev) => ({ ...prev, parentId: v }))}
              options={(parentsQuery.data ?? []).map((p) => ({
                value: p.id,
                label: `${p.user.name} (${p.user.email})`,
                imageUrl: p.user.avatarUrl,
              }))}
              placeholder={parentsQuery.isLoading ? 'Memuat...' : 'Tanpa orang tua dulu...'}
            />
          </>
        }
      />

      <Phase1aFormDialog
        open={editTarget !== null}
        onOpenChange={(o) => { if (!o) setEditTarget(null); }}
        title={`Edit Siswa — ${editTarget?.user.name ?? ''}`}
        fields={EDIT_FIELDS}
        values={editForm}
        onChange={(name, value) => setEditForm((prev) => ({ ...prev, [name]: value }))}
        onSubmit={() => editMutation.mutate()}
        isSubmitting={editMutation.isPending}
        submitLabel="Simpan Perubahan"
        excludeUserId={editTarget?.user.id}
      />

      <ImportDialog
        entity="students"
        open={importOpen}
        onOpenChange={setImportOpen}
        invalidateKeys={['students']}
      />
    </div>
  );
}
