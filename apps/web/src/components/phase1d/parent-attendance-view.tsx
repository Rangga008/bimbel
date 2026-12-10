"use client";
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarCheck } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { apiFetch } from '@/lib/api-client';
import { cn } from '@/lib/utils';
import { WeekStrip } from '@/components/shared/week-strip';
import type { AttendanceRow, AttendanceStatus, ParentAttendanceRecap } from '@/lib/phase1d-types';
import { ATTENDANCE_LABELS } from '@/lib/phase1d-types';

const DAY_NAMES = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];

const STATUS_STYLE: Record<AttendanceStatus, string> = {
  HADIR: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/40',
  TERLAMBAT: 'bg-amber-500/15 text-amber-700 border-amber-500/40',
  IZIN: 'bg-sky-500/15 text-sky-700 border-sky-500/40',
  SAKIT: 'bg-violet-500/15 text-violet-700 border-violet-500/40',
  ALFA: 'bg-red-500/15 text-red-700 border-red-500/40',
};


function dayKey(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}


export interface MergedRow extends AttendanceRow {
  childName: string;
}

/** Chip ringkasan status — jumlah per status dengan warna statusnya. */
function StatusChip({ status, count }: { status: AttendanceStatus; count: number }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs', STATUS_STYLE[status])}>
      <span className="font-semibold tabular-nums">{count}</span> {ATTENDANCE_LABELS[status]}
    </span>
  );
}

/**
 * Riwayat kehadiran model aplikasi — strip minggu (titik = ada catatan) lalu
 * kartu per catatan: jam, nama anak, kelompok, tutor, badge status berwarna.
 * Dipakai halaman ortu (semua anak) maupun siswa (milik sendiri).
 */
