"use client";
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ChevronDown, ChevronRight, Users } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { ComboboxField } from '@/components/shared/combobox-field';
import { Button } from '@/components/ui/button';
import { apiFetch } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth-store';
import type { AttendanceRecap, AttendanceStatus } from '@/lib/phase1d-types';
import { ATTENDANCE_LABELS } from '@/lib/phase1d-types';
import type { GroupListItem } from '@/lib/phase1b-types';
import { fmtDateTime } from '@/lib/phase1c-types';

interface PersonOpt { id: string; user: { name: string; avatarUrl?: string | null } }

/** Warna sel matrix — selaras pill absensi di tempat lain: H hijau, T kuning, S oranye, I biru, A merah. */
const CELL_STYLE: Record<AttendanceStatus, { letter: string; cls: string }> = {
  HADIR: { letter: 'H', cls: 'border-green-600/40 bg-green-600/15 text-green-700 dark:text-green-400' },
  TERLAMBAT: { letter: 'T', cls: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-400' },
  SAKIT: { letter: 'S', cls: 'border-orange-500/40 bg-orange-500/15 text-orange-700 dark:text-orange-400' },
  IZIN: { letter: 'I', cls: 'border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-400' },
  ALFA: { letter: 'A', cls: 'border-red-600/40 bg-red-600/15 text-red-700 dark:text-red-400' },
};

/**
 * Rekap attendance 4 dimensi (admin): filter siswa/kelompok/tutor/periode.
 * Detail dikelompokkan per sesi — klik baris sesi untuk melihat siapa saja
 * yang hadir/absen pada tanggal tersebut.
 */
export function AttendanceRecapBox() {
  const roles = useAuthStore((s) => s.user?.roles ?? []);
  // Filter daftar orang memerlukan people.view — tutor/ortu tidak punya (403).
  const canPickPeople = roles.includes('ADMIN_ACADEMIC') || roles.includes('OWNER') || roles.includes('ADMIN_FINANCE');
  const [f, setF] = useState({ studentId: '', groupId: '', tutorId: '', from: '', to: '' });
  // Rekap tidak auto-load — user wajib memilih filter/tanggal lalu klik
  // "Tampilkan" supaya data besar tidak langsung turun semua.
  const [applied, setApplied] = useState<{ studentId: string; groupId: string; tutorId: string; from: string; to: string } | null>(null);

  const params = new URLSearchParams();
  if (applied) {
    if (applied.studentId) params.set('studentId', applied.studentId);
    if (applied.groupId) params.set('groupId', applied.groupId);
    if (applied.tutorId) params.set('tutorId', applied.tutorId);
    if (applied.from) params.set('from', new Date(applied.from).toISOString());
    if (applied.to) params.set('to', new Date(applied.to).toISOString());
  }
  const qs = params.toString();

  const q = useQuery({
    queryKey: ['attendance-recap', qs],
    queryFn: () => apiFetch<AttendanceRecap>(`/attendance/recap${qs ? `?${qs}` : ''}`),
    enabled: applied !== null,
  });
  const filterReady = !!(f.studentId || f.groupId || f.tutorId || f.from || f.to);
  const stale = { staleTime: 5 * 60 * 1000, retry: 1 };
  const studentsQ = useQuery({ queryKey: ['recap-opt-students'], queryFn: () => apiFetch<PersonOpt[]>('/students'), ...stale, enabled: canPickPeople });
  const tutorsQ = useQuery({ queryKey: ['recap-opt-tutors'], queryFn: () => apiFetch<PersonOpt[]>('/tutors'), ...stale, enabled: canPickPeople });
  const groupsQ = useQuery({ queryKey: ['recap-opt-groups'], queryFn: () => apiFetch<GroupListItem[]>('/groups'), ...stale });

  // Matrix buku-absensi: baris = siswa, kolom = sesi — pola kehadiran
  // terbaca sekilas tanpa membuka kartu satu per satu.
  const rows = q.data?.rows ?? [];
  const sessionMap = new Map<string, { id: string; startsAt: string; groupName: string; tutorName: string | null }>();
  const studentMap = new Map<string, { id: string; name: string }>();
  const cellMap = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    sessionMap.set(r.session.id, {
      id: r.session.id,
      startsAt: r.session.startsAt,
      groupName: r.session.group?.name ?? '',
      tutorName: r.session.tutor?.user?.name ?? null,
    });
    studentMap.set(r.studentId, { id: r.studentId, name: r.student?.user?.name ?? '—' });
    cellMap.set(`${r.studentId}|${r.session.id}`, r);
  }
  const sessionsList = [...sessionMap.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const studentsList = [...studentMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  // Ringkasan per siswa: hadir+terlambat dihitung hadir untuk persentase.
  const studentStats = new Map<string, { hadir: number; total: number }>();
  for (const s of studentsList) {
    let hadir = 0;
    let total = 0;
    for (const ses of sessionsList) {
      const cell = cellMap.get(`${s.id}|${ses.id}`);
      if (cell) {
        total += 1;
        if (cell.status === 'HADIR' || cell.status === 'TERLAMBAT') hadir += 1;
      }
    }
    studentStats.set(s.id, { hadir, total });
  }
  // Ringkasan per sesi: berapa hadir dari tercatat — baris bawah matrix.
  const sessionStats = new Map<string, { hadir: number; total: number }>();
  for (const ses of sessionsList) {
    let hadir = 0;
    let total = 0;
    for (const st of studentsList) {
      const cell = cellMap.get(`${st.id}|${ses.id}`);
      if (cell) {
        total += 1;
        if (cell.status === 'HADIR' || cell.status === 'TERLAMBAT') hadir += 1;
      }
    }
    sessionStats.set(ses.id, { hadir, total });
  }

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-xl font-semibold tracking-tight">Rekap Kehadiran</h2>
        <p className="text-sm text-muted-foreground">Pilih siswa / kelompok / rentang tanggal, lalu tampilkan rekapnya — pola kehadiran terbaca sekilas dalam matrix buku-absensi.</p>
      </div>
      <Card className="border-brand-blue-200/60 bg-brand-blue-50/40 dark:border-brand-blue-900 dark:bg-brand-blue-950/20">
        <CardContent className="flex flex-col gap-3 pt-4">
          <p className="text-sm font-medium">Pilih data yang direkap</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {canPickPeople ? (
              <ComboboxField
                id="recap-student"
                label="Siswa"
                value={f.studentId}
                onChange={(v) => setF({ ...f, studentId: v })}
                options={(studentsQ.data ?? []).map((s) => ({ value: s.id, label: s.user.name, imageUrl: s.user.avatarUrl }))}
                placeholder="Semua siswa"
              />
            ) : null}
            <ComboboxField
              id="recap-group"
              label="Kelompok"
              value={f.groupId}
              onChange={(v) => setF({ ...f, groupId: v })}
              options={(groupsQ.data ?? []).map((g) => ({ value: g.id, label: g.name }))}
              placeholder="Semua kelompok"
            />
            {canPickPeople ? (
              <ComboboxField
                id="recap-tutor"
                label="Tutor"
                value={f.tutorId}
                onChange={(v) => setF({ ...f, tutorId: v })}
                options={(tutorsQ.data ?? []).map((t) => ({ value: t.id, label: t.user.name, imageUrl: t.user.avatarUrl }))}
                placeholder="Semua tutor"
              />
            ) : null}
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs font-medium">Dari tanggal</Label>
              <Input type="date" className="h-9" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs font-medium">Sampai tanggal</Label>
              <Input type="date" className="h-9" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
            </div>
            <div className="flex items-end gap-2">
              <Button size="sm" className="h-9" disabled={!filterReady} onClick={() => setApplied({ ...f })}>
                Tampilkan Rekap
              </Button>
              {applied || filterReady ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-9"
                  onClick={() => { setF({ studentId: '', groupId: '', tutorId: '', from: '', to: '' }); setApplied(null); }}
                >
                  Reset
                </Button>
              ) : null}
            </div>
          </div>
          {!applied ? (
            <p className="text-xs text-muted-foreground">Boleh memilih beberapa sekaligus — mis. kelompok + rentang tanggal — rekap tidak dimuat sebelum Anda memilih.</p>
          ) : null}
        </CardContent>
      </Card>
      {q.isLoading ? <Skeleton className="h-20 w-full" /> : null}
      {q.data ? (
        <div className="flex flex-wrap gap-2">
          <Badge variant="secondary">Total {q.data.total}</Badge>
          {Object.entries(q.data.byStatus).map(([s, n]) => (
            <Badge key={s} variant="outline">{ATTENDANCE_LABELS[s as keyof typeof ATTENDANCE_LABELS] ?? s}: {n}</Badge>
          ))}
        </div>
      ) : null}
      {q.data && sessionsList.length === 0 ? (
        <Card><CardContent className="flex items-center gap-3 py-8 text-sm text-muted-foreground"><Users className="size-4" /> Belum ada catatan absensi untuk filter ini.</CardContent></Card>
      ) : null}
      {q.data && sessionsList.length > 0 ? (
        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    <th className="sticky left-0 z-10 min-w-40 bg-muted/95 px-3 py-2 text-left font-medium">
                      Siswa
                    </th>
                    {sessionsList.map((ses) => {
                      const d = new Date(ses.startsAt);
                      return (
                        <th key={ses.id} className="min-w-14 px-1 py-2 text-center font-medium" title={`${ses.groupName}${ses.tutorName ? ` — ${ses.tutorName}` : ''}`}>
                          <div className="text-xs leading-tight">{d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })}</div>
                          <div className="max-w-16 truncate text-[10px] font-normal text-muted-foreground">{ses.groupName}</div>
                        </th>
                      );
                    })}
                    <th className="min-w-20 px-2 py-2 text-center font-medium">
                      <div className="text-xs leading-tight">Hadir</div>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {studentsList.map((st) => {
                    const stat = studentStats.get(st.id) ?? { hadir: 0, total: 0 };
                    const pct = stat.total ? Math.round((stat.hadir / stat.total) * 100) : 0;
                    return (
                      <tr key={st.id} className="border-b last:border-0 hover:bg-muted/30">
                        <td className="sticky left-0 z-10 bg-background px-3 py-1.5">
                          <span className="line-clamp-1 font-medium">{st.name}</span>
                        </td>
                        {sessionsList.map((ses) => {
                          const cell = cellMap.get(`${st.id}|${ses.id}`);
                          const style = cell ? CELL_STYLE[cell.status] : undefined;
                          return (
                            <td key={ses.id} className="px-1 py-1.5 text-center">
                              {cell && style ? (
                                <span
                                  className={`inline-flex size-7 items-center justify-center rounded-md border text-xs font-semibold ${style.cls}`}
                                  title={`${ATTENDANCE_LABELS[cell.status] ?? cell.status}${cell.note ? ` — ${cell.note}` : ''}`}
                                >
                                  {style.letter}
                                </span>
                              ) : (
                                <span className="text-muted-foreground/40">·</span>
                              )}
                            </td>
                          );
                        })}
                        <td className="px-2 py-1.5 text-center">
                          <div className={`text-xs font-semibold tabular-nums ${pct >= 80 ? 'text-green-700 dark:text-green-400' : pct >= 60 ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400'}`}>
                            {pct}%
                          </div>
                          <div className="text-[10px] tabular-nums text-muted-foreground">
                            {stat.hadir}/{stat.total}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t bg-muted/40">
                    <td className="sticky left-0 z-10 bg-muted/95 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                      Hadir per sesi
                    </td>
                    {sessionsList.map((ses) => {
                      const stat = sessionStats.get(ses.id) ?? { hadir: 0, total: 0 };
                      return (
                        <td key={ses.id} className="px-1 py-1.5 text-center text-[11px] tabular-nums text-muted-foreground">
                          {stat.hadir}/{stat.total}
                        </td>
                      );
                    })}
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-2">
              {(Object.keys(CELL_STYLE) as Array<keyof typeof CELL_STYLE>).map((k) => (
                <span key={k} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span className={`inline-flex size-5 items-center justify-center rounded border text-[10px] font-semibold ${CELL_STYLE[k].cls}`}>
                    {CELL_STYLE[k].letter}
                  </span>
                  {ATTENDANCE_LABELS[k] ?? k}
                </span>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
