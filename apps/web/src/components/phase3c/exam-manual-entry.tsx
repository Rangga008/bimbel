"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	ClipboardList,
	FileText,
	KeyRound,
	Loader2,
	Printer,
	Save,
	Search,
	Trash2,
	UserPlus,
	Users,
	X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/shared/empty-state";
import { apiFetch, apiFetchBlob, ApiError } from "@/lib/api-client";

interface EntryColumn {
	key: string;
	label: string;
	maxScore: number;
}
interface EntryStudent {
	id: string;
	name: string;
	groupNames: string[];
	isActive: boolean;
	onlineAttempt: boolean;
	entry: {
		attemptId: string;
		scores: Record<string, number>;
		total: number;
		note: string | null;
		scoredByName: string | null;
		scoredAt: string | null;
	} | null;
}
interface ManualEntryData {
	exam: {
		id: string;
		title: string;
		paperBased: boolean;
		maxScore: number;
		status: string;
		groupCount: number;
		participantCount: number;
	};
	columns: EntryColumn[];
	students: EntryStudent[];
}
interface Candidate {
	id: string;
	name: string;
	groupNames: string[];
}
interface SaveResult {
	saved: number;
	failed: number;
	results: { studentId: string; name: string; ok: boolean; message?: string }[];
}

/** Buka dokumen cetak HTML di tab baru (pola sama seperti halaman analisis). */
async function openPrintDoc(path: string) {
	const win = window.open("", "_blank");
	if (!win) {
		toast.error("Tab baru diblokir browser — izinkan popup untuk mencetak/menyimpan PDF.");
		return;
	}
	win.opener = null;
	win.document.title = "Menyiapkan dokumen…";
	try {
		const blob = await apiFetchBlob(path);
		const url = URL.createObjectURL(blob);
		win.location.href = url;
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	} catch (e) {
		win.close();
		toast.error(e instanceof ApiError ? e.message : "Gagal memuat dokumen cetak.");
	}
}

/** Skala nilai 0-100 untuk tampilan — input tetap dalam poin asli ujian. */
function to100(score: number, max: number) {
	return max > 0 ? Math.round((score / max) * 100) : 0;
}

/**
 * Halaman input nilai manual untuk ujian kertas — grid siswa × kolom
 * (subtes/mapel). Tiap sel adalah poin dalam skala asli ujian; konversi /100
 * ditampilkan langsung untuk memudahkan pembacaan. Baris yang berubah disimpan
 * batch lewat satu tombol.
 */
