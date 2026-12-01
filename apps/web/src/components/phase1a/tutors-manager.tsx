"use client";

import Link from 'next/link';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Search, Upload } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ImportDialog } from '@/components/shared/import-dialog';
import { ListPager } from '@/components/shared/list-pager';
import { UserAvatar } from '@/components/shared/user-avatar';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { Trash2 } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { apiFetch, ApiError } from '@/lib/api-client';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import type { TutorItem } from '@/lib/phase1a-types';
import {
  Phase1aFormDialog,
  Phase1aSelectField,
  type Phase1aField,
} from '@/components/phase1a/phase1a-form-dialog';

interface SubjectOption {
  id: string;
  code: string;
  name: string;
}

interface CreatedTutor extends TutorItem {
  tempPassword?: string;
}

const CREATE_FIELDS: Phase1aField[] = [
  { name: 'name', label: 'Nama lengkap', required: true },
  { name: 'email', label: 'Email', type: 'email', required: true },
  { name: 'password', label: 'Kata sandi awal (opsional — kosong = auto-generate)', type: 'password' },
  { name: 'phone', label: 'No. HP / WA (wajib)', placeholder: '08...', required: true },
  { name: 'bio', label: 'Bio (opsional)', placeholder: 'Pengalaman, latar belakang…' },
];

const EDIT_FIELDS: Phase1aField[] = [
  { name: 'name', label: 'Nama lengkap' },
  { name: 'email', label: 'Email (login — kosong = pakai no HP)', type: 'email' },
  { name: 'phone', label: 'No. HP / WA (wajib)', placeholder: '08...', required: true },
  { name: 'bio', label: 'Bio', placeholder: 'Pengalaman, latar belakang…' },
  { name: 'isActive', label: 'Status akun', options: [ { value: 'true', label: 'Aktif' }, { value: 'false', label: 'Nonaktif' } ] },
];

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiError ? error.message : fallback;
}

