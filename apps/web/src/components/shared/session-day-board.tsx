"use client";
// Papan jadwal harian model aplikasi mobile: strip minggu (titik = ada sesi),
// lalu kartu sesi per hari — kolom jam vertikal, mapel, kelas, ruangan, tutor,
// plus shortcut "Absen" bila disediakan. Dipakai tutor (dan bisa dipakai peran lain).
import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { BookOpen, CalendarClock, ClipboardCheck, DoorOpen, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiErrorState } from "@/components/shared/api-error-state";
import { apiFetch } from "@/lib/api-client";
import type { SessionItem } from "@/lib/phase1c-types";
import { cn } from "@/lib/utils";
import { WeekStrip, dayKey } from "@/components/shared/week-strip";

const DAY_NAMES_FULL = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const MONTH_NAMES = [
	"Januari", "Februari", "Maret", "April", "Mei", "Juni",
	"Juli", "Agustus", "September", "Oktober", "November", "Desember",
];
function fmtTime(iso: string) {
	return new Date(iso).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
}

/** Mapel sesi: override sesi → mapel jadwal → mapel level/program kelompok → nama kelompok. */
export function sessionSubjectName(s: SessionItem): string {
	return (
		s.subject?.name ??
		s.schedule?.subject?.name ??
		s.group.level?.subject?.name ??
		s.group.program?.subject?.name ??
		s.group.name
	);
}

const STATUS_BADGE: Record<string, { variant: "secondary" | "outline" | "destructive"; label: string }> = {
	SCHEDULED: { variant: "secondary", label: "Terjadwal" },
	COMPLETED: { variant: "outline", label: "Selesai" },
	CANCELLED: { variant: "destructive", label: "Dibatalkan" },
};