export function ExamManualEntry({ examId, basePath }: { examId: string; basePath: string }) {
	const router = useRouter();
	const qc = useQueryClient();
	// draft[studentId][columnKey] = string input ("" = belum dinilai)
	const [draft, setDraft] = useState<Record<string, Record<string, string>>>({});
	const [notes, setNotes] = useState<Record<string, string>>({});
	const [hydrated, setHydrated] = useState(false);
	// Siswa tambahan manual (di luar anggota/peserta) — untuk TO/UTBK yang
	// pesertanya lintas kelompok & jenjang lewat kode akses.
	const [addedStudents, setAddedStudents] = useState<Candidate[]>([]);
	const [addQuery, setAddQuery] = useState("");
	const [addDebounced, setAddDebounced] = useState("");
	const [addOpen, setAddOpen] = useState(false);

	const dataQ = useQuery({
		queryKey: ["exam-manual-entry", examId],
		queryFn: () => apiFetch<ManualEntryData>(`/exams/${examId}/manual-entry`),
	});

	useEffect(() => {
		const t = setTimeout(() => setAddDebounced(addQuery.trim()), 300);
		return () => clearTimeout(t);
	}, [addQuery]);

	const candQ = useQuery({
		queryKey: ["exam-manual-entry-candidates", examId, addDebounced],
		queryFn: () =>
			apiFetch<Candidate[]>(
				`/exams/${examId}/manual-entry/candidates?search=${encodeURIComponent(addDebounced)}`,
			),
		enabled: addDebounced.length >= 2,
	});

	// Isi draft dari data server SEKALI saat data pertama tiba — nilai yang
	// sudah terinput tampil terisi supaya koreksi tinggal mengubah sel yang
	// salah. Sengaja tidak di-key ke refetch: editan yang sedang berjalan tidak
	// boleh tertimpa refetch fokus jendela. Setelah simpan, nilai server
	// konvergen sama dengan draft sehingga tanda kotor bersih dengan sendirinya.
	const data = dataQ.data;
	useEffect(() => {
		if (!data || hydrated) return;
		const d: Record<string, Record<string, string>> = {};
		const n: Record<string, string> = {};
		for (const s of data.students) {
			d[s.id] = {};
			for (const col of data.columns) {
				const v = s.entry?.scores?.[col.key];
				d[s.id][col.key] = v !== undefined && v !== null ? String(v) : "";
			}
			n[s.id] = s.entry?.note ?? "";
		}
		setDraft(d);
		setNotes(n);
		setHydrated(true);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [data, hydrated]);

	// Daftar siswa yang dirender = kandidat server + tambahan manual yang
	// belum tersimpan (yang sudah tersimpan otomatis muncul di data server
	// lewat jalur attempt manual — dedupe by id).
	const allStudents = useMemo(() => {
		if (!data) return [] as (EntryStudent & { added?: boolean })[];
		const serverIds = new Set(data.students.map((s) => s.id));
		const extras = addedStudents
			.filter((a) => !serverIds.has(a.id))
			.map((a) => ({
				...a,
				isActive: true,
				onlineAttempt: false,
				entry: null,
				added: true,
			}));
		return [
			...data.students.map((s) => ({ ...s, added: false })),
			...extras,
		] as (EntryStudent & { added?: boolean })[];
	}, [data, addedStudents]);

	const dirty = useMemo(() => {
		if (!data) return new Set<string>();
		const out = new Set<string>();
		for (const s of allStudents) {
			for (const col of data.columns) {
				const server = s.entry?.scores?.[col.key];
				const serverStr = server !== undefined && server !== null ? String(server) : "";
				if ((draft[s.id]?.[col.key] ?? "") !== serverStr) {
					out.add(s.id);
					break;
				}
			}
			if (!out.has(s.id) && (notes[s.id] ?? "") !== (s.entry?.note ?? "")) out.add(s.id);
		}
		return out;
	}, [data, allStudents, draft, notes]);

	const totalOf = (sid: string) =>
		(data?.columns ?? []).reduce((sum, col) => sum + (Number(draft[sid]?.[col.key]) || 0), 0);

	const addStudent = (cand: Candidate) => {
		if (!data) return;
		if (allStudents.some((s) => s.id === cand.id)) {
			toast.info(`${cand.name} sudah ada di daftar.`);
			setAddQuery("");
			setAddOpen(false);
			return;
		}
		setAddedStudents((arr) => [...arr, cand]);
		setDraft((d) => ({
			...d,
			[cand.id]: Object.fromEntries(data.columns.map((col) => [col.key, ""])),
		}));
		setNotes((n) => ({ ...n, [cand.id]: "" }));
		setAddQuery("");
		setAddOpen(false);
	};

	const removeAdded = (sid: string) => {
		setAddedStudents((arr) => arr.filter((a) => a.id !== sid));
	};

	const saveM = useMutation({
		mutationFn: () => {
			if (!data) throw new Error("belum termuat");
			const entries = [...dirty].map((sid) => {
				const scores: Record<string, number> = {};
				for (const col of data.columns) {
					const raw = (draft[sid]?.[col.key] ?? "").trim();
					if (raw !== "") scores[col.key] = Number(raw);
				}
				return { studentId: sid, scores, note: notes[sid]?.trim() || undefined };
			});
			return apiFetch<SaveResult>(`/exams/${examId}/manual-entry`, {
				method: "POST",
				body: { entries },
			});
		},
		onSuccess: (res) => {
			if (res.failed > 0) {
				const msgs = res.results.filter((r) => !r.ok).slice(0, 3);
				toast.warning(
					`${res.saved} nilai tersimpan, ${res.failed} gagal — ${msgs.map((m) => `${m.name}: ${m.message}`).join("; ")}`,
				);
			} else {
				toast.success(`${res.saved} nilai siswa tersimpan.`);
			}
			qc.invalidateQueries({ queryKey: ["exam-manual-entry", examId] });
			qc.invalidateQueries({ queryKey: ["exam-score-recap", examId] });
			qc.invalidateQueries({ queryKey: ["tutor-exam-score-recap", examId] });
		},
		onError: (e) => toast.error(e instanceof ApiError ? e.message : "Gagal menyimpan nilai."),
	});

	const resetM = useMutation({
		mutationFn: (attemptId: string) =>
			apiFetch(`/exam-attempts/${attemptId}`, { method: "DELETE" }),
		onSuccess: (_res, attemptId) => {
			toast.success("Nilai manual dihapus — baris kembali kosong.");
			const sid = data?.students.find((s) => s.entry?.attemptId === attemptId)?.id;
			if (sid && data) {
				setDraft((d) => ({
					...d,
					[sid]: Object.fromEntries(data.columns.map((col) => [col.key, ""])),
				}));
				setNotes((n) => ({ ...n, [sid]: "" }));
			}
			qc.invalidateQueries({ queryKey: ["exam-manual-entry", examId] });
		},
		onError: (e) => toast.error(e instanceof ApiError ? e.message : "Gagal menghapus nilai."),
	});

	if (dataQ.isLoading) {
		return (
			<div className="flex flex-col gap-3">
				<Skeleton className="h-8 w-56" />
				<Skeleton className="h-72 w-full" />
			</div>
		);
	}
	if (dataQ.isError || !data) {
		return (
			<Card>
				<CardContent className="py-10">
					<EmptyState
						icon={ClipboardList}
						title="Gagal memuat data input nilai"
						description={dataQ.error instanceof ApiError ? dataQ.error.message : "Anda mungkin tidak punya akses ke ujian ini."}
					/>
				</CardContent>
			</Card>
		);
	}

	const filledCount = data.students.filter((s) => s.entry).length;

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-3">
				<Button
					variant="outline"
					size="sm"
					title="Kembali ke daftar ujian — filter yang tadi dipakai tetap terjaga"
					onClick={() => {
						// router.back() memulihkan daftar beserta filter/halaman yang
						// sedang dipakai; fallback ke basePath bila halaman ini dibuka
						// langsung tanpa riwayat (mis. dari tautan eksternal).
						if (window.history.length > 1) router.back();
						else router.push(basePath);
					}}
				>
					<ArrowLeft className="size-4" /> Kembali
				</Button>
				<div className="min-w-0 flex-1">
					<h1 className="truncate text-xl font-semibold tracking-tight">
						Input Nilai — {data.exam.title}
					</h1>
					<p className="text-xs text-muted-foreground">
						{data.exam.paperBased ? "Ujian kertas" : "Ujian online"} · skala poin asli ujian ·{" "}
						{filledCount}/{data.students.length} siswa sudah dinilai
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<Button
						size="sm"
						variant="outline"
						className="gap-1"
						title="Cetak lembar soal untuk siswa (tanpa kunci)"
						onClick={() => openPrintDoc(`/analytics/exam/${examId}/print?part=questions`)}
					>
						<Printer className="size-3.5" /> Lembar Soal
					</Button>
					<Button
						size="sm"
						variant="outline"
						className="gap-1"
						title="Cetak lembar soal beserta kunci jawaban — untuk mengoreksi"
						onClick={() => openPrintDoc(`/analytics/exam/${examId}/print?part=questions&key=1`)}
					>
						<KeyRound className="size-3.5" /> Kunci Jawaban
					</Button>
				</div>
			</div>

			{/* Tambah siswa manual — untuk peserta lintas kelompok/jenjang yang
			    belum terdaftar sebagai peserta (mis. TO/UTBK via kode akses). */}
			<div className="relative z-20 max-w-md">
				<Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
				<Input
					value={addQuery}
					placeholder="Tambah siswa dari kelompok lain — ketik nama…"
					aria-label="Cari siswa untuk ditambahkan ke input nilai"
					className="pl-8"
					onChange={(e) => {
						setAddQuery(e.target.value);
						setAddOpen(true);
					}}
					onFocus={() => setAddOpen(true)}
					onBlur={() => setTimeout(() => setAddOpen(false), 150)}
				/>
				{addOpen && addDebounced.length >= 2 ? (
					<div className="absolute inset-x-0 top-full z-30 mt-1 overflow-hidden rounded-md border bg-popover shadow-lg">
						{candQ.isLoading ? (
							<div className="px-3 py-2 text-xs text-muted-foreground">Mencari…</div>
						) : candQ.data && candQ.data.filter((c) => !allStudents.some((s) => s.id === c.id)).length > 0 ? (
							candQ.data
								.filter((c) => !allStudents.some((s) => s.id === c.id))
								.map((c) => (
									<button
										key={c.id}
										type="button"
										className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
										onMouseDown={(e) => {
											e.preventDefault();
											addStudent(c);
										}}
									>
										<UserPlus className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="min-w-0 flex-1">
											<span className="block truncate font-medium">{c.name}</span>
											{c.groupNames.length ? (
												<span className="block truncate text-[11px] text-muted-foreground">
													{c.groupNames.join(", ")}
												</span>
											) : null}
										</span>
									</button>
								))
						) : (
							<div className="px-3 py-2 text-xs text-muted-foreground">
								Tidak ada siswa aktif yang cocok.
							</div>
						)}
					</div>
				) : null}
			</div>

			{data.exam.groupCount + data.exam.participantCount === 0 ? (
				<div className="rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
					Ujian ini belum menargetkan kelompok maupun peserta — daftar diambil dari anggota
					kelompok target & peserta kode akses. Tambahkan siswa lewat pencarian di atas, atau
					atur target lewat Edit ujian.
				</div>
			) : null}

			{allStudents.length === 0 ? (
				<Card>
					<CardContent className="py-10">
						<EmptyState
							icon={Users}
							title="Belum ada siswa di daftar input"
							description="Daftar terisi otomatis dari anggota kelompok target & peserta kode akses. Gunakan pencarian di atas untuk menambah siswa manual."
						/>
					</CardContent>
				</Card>
			) : (
				<>
					<div className="rounded-md border border-dashed border-brand-gold-300 bg-brand-gold-50/50 px-3 py-2 text-xs text-muted-foreground">
						Isi poin per kolom sesuai skala aslinya (mis. 18 dari maks 20) — konversi /100
						tertampil otomatis. Kosongkan sel yang memang belum dinilai. Baris yang berubah
						disimpan sekaligus lewat tombol Simpan di bawah.
					</div>
					<Card className="overflow-hidden">
						<CardContent className="overflow-x-auto p-0">
							<table className="w-full text-left text-sm">
								<thead>
									<tr className="border-b bg-muted text-xs">
										<th className="sticky left-0 bg-muted px-3 py-2 min-w-[150px]">Nama</th>
										{data.columns.map((col) => (
											<th key={col.key} className="px-3 py-2 whitespace-nowrap">
												{col.label}
												<span className="block font-normal text-muted-foreground">maks {col.maxScore}</span>
											</th>
										))}
										{data.columns.length > 1 ? (
											<th className="px-3 py-2 whitespace-nowrap">
												Total
												<span className="block font-normal text-muted-foreground">maks {data.exam.maxScore}</span>
											</th>
										) : null}
										<th className="px-3 py-2">/100</th>
										<th className="px-3 py-2 min-w-[140px]">Catatan</th>
										<th className="px-3 py-2" />
									</tr>
								</thead>
								<tbody>
									{allStudents.map((s) => {
										const total = totalOf(s.id);
										const isDirty = dirty.has(s.id);
										return (
											<tr
												key={s.id}
												className={`border-b last:border-0 ${isDirty ? "bg-brand-gold-50/40" : ""}`}
											>
												<td className="sticky left-0 bg-card px-3 py-1.5">
													<div className="font-medium leading-tight">
														{s.name}
														{s.added ? (
															<span className="ml-1.5 rounded bg-brand-gold-100 px-1 py-0.5 text-[10px] font-normal text-brand-gold-800">
																ditambahkan
															</span>
														) : null}
													</div>
													<div className="text-[11px] text-muted-foreground">
														{s.groupNames.join(", ") || "-"}
														{s.entry?.scoredByName ? ` · diinput ${s.entry.scoredByName}` : ""}
														{s.onlineAttempt ? " · attempt online" : ""}
													</div>
												</td>
												{data.columns.map((col) => {
													const val = draft[s.id]?.[col.key] ?? "";
													const over = val !== "" && Number(val) > col.maxScore;
													return (
														<td key={col.key} className="px-2 py-1.5">
															<Input
																type="number"
																min={0}
																max={col.maxScore}
																disabled={s.onlineAttempt}
																value={val}
																aria-label={`${col.label} — ${s.name}`}
																className={`h-8 w-20 tabular-nums ${over ? "border-destructive" : ""}`}
																onChange={(e) =>
																	setDraft((d) => ({
																		...d,
																		[s.id]: { ...(d[s.id] ?? {}), [col.key]: e.target.value },
																	}))
																}
															/>
														</td>
													);
												})}
												{data.columns.length > 1 ? (
													<td className="px-3 py-1.5 font-medium tabular-nums">{total}</td>
												) : null}
												<td className="px-3 py-1.5 tabular-nums text-muted-foreground">
													{to100(total, data.exam.maxScore)}
												</td>
												<td className="px-2 py-1.5">
													<Input
														value={notes[s.id] ?? ""}
														disabled={s.onlineAttempt}
														placeholder="opsional"
														aria-label={`Catatan — ${s.name}`}
														className="h-8 text-xs"
														onChange={(e) =>
															setNotes((n) => ({ ...n, [s.id]: e.target.value }))
														}
													/>
												</td>
												<td className="px-2 py-1.5">
													{s.entry ? (
														<Button
															size="sm"
															variant="ghost"
															className="h-7 px-2 text-destructive hover:text-destructive"
															title="Hapus nilai manual siswa ini"
															disabled={resetM.isPending}
															onClick={() => {
																if (window.confirm(`Hapus nilai ${s.name}? Baris kembali kosong.`)) {
																	resetM.mutate(s.entry!.attemptId);
																}
															}}
														>
															<Trash2 className="size-3.5" />
														</Button>
													) : s.added ? (
														<Button
															size="sm"
															variant="ghost"
															className="h-7 px-2"
															title="Batalkan penambahan siswa ini"
															onClick={() => removeAdded(s.id)}
														>
															<X className="size-3.5" />
														</Button>
													) : null}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</CardContent>
					</Card>
					<div className="sticky bottom-3 flex items-center gap-3">
						<Button
							className="gap-1.5 shadow-lg"
							disabled={dirty.size === 0 || saveM.isPending}
							onClick={() => saveM.mutate()}
						>
							{saveM.isPending ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
							Simpan {dirty.size > 0 ? `${dirty.size} baris berubah` : ""}
						</Button>
						{dirty.size > 0 ? (
							<span className="text-xs text-muted-foreground">Baris berubah ditandai warna kuning.</span>
						) : null}
					</div>
				</>
			)}
		</div>
	);
}