/** Halaman "Tutor" — data nyata untuk Admin Academic & Owner. */
export function TutorsManager({ canManage }: { canManage: boolean }) {
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [lastTempPassword, setLastTempPassword] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<TutorItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TutorItem | null>(null);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [sort, setSort] = useState<'newest' | 'az' | 'za'>('newest');
  const debouncedSearch = useDebouncedValue(search);
  const th = 'px-3 py-2 text-left font-medium whitespace-nowrap';
  const td = 'px-3 py-2 align-top';

  const tutorsQuery = useQuery({
    queryKey: ['tutors', debouncedSearch],
    queryFn: () =>
      apiFetch<TutorItem[]>(`/tutors${debouncedSearch ? `?search=${encodeURIComponent(debouncedSearch)}` : ''}`),
  });
  const subjectsQ = useQuery({
    queryKey: ['master-subjects'],
    queryFn: () => apiFetch<SubjectOption[]>('/master/subjects'),
    staleTime: 5 * 60 * 1000,
  });
  const tutors = tutorsQuery.data ?? [];
  const sortedTutors = sort === 'newest' ? tutors : [...tutors].sort((a, b) => {
    const cmp = a.user.name.localeCompare(b.user.name, 'id');
    return sort === 'az' ? cmp : -cmp;
  });
  const pageCount = Math.max(1, Math.ceil(sortedTutors.length / pageSize));
  const shownTutors = sortedTutors.slice(page * pageSize, (page + 1) * pageSize);

  const subjectOptions = (subjectsQ.data ?? []).map((s) => ({
    value: s.name,
    label: `${s.code} — ${s.name}`,
  }));

  const createMutation = useMutation({
    mutationFn: () =>
      apiFetch<CreatedTutor>('/tutors', {
        method: 'POST',
        body: {
          name: form.name,
          email: form.email,
          password: form.password || undefined,
          phone: form.phone,
          specialization: form.specialization || undefined,
          bio: form.bio || undefined,
        },
      }),
    onSuccess: (created) => {
      toast.success('Tutor baru dibuat + akun login aktif.');
      setLastTempPassword(created.tempPassword ?? null);
      setCreateOpen(false);
      setForm({});
      queryClient.invalidateQueries({ queryKey: ['tutors'] });
    },
    onError: (error) => toast.error(errorMessage(error, 'Gagal membuat tutor.')),
  });

  const editMutation = useMutation({
    mutationFn: () =>
      apiFetch<TutorItem>(`/tutors/${editTarget?.id}`, {
        method: 'PATCH',
        body: {
          name: editForm.name || undefined,
          // '' → backend membuat placeholder dari no HP (hapus email login).
          email: editForm.email?.trim(),
          phone: editForm.phone || undefined,
          // null → benar-benar dikosongkan; undefined berarti "jangan ubah".
          specialization: editForm.specialization || null,
          bio: editForm.bio || null,
          isActive:
            editForm.isActive === ''
              ? undefined
              : editForm.isActive === 'true'
                ? true
                : editForm.isActive === 'false'
                  ? false
                  : undefined,
        },
      }),
    onSuccess: () => {
      toast.success('Data tutor diperbarui.');
      setEditTarget(null);
      setEditForm({});
      queryClient.invalidateQueries({ queryKey: ['tutors'] });
    },
    onError: (error) => toast.error(errorMessage(error, 'Gagal memperbarui tutor.')),
  });

  const deleteMutation = useMutation({
    mutationFn: () =>
      apiFetch(`/tutors/${deleteTarget?.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Tutor dihapus — jadwal/sesi terkait kini menunggu penugasan tutor baru.');
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ['tutors'] });
      queryClient.invalidateQueries({ queryKey: ['sessions'] });
      queryClient.invalidateQueries({ queryKey: ['groups'] });
    },
    onError: (error) => toast.error(errorMessage(error, 'Gagal menghapus tutor.')),
  });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="text-2xl font-semibold tracking-tight">Tutor</h1>
        {canManage ? (
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setImportOpen(true)}>
              <Upload className="size-4" /> Import
            </Button>
            <Button onClick={() => { setCreateOpen(true); setLastTempPassword(null); }}>Tambah Tutor</Button>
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
          placeholder="Cari nama / email tutor..."
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
          className="pl-9"
        />
        </div>
        <select
          value={sort}
          onChange={(e) => {
            setSort(e.target.value as 'newest' | 'az' | 'za');
            setPage(0);
          }}
          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          title="Urutan data"
        >
          <option value="newest">Terbaru</option>
          <option value="az">Nama A-Z</option>
          <option value="za">Nama Z-A</option>
        </select>
      </div>

      {tutorsQuery.isLoading ? <Skeleton className="h-20 w-full" /> : null}
      {tutorsQuery.isError ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-destructive">
            Gagal memuat data tutor.
          </CardContent>
        </Card>
      ) : null}

      {(tutorsQuery.data?.length ?? 0) > 0 ? (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className={th}>Tutor</th>
                <th className={th}>Spesialisasi</th>
                <th className={th}>No. HP</th>
                <th className={th}>Status</th>
                {canManage ? <th className={th}></th> : null}
              </tr>
            </thead>
            <tbody>
              {shownTutors.map((tutor) => (
                <tr key={tutor.id} className="border-b last:border-0">
                  <td className={td}>
                    <span className="flex items-center gap-2.5">
                      <UserAvatar name={tutor.user.name} avatarUrl={tutor.user.avatarUrl} className="size-8" />
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{tutor.user.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">{tutor.user.email}</span>
                      </span>
                    </span>
                  </td>
                  <td className={`${td} text-muted-foreground`}>{tutor.specialization ?? '—'}</td>
                  <td className={`${td} whitespace-nowrap`}>{tutor.user.phone ? (
                    <span className="tabular-nums">{tutor.user.phone}</span>
                  ) : (
                    <span className="text-xs text-destructive">Belum diisi</span>
                  )}</td>
                  <td className={`${td} whitespace-nowrap`}>
                    <Badge variant={tutor.isActive ? 'secondary' : 'outline'}>
                      {tutor.isActive ? 'Aktif' : 'Nonaktif'}
                    </Badge>
                  </td>
                  {canManage ? (
                    <td className={`${td} text-right`}>
                      <span className="inline-flex items-center gap-1">
                        <Link href={`/admin-academic/tutor/${tutor.id}`}>
                          <Button variant="ghost" size="sm">Detail</Button>
                        </Link>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setEditTarget(tutor);
                            setEditForm({
                              name: tutor.user.name,
                              email: tutor.user.email?.endsWith('@hp.bimbel.local')
                                ? ''
                                : tutor.user.email,
                              phone: tutor.user.phone ?? '',
                              specialization: tutor.specialization ?? '',
                              bio: tutor.bio ?? '',
                              isActive: String(tutor.isActive),
                            });
                          }}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-8 text-muted-foreground hover:text-destructive"
                          aria-label={`Hapus ${tutor.user.name}`}
                          onClick={() => setDeleteTarget(tutor)}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </span>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <ListPager
        page={page}
        pageCount={pageCount}
        total={tutors.length}
        shown={shownTutors.length}
        onPageChange={setPage}
        pageSize={pageSize}
        onPageSizeChange={(sz) => {
          setPageSize(sz);
          setPage(0);
        }}
        pageSizeOptions={[5, 10, 20, 50, 100]}
        className="mt-3"
      />
      <Phase1aFormDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="Tambah Tutor"
        description="Akun login tutor otomatis dibuat bersama profilnya."
        fields={CREATE_FIELDS}
        values={form}
        onChange={(name, value) => setForm((prev) => ({ ...prev, [name]: value }))}
        onSubmit={() => createMutation.mutate()}
        isSubmitting={createMutation.isPending}
        submitLabel="Buat Tutor"
        extra={
          <Phase1aSelectField
            id="tutor-spec-create"
            label="Spesialisasi / Mapel (opsional)"
            value={form.specialization ?? ''}
            onChange={(v) => setForm((prev) => ({ ...prev, specialization: v }))}
            options={subjectOptions}
            placeholder="- Pilih mapel -"
            emptyText="Belum ada mapel — tambahkan di Master Data."
          />
        }
      />

      <Phase1aFormDialog
        open={editTarget !== null}
        onOpenChange={(o) => { if (!o) setEditTarget(null); }}
        title={`Edit Tutor — ${editTarget?.user.name ?? ''}`}
        fields={EDIT_FIELDS}
        values={editForm}
        onChange={(name, value) => setEditForm((prev) => ({ ...prev, [name]: value }))}
        onSubmit={() => editMutation.mutate()}
        isSubmitting={editMutation.isPending}
        submitLabel="Simpan Perubahan"
        excludeUserId={editTarget?.user.id}
        extra={
          <Phase1aSelectField
            id="tutor-spec-edit"
            label="Spesialisasi / Mapel"
            value={editForm.specialization ?? ''}
            onChange={(v) => setEditForm((prev) => ({ ...prev, specialization: v }))}
            options={subjectOptions}
            placeholder="- Pilih mapel -"
            emptyText="Belum ada mapel — tambahkan di Master Data."
          />
        }
      />

      <ImportDialog
        entity="tutors"
        open={importOpen}
        onOpenChange={setImportOpen}
        invalidateKeys={['tutors']}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => { if (!o) setDeleteTarget(null); }}
        title={`Hapus tutor ${deleteTarget?.user.name ?? ''}?`}
        description="Keanggotaan kelompok dilepas dan jadwal/sesi yang menunjuk tutor ini jadi 'tutor menyusul'. Tutor yang sudah punya riwayat absensi atau payroll tidak bisa dihapus — nonaktifkan saja."
        confirmLabel="Hapus Tutor"
        pending={deleteMutation.isPending}
        onConfirm={() => deleteMutation.mutate()}
      />
    </div>
  );
}