/** Warna badge kehadiran — selaras dengan pill absensi (H hijau, T kuning, S oranye, I biru, A merah). */
const ATTEND_BADGE: Record<string, { letter: string; label: string; cls: string }> = {
	HADIR: { letter: "H", label: "Hadir", cls: "border-green-600/40 bg-green-600/10 text-green-700 dark:text-green-400" },
	TERLAMBAT: { letter: "T", label: "Terlambat", cls: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400" },
	SAKIT: { letter: "S", label: "Sakit", cls: "border-orange-500/40 bg-orange-500/10 text-orange-700 dark:text-orange-400" },
	IZIN: { letter: "I", label: "Izin", cls: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400" },
	ALFA: { letter: "A", label: "Alfa", cls: "border-red-600/40 bg-red-600/10 text-red-700 dark:text-red-400" },
};

export function SessionDayBoard({
	endpoint,
	title,
	subtitle,
	absenBasePath,
	showAttendance = false,
}: {
	endpoint: string;
	title: string;
	subtitle?: string;
	/** Bila diisi, kartu sesi menampilkan tombol Absen menuju `<base>?session=<id>`. */
	absenBasePath?: string;
	/** Tampilkan badge kehadiran dari attendanceMarks (siswa/ortu) + status "belum diabsen" untuk sesi lampau. */
	showAttendance?: boolean;
}) {
	const today = new Date();
	const todayKey = dayKey(today);
	const [selected, setSelected] = useState(() => new Date(today.getFullYear(), today.getMonth(), today.getDate()));
	const selectedKey = dayKey(selected);

	// Rentang fetch: bulan tanggal terpilih ± 1 bulan — navigasi minggu lintas bulan tetap tercakup.
	const from = new Date(selected.getFullYear(), selected.getMonth() - 1, 1).toISOString();
	const to = new Date(selected.getFullYear(), selected.getMonth() + 2, 0, 23, 59, 59).toISOString();
	const sep = endpoint.includes("?") ? "&" : "?";
	const q = useQuery({
		queryKey: ["session-day-board", endpoint, selected.getFullYear(), selected.getMonth()],
		queryFn: () => apiFetch<SessionItem[]>(`${endpoint}${sep}from=${from}&to=${to}&take=500`),
	});

	const byDay = useMemo(() => {
		const map = new Map<string, SessionItem[]>();
		for (const s of q.data ?? []) {
			const key = dayKey(new Date(s.startsAt));
			const arr = map.get(key) ?? [];
			arr.push(s);
			map.set(key, arr);
		}
		for (const arr of map.values()) arr.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
		return map;
	}, [q.data]);

	const daySessions = byDay.get(selectedKey) ?? [];

	const fullDateLabel = `${DAY_NAMES_FULL[selected.getDay()]}, ${selected.getDate()} ${MONTH_NAMES[selected.getMonth()]} ${selected.getFullYear()}`;

	return (
		<div className="flex flex-col gap-4">
			<div>
				<h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
				{subtitle ? <p className="text-sm text-muted-foreground">{subtitle}</p> : null}
			</div>

			<Card>
				<CardContent className="flex flex-col gap-3 p-3 sm:p-4">
					{q.isLoading ? <Skeleton className="h-16 w-full" /> : null}
					{q.isError ? <ApiErrorState error={q.error} onRetry={() => q.refetch()} /> : null}
					<WeekStrip selected={selected} onSelect={setSelected} dotKeys={new Set(byDay.keys())} />
				</CardContent>
			</Card>

			<p className="text-sm text-muted-foreground">
				<span className="font-medium text-foreground">{daySessions.length} jadwal</span> pada {fullDateLabel}
			</p>

			{q.data && daySessions.length === 0 ? (
				<Card>
					<CardContent className="flex flex-col items-center gap-2 py-8 text-center">
						<CalendarClock className="size-8 text-muted-foreground/50" />
						<p className="text-sm text-muted-foreground">Tidak ada sesi di hari ini.</p>
					</CardContent>
				</Card>
			) : null}

			<div className="flex flex-col gap-3">
				{daySessions.map((s) => {
					const cancelled = s.status === "CANCELLED";
					const badge = STATUS_BADGE[s.status] ?? STATUS_BADGE.SCHEDULED;
					return (
						<Card key={s.id} className={cn(cancelled && "opacity-60")}>
							<CardContent className="flex items-stretch gap-3 p-3 sm:gap-4 sm:p-4">
								{/* Kolom jam ala aplikasi: chip jam mulai, garis vertikal, jam selesai. */}
								<div className="flex w-12 shrink-0 flex-col items-center">
									<span className="rounded-md bg-brand-blue-600 px-1.5 py-0.5 text-[11px] font-semibold text-white">
										{fmtTime(s.startsAt)}
									</span>
									<span className="w-px flex-1 bg-brand-blue-200 dark:bg-brand-blue-800" />
									<span className="text-[11px] font-medium text-muted-foreground">{fmtTime(s.endsAt)}</span>
								</div>
								<div className="flex min-w-0 flex-1 flex-col justify-center gap-1">
									<p className={cn("truncate font-semibold leading-tight", cancelled && "line-through")}>
										{sessionSubjectName(s)}
									</p>
									<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
										<span className="flex items-center gap-1">
											<Users className="size-3.5 shrink-0" /> {s.group.name}
										</span>
										<span className="flex items-center gap-1">
											<DoorOpen className="size-3.5 shrink-0" /> {s.room ? s.room.name : "Ruang menyusul"}
										</span>
										{s.subject || s.schedule?.subject ? (
											<span className="flex items-center gap-1">
												<BookOpen className="size-3.5 shrink-0" /> {s.group.code ?? s.group.name}
											</span>
										) : null}
									</div>
									{s.childNames?.length ? (
										<p className="text-xs text-muted-foreground">Untuk: {s.childNames.join(", ")}</p>
									) : null}
									{showAttendance && !cancelled ? (
										<div className="mt-0.5 flex flex-wrap items-center gap-1.5">
											{(s.attendanceMarks ?? []).map((m, i) => {
												const cfg = ATTEND_BADGE[m.status] ?? { letter: "?", label: m.status, cls: "border-muted bg-muted/40 text-muted-foreground" };
												return (
													<span
														key={`${m.name}-${i}`}
														title={`${m.name}: ${cfg.label}`}
														className={cn("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium", cfg.cls)}
													>
														<span className="font-semibold">{cfg.letter}</span> {m.name.split(" ")[0]} · {cfg.label}
													</span>
												);
											})}
											{(s.attendanceMarks ?? []).length === 0 && new Date(s.endsAt).getTime() < Date.now() ? (
												<span className="text-[11px] text-muted-foreground">Absen belum diisi</span>
											) : null}
										</div>
									) : null}
									{s.tutorAbsenceNote ? (
										<p className="text-xs text-amber-700 dark:text-amber-400">Tutor lapor berhalangan: {s.tutorAbsenceNote}</p>
									) : null}
								</div>
								<div className="flex shrink-0 flex-col items-end justify-center gap-1.5">
									<Badge variant={badge.variant}>{badge.label}</Badge>
									{absenBasePath && !cancelled ? (
										<Link
											href={`${absenBasePath}?session=${s.id}`}
											className={cn(buttonVariants({ variant: "outline", size: "sm" }), "rounded-full")}
										>
											<ClipboardCheck className="size-3.5" /> Absen
										</Link>
									) : null}
								</div>
							</CardContent>
						</Card>
					);
				})}
			</div>
		</div>
	);
}
