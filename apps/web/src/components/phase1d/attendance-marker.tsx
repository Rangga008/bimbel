"use client";
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { apiFetch, ApiError } from '@/lib/api-client';
import { UserAvatar } from '@/components/shared/user-avatar';
import { useAuthStore } from '@/stores/auth-store';
import { fmtDateTime } from '@/lib/phase1c-types';
import type { SessionItem } from '@/lib/phase1c-types';
import { WeekStrip, dayKey } from '@/components/shared/week-strip';
import { SessionRosterEditor } from '@/components/shared/session-roster-editor';
import type { AttendanceRoster, AttendanceStatus } from '@/lib/phase1d-types';
import { ATTENDANCE_LABELS, ATTENDANCE_STATUSES } from '@/lib/phase1d-types';
import { cn } from '@/lib/utils';
import { Check } from 'lucide-react';

function errMsg(e: unknown, fallback: string) {
  return e instanceof ApiError ? e.message : fallback;
}

/** Urutan & gaya pill status — H hijau, T kuning, S oranye, I biru, A merah (model aplikasi). */
const PILL_ORDER: AttendanceStatus[] = ['HADIR', 'TERLAMBAT', 'SAKIT', 'IZIN', 'ALFA'];
const PILL_STYLE: Record<AttendanceStatus, { letter: string; active: string }> = {
  HADIR: { letter: 'H', active: 'border-green-600 bg-green-600 text-white' },
  TERLAMBAT: { letter: 'T', active: 'border-amber-500 bg-amber-500 text-white' },
  SAKIT: { letter: 'S', active: 'border-orange-500 bg-orange-500 text-white' },
  IZIN: { letter: 'I', active: 'border-sky-500 bg-sky-500 text-white' },
  ALFA: { letter: 'A', active: 'border-red-600 bg-red-600 text-white' },
};

/** Toggle cepat H/T/S/I/A per baris — ketuk sekali langsung terpilih. */
function StatusPills({
  value,
  onChange,
  disabled,
}: {
  value: AttendanceStatus;
  onChange: (s: AttendanceStatus) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {PILL_ORDER.map((s) => {
        const cfg = PILL_STYLE[s];
        const active = value === s;
        return (
          <button
            key={s}
            type="button"
            title={ATTENDANCE_LABELS[s]}
            aria-label={ATTENDANCE_LABELS[s]}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onChange(s)}
            className={cn(
              'flex size-9 items-center justify-center rounded-full border text-sm font-semibold transition-colors',
              active
                ? cfg.active
                : 'border-input bg-background text-muted-foreground hover:bg-muted',
              disabled && 'cursor-not-allowed opacity-60',
            )}
          >
            {cfg.letter}
          </button>
        );
      })}
    </div>
  );
}