export function MergedAttendanceCalendar({ rows }: { rows: MergedRow[] }) {
  const [pickedKey, setPickedKey] = useState<string | null>(null);

  const byDay = useMemo(() => {
    const m = new Map<string, MergedRow[]>();
    for (const r of rows) {
      const k = dayKey(new Date(r.session.startsAt));
      m.set(k, [...(m.get(k) ?? []), r]);
    }
    for (const arr of m.values()) arr.sort((a, b) => a.session.startsAt.localeCompare(b.session.startsAt));
    return m;
  }, [rows]);

  // Bawaan: tanggal catatan terbaru — pengguna langsung melihat isi, bukan hari kosong.
  const latestKey = useMemo(() => {
    let max = '';
    for (const r of rows) {
      const k = dayKey(new Date(r.session.startsAt));
      if (k > max) max = k;
    }
    return max || dayKey(new Date());
  }, [rows]);

  const selectedKey = pickedKey ?? latestKey;
  const [sy, sm, sd] = selectedKey.split('-').map(Number);
  const selectedDate = new Date(sy, sm - 1, sd);
  const dayRows = byDay.get(selectedKey) ?? [];

  const fullLabel = selectedDate.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  return (
    <div className="flex flex-col gap-3">
      <WeekStrip
        selected={selectedDate}
        onSelect={(d) => setPickedKey(dayKey(d))}
        dotKeys={new Set(byDay.keys())}
      />
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">{dayRows.length} catatan</span> pada {fullLabel}
      </p>
      {dayRows.length === 0 ? (
        <p className="rounded-md border border-dashed py-6 text-center text-sm text-muted-foreground">
          Tidak ada catatan di hari ini — titik biru menandai hari yang punya catatan.
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        {dayRows.map((r) => (
          <div key={r.id} className="flex items-stretch gap-3 rounded-xl border p-3">
            <div className="flex w-12 shrink-0 flex-col items-center">
              <span className="rounded-md bg-brand-blue-600 px-1.5 py-0.5 text-[11px] font-semibold text-white">
                {new Date(r.session.startsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}
              </span>
              <span className="w-px flex-1 bg-brand-blue-200 dark:bg-brand-blue-800" />
              <span className="text-[11px] font-medium text-muted-foreground">
                {new Date(r.session.endsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}
              </span>
            </div>
            <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
              {r.childName ? <p className="truncate font-semibold leading-tight">{r.childName}</p> : null}
              <p className={cn('truncate text-xs text-muted-foreground', !r.childName && 'text-sm font-medium text-foreground')}>
                {r.session.group.name}
                {r.session.tutor ? ` · ${r.session.tutor.user.name}` : ''}
              </p>
              {r.note ? <p className="truncate text-xs text-muted-foreground">Catatan: {r.note}</p> : null}
            </div>
            <div className="flex shrink-0 items-center">
              <span className={cn('inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium', STATUS_STYLE[r.status])}>
                {ATTENDANCE_LABELS[r.status]}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function monthLabelId(ym: string) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
}

/** Rekap bulanan satu anak: hadir+terlambat dibanding sesi seharusnya. */
function ChildMonthlyRecap({ child }: { child: ParentAttendanceRecap['children'][number] }) {
  // Status per bulan dari baris absensi anak ini.
  const byMonth = useMemo(() => {
    const m = new Map<string, Partial<Record<AttendanceStatus, number>>>();
    for (const r of child.rows) {
      const ym = r.session.startsAt.slice(0, 7);
      const cur = m.get(ym) ?? {};
      cur[r.status] = (cur[r.status] ?? 0) + 1;
      m.set(ym, cur);
    }
    return m;
  }, [child.rows]);

  const expected = child.expected?.byMonth ?? {};
  const months = [...new Set([...byMonth.keys(), ...Object.keys(expected)])].sort().reverse();

  const totalPresent = (child.byStatus.HADIR ?? 0) + (child.byStatus.TERLAMBAT ?? 0);
  const totalExpected = child.expected?.total ?? child.total;
  const pct = totalExpected ? Math.min(100, Math.round((totalPresent / totalExpected) * 100)) : 0;

  return (
    <div className="flex flex-col gap-3">
      {/* Ringkas: hadir (HADIR+TERLAMBAT) dari sesi seharusnya. */}
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Total keseluruhan</p>
        <Badge variant="secondary">
          {totalPresent}/{totalExpected} sesi hadir · {pct}%
        </Badge>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} />
      </div>

      {months.length === 0 ? (
        <p className="py-4 text-center text-sm text-muted-foreground">
          Belum ada sesi untuk anak ini.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b bg-muted/50 text-muted-foreground">
                <th className="px-3 py-2 font-medium">Bulan</th>
                <th className="px-3 py-2 font-medium">Sesi</th>
                <th className="px-3 py-2 font-medium">Hadir</th>
                <th className="px-3 py-2 font-medium">Terlambat</th>
                <th className="px-3 py-2 font-medium">Izin</th>
                <th className="px-3 py-2 font-medium">Sakit</th>
                <th className="px-3 py-2 font-medium">Alfa</th>
                <th className="px-3 py-2 font-medium">%</th>
              </tr>
            </thead>
            <tbody>
              {months.map((ym) => {
                const st = byMonth.get(ym) ?? {};
                const exp = expected[ym] ?? 0;
                const present = (st.HADIR ?? 0) + (st.TERLAMBAT ?? 0);
                const denom = exp || (st.HADIR ?? 0) + (st.TERLAMBAT ?? 0) + (st.IZIN ?? 0) + (st.SAKIT ?? 0) + (st.ALFA ?? 0);
                const mpct = denom ? Math.min(100, Math.round((present / denom) * 100)) : 0;
                return (
                  <tr key={ym} className="border-b last:border-0">
                    <td className="px-3 py-2 font-medium whitespace-nowrap">{monthLabelId(ym)}</td>
                    <td className="px-3 py-2 tabular-nums">{exp || '—'}</td>
                    <td className="px-3 py-2 tabular-nums text-emerald-700">{st.HADIR ?? 0}</td>
                    <td className="px-3 py-2 tabular-nums text-amber-700">{st.TERLAMBAT ?? 0}</td>
                    <td className="px-3 py-2 tabular-nums text-sky-700">{st.IZIN ?? 0}</td>
                    <td className="px-3 py-2 tabular-nums text-violet-700">{st.SAKIT ?? 0}</td>
                    <td className="px-3 py-2 tabular-nums text-red-700">{st.ALFA ?? 0}</td>
                    <td className="px-3 py-2">
                      <span className={cn(
                        'inline-block rounded px-1.5 py-0.5 font-semibold tabular-nums',
                        mpct >= 80 ? 'bg-emerald-500/15 text-emerald-700' : mpct >= 50 ? 'bg-amber-500/15 text-amber-700' : 'bg-red-500/15 text-red-700',
                      )}>
                        {mpct}%
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        “Sesi” = sesi kelompok yang sudah berlangsung bulan itu; selisih dengan
        total absen berarti sesi belum tercatat/absen belum diisi tutor.
      </p>
    </div>
  );
}

/** Halaman "Kehadiran" milik Orang Tua — riwayat harian dulu, lalu pilih anak
 *  untuk melihat rekap kehadiran per bulan (hadir vs sesi seharusnya). */
export function ParentAttendanceView() {
  const q = useQuery({ queryKey: ['attendance-children'], queryFn: () => apiFetch<ParentAttendanceRecap>('/attendance/mine-children') });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const mergedRows = useMemo<MergedRow[]>(
    () =>
      (q.data?.children ?? []).flatMap((c) =>
        c.rows.map((r) => ({ ...r, childName: c.student?.user?.name })),
      ),
    [q.data],
  );

  if (q.isLoading) return <Skeleton className="h-24 w-full" />;
  if (q.isError) {
    return <Card><CardContent className="py-10 text-center text-sm text-destructive">Gagal memuat kehadiran anak.</CardContent></Card>;
  }
  const children = q.data?.children ?? [];
  // Satu anak → langsung terpilih; multi-anak → ortu memilih dulu.
  const selected = children.find((c) => c.student.id === (selectedId ?? (children.length === 1 ? children[0].student.id : ''))) ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Kehadiran</h1>
        <p className="text-sm text-muted-foreground">
          Ketuk tanggal bertitik untuk melihat catatan hari itu; pilih anak di bawahnya untuk rekap per bulan.
        </p>
      </div>
      {children.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">Belum ada data kehadiran untuk anak Anda.</CardContent></Card>
      ) : null}
      {children.length > 0 ? (
        <>
          {/* 1) Kalender gabungan semua anak — tampil pertama. */}
          <Card>
            <CardContent className="flex flex-col gap-3 py-4">
              <p className="flex items-center gap-2 font-medium">
                <CalendarCheck className="size-4 text-muted-foreground" />
                Riwayat semua anak
              </p>
              <MergedAttendanceCalendar rows={mergedRows} />
              {mergedRows.length === 0 ? (
                <p className="text-sm text-muted-foreground">Belum ada absensi tercatat.</p>
              ) : null}
            </CardContent>
          </Card>

          {/* 2) Pilih anak — rekap bulanan baru tampil setelah dipilih. */}
          <Card>
            <CardContent className="flex flex-col gap-3 py-4">
              <p className="text-sm font-medium">Pilih siswa</p>
              <div className="flex flex-wrap gap-2">
                {children.map((c) => (
                  <Button
                    key={c.student.id}
                    size="sm"
                    variant={selected?.student.id === c.student.id ? 'default' : 'outline'}
                    onClick={() => setSelectedId(c.student.id)}
                  >
                    {c.student?.user?.name}
                  </Button>
                ))}
              </div>
              {selected ? (
                <div className="border-t pt-3">
                  <ChildMonthlyRecap child={selected} />
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  Pilih salah satu anak untuk melihat rekap kehadiran per bulannya.
                </p>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </div>
  );
}

interface AttendanceRecapSelf {
  total: number;
  byStatus: Partial<Record<AttendanceStatus, number>>;
  rows: AttendanceRow[];
}

/** Halaman "Kehadiran" milik Siswa — ringkasan status + riwayat harian. */
export function StudentAttendanceView() {
  const q = useQuery({
    queryKey: ['attendance-mine'],
    queryFn: () => apiFetch<AttendanceRecapSelf>('/attendance/mine-student'),
  });

  if (q.isLoading) return <Skeleton className="h-24 w-full" />;
  if (q.isError) {
    return <Card><CardContent className="py-10 text-center text-sm text-destructive">Gagal memuat kehadiran Anda.</CardContent></Card>;
  }
  const data = q.data;
  const rows: MergedRow[] = (data?.rows ?? []).map((r) => ({ ...r, childName: '' }));
  const pct = data && data.total ? Math.round(((data.byStatus.HADIR ?? 0) / data.total) * 100) : 0;

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Kehadiran</h1>
        <p className="text-sm text-muted-foreground">Rekap absensi Anda — ketuk tanggal bertitik untuk detail sesi.</p>
      </div>
      <Card>
        <CardContent className="flex flex-col gap-2 py-4">
          <div className="flex items-center justify-between gap-2">
            <p className="font-medium">Ringkasan</p>
            <Badge variant="secondary">{data?.byStatus.HADIR ?? 0}/{data?.total ?? 0} hadir · {pct}%</Badge>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(Object.keys(STATUS_STYLE) as AttendanceStatus[]).map((s) =>
              (data?.byStatus[s] ?? 0) > 0 ? <StatusChip key={s} status={s} count={data!.byStatus[s]!} /> : null,
            )}
            {(data?.total ?? 0) === 0 ? <span className="text-xs text-muted-foreground">Belum ada absensi tercatat.</span> : null}
          </div>
        </CardContent>
      </Card>
      {rows.length > 0 ? (
        <Card>
          <CardContent className="flex flex-col gap-3 py-4">
            <p className="flex items-center gap-2 font-medium">
              <CalendarCheck className="size-4 text-muted-foreground" />
              Riwayat kehadiran
            </p>
            <MergedAttendanceCalendar rows={rows} />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
