"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
	CalendarDays,
	ChevronLeft,
	ChevronRight,
	FileDown,
	MessageSquareText,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ComboboxField } from "@/components/shared/combobox-field";
import { EmptyState } from "@/components/shared/empty-state";
import { apiFetch, apiFetchBlob } from "@/lib/api-client";

interface BrowseEntry {
	id: string;
	studentId: string;
	studentName: string;
	content: string;
	authorRole: "SISWA" | "ORANG_TUA";
	authorName: string;
	updatedAt: string;
}
interface BrowseSession {
	id: string;
	startsAt: string;
	endsAt: string;
	status: string;
	group: { id: string; name: string; code: string | null };
	level: { id: string; name: string } | null;
	subject: { id: string; name: string; code: string } | null;
	tutor: { id: string; name: string } | null;
	entries: BrowseEntry[];
}
interface BrowseResult {
	period: { mode: "week" | "month"; start: string; end: string };
	count: number;
	sessions: BrowseSession[];
}

function isoDay(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function isoMonth(d: Date): string {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function mondayOf(d: Date): Date {
	const diff = (d.getDay() + 6) % 7;
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff);
}
function fmtDay(d: Date) {
	return new Intl.DateTimeFormat("id-ID", {
		weekday: "long",
		day: "numeric",
		month: "long",
		year: "numeric",
	}).format(d);
}
function fmtShort(d: Date) {
	return new Intl.DateTimeFormat("id-ID", {
		weekday: "short",
		day: "numeric",
		month: "short",
	}).format(d);
}
function fmtTimeIso(iso: string) {
	const d = new Date(iso);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
const MONTH_ID = [
	"Januari", "Februari", "Maret", "April", "Mei", "Juni",
	"Juli", "Agustus", "September", "Oktober", "November", "Desember",
];

/**
 * Penjelajah feedback per sesi — dipakai tutor (otomatis terscope ke sesi
 * yang dia ampu) maupun admin (semua, dengan picker kelompok/jenjang/mapel/
 * tutor). Periode bisa minggu atau bulan; tampilan dipisah per jenjang lalu
 * per kelompok sesuai permintaan.
 */
export function SessionFeedbackBrowser({ admin = false }: { admin?: boolean }) {
	const [mode, setMode] = useState<"week" | "month">("week");
	// Anchor = tanggal acuan periode; navigasi maju/mundur menggeser seminggu/sebulan.
	const [anchor, setAnchor] = useState<Date>(() => new Date());
	const [groupId, setGroupId] = useState("");
	const [levelId, setLevelId] = useState("");
	const [subjectId, setSubjectId] = useState("");
	const [tutorId, setTutorId] = useState("");
	const [studentId, setStudentId] = useState("");

	const periodParam =
		mode === "week" ? `week=${isoDay(anchor)}` : `month=${isoMonth(anchor)}`;
	const qs = useMemo(() => {
		const parts = [periodParam];
		if (groupId) parts.push(`groupId=${groupId}`);
		if (levelId) parts.push(`levelId=${levelId}`);
		if (subjectId) parts.push(`subjectId=${subjectId}`);
		if (tutorId) parts.push(`tutorId=${tutorId}`);
		if (studentId) parts.push(`studentId=${studentId}`);
		return parts.join("&");
	}, [periodParam, groupId, levelId, subjectId, tutorId, studentId]);

	const dataQ = useQuery({
		queryKey: ["session-feedback-browse", qs],
		queryFn: () => apiFetch<BrowseResult>(`/session-feedback?${qs}`),
	});

	const stale = { staleTime: 5 * 60 * 1000, retry: 1 } as const;
	const groupsQ = useQuery({
		queryKey: ["sfb-opt-groups"],
		queryFn: () => apiFetch<Array<{ id: string; name: string }>>("/groups"),
		...stale,
	});
	const subjectsQ = useQuery({
		queryKey: ["sfb-opt-subjects"],
		queryFn: () => apiFetch<Array<{ id: string; code: string; name: string }>>("/master/subjects"),
		...stale,
	});
	const levelsQ = useQuery({
		queryKey: ["sfb-opt-levels"],
		queryFn: () => apiFetch<Array<{ id: string; name: string }>>("/levels"),
		...stale,
		enabled: admin,
	});
	const tutorsQ = useQuery({
		queryKey: ["sfb-opt-tutors"],
		queryFn: () => apiFetch<Array<{ id: string; user: { name: string } }>>("/tutors"),
		...stale,
		enabled: admin,
	});
	// Opsi siswa — mengikuti filter kelompok bila dipilih. Tutor lewat
	// my-students (otomatis terscope ke ampunya), admin lewat /students.
	const studentsQ = useQuery({
		queryKey: ["sfb-opt-students", admin, groupId],
		queryFn: () =>
			apiFetch<Array<{ id: string; user?: { name: string }; name?: string }>>(
				admin
					? `/students${groupId ? `?groupId=${groupId}` : ""}`
					: `/analytics/my-students${groupId ? `?groupId=${groupId}` : ""}`,
			),
		...stale,
	});

	const shift = (dir: -1 | 1) => {
		const d = new Date(anchor);
		if (mode === "week") d.setDate(d.getDate() + dir * 7);
		else d.setMonth(d.getMonth() + dir);
		setAnchor(d);
	};

	// Label periode untuk judul.
	const periodLabel = useMemo(() => {
		if (mode === "month") {
			return `${MONTH_ID[anchor.getMonth()]} ${anchor.getFullYear()}`;
		}
		const start = mondayOf(anchor);
		const end = new Date(start.getTime() + 6 * 86400000);
		return `${fmtShort(start)} – ${fmtDay(end)}`;
	}, [mode, anchor]);

	// Pemisah per jenjang lalu per kelompok — sesi dikelompokkan di bawahnya.
	const grouped = useMemo(() => {
		const byLevel = new Map<string, { name: string; groups: Map<string, { name: string; sessions: BrowseSession[] }> }>();
		for (const s of dataQ.data?.sessions ?? []) {
			const levelKey = s.level?.id ?? "none";
			const levelName = s.level?.name ?? "Tanpa Jenjang";
			if (!byLevel.has(levelKey)) byLevel.set(levelKey, { name: levelName, groups: new Map() });
			const lv = byLevel.get(levelKey)!;
			if (!lv.groups.has(s.group.id)) lv.groups.set(s.group.id, { name: s.group.name, sessions: [] });
			lv.groups.get(s.group.id)!.sessions.push(s);
		}
		// Urutkan jenjang & kelompok alfabetis agar stabil; sesi sudah terbaru-dulu dari server.
		return [...byLevel.values()]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((lv) => ({
				...lv,
				groups: [...lv.groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
			}));
	}, [dataQ.data]);

	const totalEntries = useMemo(
		() => (dataQ.data?.sessions ?? []).reduce((n, s) => n + s.entries.length, 0),
		[dataQ.data],
	);

	const download = async () => {
		const blob = await apiFetchBlob(`/session-feedback/export?${qs}`);
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = `feedback-sesi-${mode}-${mode === "week" ? isoDay(mondayOf(anchor)) : isoMonth(anchor)}.xlsx`;
		a.click();
		URL.revokeObjectURL(url);
	};

	return (
		<div className="flex flex-col gap-4">
			{/* Navigasi periode — konten utama halaman ini. */}
			<div className="flex flex-wrap items-center gap-2">
				<div className="flex rounded-md border overflow-hidden">
					{(["week", "month"] as const).map((m) => (
						<button
							key={m}
							type="button"
							onClick={() => setMode(m)}
							className={`px-3 h-9 text-sm font-medium ${mode === m ? "bg-primary text-primary-foreground" : "bg-background hover:bg-muted"}`}
						>
							{m === "week" ? "Minggu" : "Bulan"}
						</button>
					))}
				</div>
				<div className="flex items-center gap-1">
					<Button variant="outline" size="icon" className="h-9 w-9" onClick={() => shift(-1)}>
						<ChevronLeft className="h-4 w-4" />
					</Button>
					<div className="flex items-center gap-1.5 min-w-[210px] justify-center font-medium text-sm">
						<CalendarDays className="h-4 w-4 text-muted-foreground" />
						{periodLabel}
					</div>
					<Button variant="outline" size="icon" className="h-9 w-9" onClick={() => shift(1)}>
						<ChevronRight className="h-4 w-4" />
					</Button>
				</div>
				{mode === "week" ? (
					<Input
						type="date"
						className="h-9 w-[150px]"
						value={isoDay(anchor)}
						onChange={(e) => {
							const d = new Date(`${e.target.value}T00:00:00`);
							if (!isNaN(d.getTime())) setAnchor(d);
						}}
					/>
				) : (
					<Input
						type="month"
						className="h-9 w-[150px]"
						value={isoMonth(anchor)}
						onChange={(e) => {
							const d = new Date(`${e.target.value}-01T00:00:00`);
							if (!isNaN(d.getTime())) setAnchor(d);
						}}
					/>
				)}
				<Button variant="ghost" size="sm" onClick={() => setAnchor(new Date())}>
					Hari ini
				</Button>
				<div className="ml-auto">
					<Button variant="outline" size="sm" onClick={download} disabled={!totalEntries}>
						<FileDown className="h-4 w-4 mr-1" /> Export Excel
					</Button>
				</div>
			</div>

			{/* Picker dimensi — combobox ketik-cari, langsung menyempitkan. */}
			<div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
				<div className="flex flex-col gap-1.5">
					<Label className="text-xs">Kelompok</Label>
					<ComboboxField
						id="sfb-group"
						value={groupId}
						onChange={(v) => {
							setGroupId(v);
							setStudentId("");
						}}
						placeholder="Semua kelompok"
						options={(groupsQ.data ?? []).map((g) => ({ value: g.id, label: g.name }))}
					/>
				</div>
				<div className="flex flex-col gap-1.5">
					<Label className="text-xs">Mapel</Label>
					<ComboboxField
						id="sfb-subject"
						value={subjectId}
						onChange={setSubjectId}
						placeholder="Semua mapel"
						options={(subjectsQ.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
					/>
				</div>
				<div className="flex flex-col gap-1.5">
					<Label className="text-xs">Siswa</Label>
					<ComboboxField
						id="sfb-student"
						value={studentId}
						onChange={setStudentId}
						placeholder="Semua siswa"
						options={(studentsQ.data ?? []).map((st) => ({
							value: st.id,
							label: st.user?.name ?? st.name ?? "—",
						}))}
					/>
				</div>
				{admin ? (
					<>
						<div className="flex flex-col gap-1.5">
							<Label className="text-xs">Jenjang</Label>
							<ComboboxField
								id="sfb-level"
								value={levelId}
								onChange={setLevelId}
								placeholder="Semua jenjang"
								options={(levelsQ.data ?? []).map((l) => ({ value: l.id, label: l.name }))}
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label className="text-xs">Tutor</Label>
							<ComboboxField
								id="sfb-tutor"
								value={tutorId}
								onChange={setTutorId}
								placeholder="Semua tutor"
								options={(tutorsQ.data ?? []).map((t) => ({ value: t.id, label: t.user.name }))}
							/>
						</div>
					</>
				) : null}
			</div>

			{/* Hasil — dipisah per jenjang lalu per kelompok. */}
			{dataQ.isLoading ? (
				<div className="flex flex-col gap-3">
					<Skeleton className="h-8 w-48" />
					<Skeleton className="h-32 w-full" />
					<Skeleton className="h-32 w-full" />
				</div>
			) : !dataQ.data?.sessions.length ? (
				<EmptyState
					icon={MessageSquareText}
					title="Belum ada feedback pada periode ini"
					description="Feedback muncul setelah ortu/siswa mengisi sesi yang sudah berlangsung. Coba periode lain atau longgarkan filter."
				/>
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						{totalEntries} feedback di {dataQ.data.count} sesi
					</p>
					{grouped.map((lv) => (
						<div key={lv.name} className="flex flex-col gap-3">
							{/* Separator jenjang */}
							<div className="flex items-center gap-2 mt-2">
								<Badge variant="default" className="text-sm px-3 py-1">{lv.name}</Badge>
								<div className="h-px flex-1 bg-border" />
							</div>
							{lv.groups.map((g) => (
								<div key={g.name} className="flex flex-col gap-2">
									{/* Separator kelompok */}
									<div className="flex items-center gap-2">
										<span className="text-sm font-semibold text-muted-foreground uppercase tracking-wide">{g.name}</span>
										<div className="h-px flex-1 bg-border/60" />
									</div>
									{g.sessions.map((s) => (
										<Card key={s.id}>
											<CardContent className="flex flex-col gap-3 pt-4">
												<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
													<span className="font-medium">
														{fmtDay(new Date(s.startsAt))}{" "}
														<span className="text-muted-foreground font-normal">
															{fmtTimeIso(s.startsAt)}–{fmtTimeIso(s.endsAt)}
														</span>
													</span>
													{s.subject ? <Badge variant="secondary">{s.subject.name}</Badge> : null}
													{s.tutor ? (
														<span className="text-muted-foreground">Tutor: {s.tutor.name}</span>
													) : null}
												</div>
												<div className="flex flex-col gap-2">
													{s.entries.map((e) => (
														<div key={e.id} className="rounded-md border bg-muted/30 p-3">
															<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground mb-1">
																<span className="font-medium text-foreground text-sm">{e.studentName}</span>
																<Badge variant="outline" className="text-[10px]">
																	{e.authorRole === "ORANG_TUA" ? "Orang Tua" : "Siswa"}
																</Badge>
																<span>diisi oleh {e.authorName}</span>
															</div>
															<p className="text-sm whitespace-pre-wrap break-words">{e.content}</p>
														</div>
													))}
												</div>
											</CardContent>
										</Card>
									))}
								</div>
							))}
						</div>
					))}
				</>
			)}
		</div>
	);
}