function AttendanceMarkerInner({ sessionsEndpoint }: { sessionsEndpoint: string }) {
  const qc = useQueryClient();
  const roles = useAuthStore((s) => s.user?.roles ?? []);
  const isAdmin = roles.includes('ADMIN_ACADEMIC') || roles.includes('OWNER');
  const isTutor = roles.includes('TUTOR');
  const searchParams = useSearchParams();
  const paramSession = searchParams.get('session') ?? '';
  const [sessionId, setSessionId] = useState(paramSession);
  const [draft, setDraft] = useState<Record<string, { status: AttendanceStatus; note: string }>>({});

  // Picker ala aplikasi: strip minggu + chip sesi horizontal per hari.
  const [selectedDay, setSelectedDay] = useState(() => new Date());
  const pickerFrom = new Date(selectedDay.getFullYear(), selectedDay.getMonth() - 1, 1).toISOString();
  const pickerTo = new Date(selectedDay.getFullYear(), selectedDay.getMonth() + 2, 0, 23, 59, 59).toISOString();
  const pickerSep = sessionsEndpoint.includes('?') ? '&' : '?';
  const sessionsQ = useQuery({
    queryKey: ['attendance-picker', sessionsEndpoint, selectedDay.getFullYear(), selectedDay.getMonth()],
    queryFn: () => apiFetch<SessionItem[]>(`${sessionsEndpoint}${pickerSep}from=${pickerFrom}&to=${pickerTo}&take=500`),
  });
  const byDay = useMemo(() => {
    const map = new Map<string, SessionItem[]>();
    for (const s of sessionsQ.data ?? []) {
      const key = dayKey(new Date(s.startsAt));
      const arr = map.get(key) ?? [];
      arr.push(s);
      map.set(key, arr);
    }
    for (const arr of map.values()) arr.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    return map;
  }, [sessionsQ.data]);
  const daySessions = byDay.get(dayKey(selectedDay)) ?? [];

  // Filter kelompok — admin menghadapi belasan chip sesi per hari; memilih
  // kelompok dulu mempersempit strip. Opsi diambil dari sesi yang termuat
  // (kelompok yang memang punya sesi di rentang ini). Hanya ditampilkan
  // bila benar-benar ada lebih dari satu kelompok — tutor satu kelompok
  // tidak butuh kontrol tambahan.
  const [groupFilter, setGroupFilter] = useState('');
  const groupOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const arr of byDay.values()) {
      for (const s of arr) if (!map.has(s.groupId)) map.set(s.groupId, s.group.name);
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [byDay]);
  const visibleSessions = groupFilter
    ? daySessions.filter((s) => s.groupId === groupFilter)
    : daySessions;

  // Deep-link dari kartu jadwal (/tutor/absensi?session=...) — sinkron juga saat
  // berpindah antar sesi tanpa unmount (next/link client-side navigation).
  useEffect(() => {
    if (paramSession) {
      setSessionId(paramSession);
      setDraft({});
    }
  }, [paramSession]);

  const rosterQ = useQuery({
    queryKey: ['attendance-roster', sessionId],
    queryFn: () => apiFetch<AttendanceRoster>(`/sessions/${sessionId}/attendance`),
    enabled: !!sessionId,
  });

  // Strip mengikuti tanggal sesi yang sedang dimuat — datang dari deep-link
  // jadwal bisa berada di minggu/bulan lain.
  const sessionDateIso = rosterQ.data?.session.startsAt;
  useEffect(() => {
    if (!sessionDateIso) return;
    const d = new Date(sessionDateIso);
    setSelectedDay((cur) => (dayKey(cur) === dayKey(d) ? cur : new Date(d.getFullYear(), d.getMonth(), d.getDate())));
  }, [sessionDateIso]);

  const saveM = useMutation({
    mutationFn: () =>
      apiFetch(`/sessions/${sessionId}/attendance`, {
        method: 'POST',
        body: {
          items: (rosterQ.data?.members ?? []).map((m) => ({
            studentId: m.studentId,
            status: draft[m.studentId]?.status ?? m.attendance?.status ?? 'HADIR',
            note: draft[m.studentId]?.note || undefined,
          })),
        },
      }),
    onSuccess: () => {
      toast.success('Absensi sesi tersimpan.');
      setDraft({});
      qc.invalidateQueries({ queryKey: ['attendance-roster', sessionId] });
      qc.invalidateQueries({ queryKey: ['attendance-recap'] });
    },
    onError: (e) => toast.error(errMsg(e, 'Gagal menyimpan absensi.')),
  });

  // Kehadiran tutor per sesi (absen tutor mengajar) — memengaruhi payroll.
  const [tutorDraft, setTutorDraft] = useState<{ status: AttendanceStatus; note: string } | null>(null);
  const tutorPresenceM = useMutation({
    mutationFn: () =>
      apiFetch(`/sessions/${sessionId}/tutor-attendance`, {
        method: 'PUT',
        body: { status: tutorDraft?.status ?? 'HADIR', note: tutorDraft?.note || undefined },
      }),
    onSuccess: () => {
      toast.success('Kehadiran tutor tersimpan.');
      setTutorDraft(null);
      qc.invalidateQueries({ queryKey: ['attendance-roster', sessionId] });
    },
    onError: (e) => toast.error(errMsg(e, 'Gagal menyimpan kehadiran tutor.')),
  });

  // Tutor melaporkan berhalangan — sesi ditandai + WA terkirim ke ortu.
  const [absenceReason, setAbsenceReason] = useState('');
  const [absenceOpen, setAbsenceOpen] = useState(false);
  const absenceM = useMutation({
    mutationFn: () =>
      apiFetch<{ notified: number; recipients: number }>(`/sessions/${sessionId}/tutor-absence`, {
        method: 'POST',
        body: { reason: absenceReason.trim() },
      }),
    onSuccess: (r) => {
      toast.success(`Laporan tersimpan — ${r.notified} pesan WA dikirim ke orang tua.`);
      setAbsenceOpen(false);
      setAbsenceReason('');
      qc.invalidateQueries({ queryKey: ['session-calendar'] });
      qc.invalidateQueries({ queryKey: ['session-day-board'] });
      qc.invalidateQueries({ queryKey: ['sessions'] });
      qc.invalidateQueries({ queryKey: ['attendance-roster', sessionId] });
    },
    onError: (e) => toast.error(errMsg(e, 'Gagal mengirim laporan.')),
  });

  // Tutor hanya bisa mengumpulkan absensi SEKALI per sesi — sesudahnya
  // terkunci; koreksi menjadi kewenangan Admin Academic/Owner.
  const alreadyMarked = (rosterQ.data?.members ?? []).some((m) => m.attendance);
  const locked = alreadyMarked && !isAdmin;

  const groupName = rosterQ.data?.group.name ?? '';

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Absensi</h1>
        <p className="text-sm text-muted-foreground">Ketuk tanggal bertitik lalu ketuk chip sesinya — atau datang langsung dari tombol Absen di halaman Jadwal/Sesi.</p>
      </div>
      {locked ? (
        <Card><CardContent className="py-3 text-sm text-amber-700 dark:text-amber-400">
          Absensi sesi ini sudah dikumpulkan dan terkunci. Koreksi hanya bisa dilakukan oleh Admin Academic.
        </CardContent></Card>
      ) : null}
      <Card>
        <CardContent className="p-3 sm:p-4">
          <WeekStrip selected={selectedDay} onSelect={setSelectedDay} dotKeys={new Set(byDay.keys())} />
        </CardContent>
      </Card>
      {sessionsQ.data && daySessions.length === 0 ? (
        <p className="text-sm text-muted-foreground">Tidak ada sesi di tanggal ini — titik biru menandai hari yang punya sesi.</p>
      ) : null}
      {daySessions.length > 0 ? (
        <div className="flex flex-col gap-2">
          {groupOptions.length > 1 ? (
            <div className="flex items-center gap-2">
              <label htmlFor="absensi-group-filter" className="shrink-0 text-xs font-medium text-muted-foreground">
                Kelompok
              </label>
              <select
                id="absensi-group-filter"
                value={groupFilter}
                onChange={(e) => setGroupFilter(e.target.value)}
                className="h-8 w-56 max-w-full rounded-md border bg-background px-2 text-sm"
              >
                <option value="">Semua kelompok ({daySessions.length} sesi)</option>
                {groupOptions.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name} ({daySessions.filter((s) => s.groupId === id).length})
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {visibleSessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">Tidak ada sesi kelompok ini di tanggal tersebut.</p>
          ) : null}
          <div className="flex gap-2 overflow-x-auto pb-1">
            {visibleSessions.map((s) => {
            const active = s.id === sessionId;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => { setSessionId(s.id); setDraft({}); }}
                className={cn(
                  'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                  active ? 'border-brand-blue-600 bg-brand-blue-600 text-white' : 'hover:bg-muted',
                )}
              >
                {active ? <Check className="size-3.5" /> : null}
                {s.group.name} · {new Date(s.startsAt).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}
              </button>
            );
            })}
          </div>
        </div>
      ) : null}
      {!sessionId ? (
        <Card><CardContent className="py-6 text-center text-sm text-muted-foreground">Belum ada sesi dipilih — ketuk tanggal bertitik, lalu ketuk chip sesinya.</CardContent></Card>
      ) : null}
      {sessionId && rosterQ.isLoading ? <Skeleton className="h-24 w-full" /> : null}
      {rosterQ.data ? (
        <Card>
          <CardHeader><CardTitle className="text-base">{rosterQ.data.group.name} — {fmtDateTime(rosterQ.data.session.startsAt)}</CardTitle></CardHeader>
          <CardContent className="flex flex-col gap-3">
            {rosterQ.data.tutor ? (
              <div className="flex flex-col gap-2 rounded-md border border-brand-blue-200 bg-brand-blue-50/40 p-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <UserAvatar name={rosterQ.data.tutor.name} avatarUrl={rosterQ.data.tutor.avatarUrl} className="size-9 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{rosterQ.data.tutor.name} <span className="text-xs font-normal text-muted-foreground">(kehadiran tutor — memengaruhi payroll)</span></p>
                    {rosterQ.data.tutorAttendance ? (
                      <p className="text-xs text-muted-foreground">Tersimpan: {ATTENDANCE_LABELS[rosterQ.data.tutorAttendance.status] ?? rosterQ.data.tutorAttendance.status}</p>
                    ) : (
                      <p className="text-xs text-muted-foreground">Belum diisi — otomatis HADIR saat absen siswa disimpan</p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPills
                    disabled={locked}
                    value={tutorDraft?.status ?? rosterQ.data.tutorAttendance?.status ?? 'HADIR'}
                    onChange={(s) => setTutorDraft({ status: s, note: tutorDraft?.note ?? rosterQ.data.tutorAttendance?.note ?? '' })}
                  />
                  <Input
                    className="h-9 min-w-36 flex-1"
                    placeholder="Catatan (opsional)"
                    disabled={locked}
                    value={tutorDraft?.note ?? ''}
                    onChange={(e) => setTutorDraft({ status: tutorDraft?.status ?? rosterQ.data.tutorAttendance?.status ?? 'HADIR', note: e.target.value })}
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={tutorPresenceM.isPending || !tutorDraft || locked}
                    onClick={() => tutorPresenceM.mutate()}
                  >
                    {tutorPresenceM.isPending ? 'Menyimpan...' : 'Simpan'}
                  </Button>
                </div>
              </div>
            ) : null}
            {isTutor && rosterQ.data.tutor && rosterQ.data.session.status === 'SCHEDULED' ? (
              <div className="rounded-md border border-amber-300/60 bg-amber-50/50 p-3 dark:border-amber-500/30 dark:bg-amber-500/10">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-amber-800 dark:text-amber-200">
                    Tidak bisa hadir di sesi ini? Laporkan — orang tua siswa otomatis diberi tahu lewat WhatsApp.
                  </p>
                  <Button variant="outline" size="sm" onClick={() => setAbsenceOpen(true)}>
                    Lapor Berhalangan
                  </Button>
                </div>
                {absenceOpen ? (
                  <form
                    className="mt-2 flex flex-col gap-2 sm:flex-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (absenceReason.trim().length < 3) { toast.error('Isi alasan berhalangan (mis. sakit).'); return; }
                      absenceM.mutate();
                    }}
                  >
                    <Input
                      placeholder="Alasan (mis. sakit, urusan keluarga)"
                      value={absenceReason}
                      onChange={(e) => setAbsenceReason(e.target.value)}
                      className="sm:flex-1"
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" disabled={absenceM.isPending}>
                        {absenceM.isPending ? 'Mengirim...' : 'Kirim & Beri Tahu Ortu'}
                      </Button>
                      <Button type="button" variant="ghost" size="sm" onClick={() => setAbsenceOpen(false)}>Batal</Button>
                    </div>
                  </form>
                ) : null}
              </div>
            ) : null}
            {rosterQ.data.session.status === 'SCHEDULED' ? (
              <details className="rounded-md border">
                <summary className="cursor-pointer px-3 py-2 text-sm font-medium hover:bg-muted/40">
                  Atur peserta sesi — centang siswa yang hadir di sesi ini, atau pindahkan ke sesi lain
                </summary>
                <div className="border-t p-3">
                  <SessionRosterEditor
                    sessionId={sessionId}
                    onChanged={() => setDraft({})}
                  />
                </div>
              </details>
            ) : null}
            {rosterQ.data.members.length === 0 ? (
              <p className="text-sm text-muted-foreground">Belum ada siswa yang dijadwalkan di sesi ini.</p>
            ) : null}
            {rosterQ.data.members.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {PILL_ORDER.map((s) => `${PILL_STYLE[s].letter} ${ATTENDANCE_LABELS[s]}`).join(' · ')} — semua siswa bawaan Hadir, ketuk hanya yang berbeda.
              </p>
            ) : null}
            {rosterQ.data.members.length > 0 && !locked ? (
              <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/30 px-3 py-2">
                <span className="text-xs font-medium text-muted-foreground">Cepat:</span>
                {ATTENDANCE_STATUSES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="rounded-full border px-2.5 py-1 text-xs hover:bg-muted"
                    onClick={() =>
                      setDraft((d) => {
                        const next = { ...d };
                        for (const m of rosterQ.data!.members) {
                          next[m.studentId] = {
                            status: s,
                            note: s === 'HADIR' ? '' : next[m.studentId]?.note ?? '',
                          };
                        }
                        return next;
                      })
                    }
                  >
                    Semua {ATTENDANCE_LABELS[s]}
                  </button>
                ))}
              </div>
            ) : null}
            {rosterQ.data.members.map((m) => {
              const cur = draft[m.studentId]?.status ?? m.attendance?.status ?? 'HADIR';
              return (
                <div key={m.studentId} className="flex flex-col gap-2 rounded-md border p-3">
                  <div className="flex flex-col gap-2 min-[420px]:flex-row min-[420px]:items-center">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <UserAvatar name={m.name} avatarUrl={m.avatarUrl} className="size-9 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{m.name}</p>
                        {m.attendance ? (
                          <p className="text-xs text-muted-foreground">Tersimpan: {ATTENDANCE_LABELS[m.attendance.status as AttendanceStatus] ?? m.attendance.status}</p>
                        ) : (
                          <p className="text-xs text-muted-foreground">Belum diisi</p>
                        )}
                      </div>
                    </div>
                    <StatusPills
                      disabled={locked}
                      value={cur}
                      onChange={(s) => setDraft((d) => ({ ...d, [m.studentId]: { status: s, note: d[m.studentId]?.note ?? '' } }))}
                    />
                  </div>
                  {cur !== 'HADIR' ? (
                    <Input
                      className="h-9"
                      placeholder="Catatan (opsional) — mis. izin urusan keluarga"
                      disabled={locked}
                      value={draft[m.studentId]?.note ?? m.attendance?.note ?? ''}
                      onChange={(e) => setDraft((d) => ({ ...d, [m.studentId]: { status: d[m.studentId]?.status ?? (m.attendance?.status as AttendanceStatus) ?? 'HADIR', note: e.target.value } }))}
                    />
                  ) : null}
                </div>
              );
            })}
            {!locked && rosterQ.data.members.length > 0 ? (
              <div className="sticky bottom-3 z-10 mt-1">
                <Button
                  className="h-12 w-full text-base shadow-lg"
                  disabled={saveM.isPending}
                  onClick={() => saveM.mutate()}
                >
                  {saveM.isPending ? 'Menyimpan...' : `Simpan Absen ${groupName}`}
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                {rosterQ.data.session.status === 'COMPLETED' ? <Badge variant="secondary">COMPLETED</Badge> : null}
              </div>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

/** Form input absensi 1 sesi penuh: pilih sesi -> isi semua siswa dengan toggle H/T/S/I/A.
 *  Mendukung deep-link ?session=<id> dari kartu jadwal. */
export function AttendanceMarker({ sessionsEndpoint }: { sessionsEndpoint: string }) {
  return (
    <Suspense fallback={<Skeleton className="h-40 w-full" />}>
      <AttendanceMarkerInner sessionsEndpoint={sessionsEndpoint} />
    </Suspense>
  );
}
