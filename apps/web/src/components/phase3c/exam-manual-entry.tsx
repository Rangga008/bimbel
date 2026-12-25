"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	ClipboardList,
	KeyRound,
	Loader2,
	Printer,
	Save,
	Search,
	Trash2,
	UserPlus,
	Users,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/shared/empty-state";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch, apiFetchBlob, ApiError } from "@/lib/api-client";

interface EntryColumn {
	key: string;
	label: string;
	maxScore: number;
}
interface OnlineResult {
	attemptId: string;
	status: string;
	scores: Record<string, { correct: number; total: number; score: number }>;
	totalCorrect: number;
	totalQuestions: number;
	totalScore: number;
	maxScore: number;
	submittedAt: string | null;
}
interface EntryStudent {
	id: string;
	name: string;
	groupNames: string[];
	isActive: boolean;
	onlineAttempt: boolean;
	onlineResult: OnlineResult | null;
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
interface SaveResult {
	saved: number;
	failed: number;
	results: { studentId: string; name: string; ok: boolean; message?: string }[];
}
interface Candidate {
	id: string;
	name: string;
	groupNames: string[];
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

function statusLabel(status: string) {
	if (status === "IN_PROGRESS") return "sedang mengerjakan";
	if (status === "LOCKED") return "terkunci";
	return "online";
}

/** Target modal — siswa kandidat penuh ATAU siswa hasil tambah manual. */
type ModalTarget = Pick<EntryStudent, "id" | "name" | "groupNames"> &
	Partial<Pick<EntryStudent, "onlineAttempt" | "onlineResult" | "entry">>;

/**
 * Halaman input nilai manual — grid ringkasan per siswa (read-only) berisi
 * hasil attempt online maupun nilai manual; penginputan/koreksi dilakukan
 * per-siswa lewat modal supaya satu siswa tidak ikut terkirim saat mengedit
 * siswa lain.
 */
export function ExamManualEntry({ examId, basePath }: { examId: string; basePath: string }) {
	const router = useRouter();
	const qc = useQueryClient();
	// Siswa yang sedang dibuka modalnya — null = tertutup.
	const [modalStudent, setModalStudent] = useState<ModalTarget | null>(null);
	// Pencarian tambah siswa (lintas kelompok/jenjang — jalur kode akses TO/UTBK).
	const [addQuery, setAddQuery] = useState("");
	const [addDebounced, setAddDebounced] = useState("");
	const [addOpen, setAddOpen] = useState(false);

	const dataQ = useQuery({
		queryKey: ["exam-manual-entry", examId],
		queryFn: () => apiFetch<ManualEntryData>(`/exams/${examId}/manual-entry`),
	});
	const data = dataQ.data;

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

	const resetM = useMutation({
		mutationFn: (attemptId: string) =>
			apiFetch(`/exam-attempts/${attemptId}`, { method: "DELETE" }),
		onSuccess: () => {
			toast.success("Nilai manual dihapus — baris kembali kosong.");
			setModalStudent(null);
			qc.invalidateQueries({ queryKey: ["exam-manual-entry", examId] });
		},
		onError: (e) => toast.error(e instanceof ApiError ? e.message : "Gagal menghapus nilai."),
	});

	// Siswa hasil pencarian dibuka langsung di modal input — tidak perlu
	// menambah baris dulu baru mengisi.
	const openCandidate = (cand: Candidate) => {
		if (!data) return;
		const existing = data.students.find((s) => s.id === cand.id);
		if (existing) {
			setModalStudent(existing);
		} else {
			setModalStudent({ ...cand });
		}
		setAddQuery("");
		setAddOpen(false);
	};

	const filledCount = useMemo(
		() => (data ? data.students.filter((s) => s.entry || s.onlineResult).length : 0),
		[data],
	);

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
						) : candQ.data && candQ.data.filter((c) => !data.students.some((s) => s.id === c.id)).length > 0 ? (
							candQ.data
								.filter((c) => !data.students.some((s) => s.id === c.id))
								.map((c) => (
									<button
										key={c.id}
										type="button"
										className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted"
										onMouseDown={(e) => {
											e.preventDefault();
											openCandidate(c);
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
					kelompok target &amp; peserta kode akses. Tambahkan siswa lewat pencarian di atas, atau
					atur target lewat Edit ujian.
				</div>
			) : null}

			{data.students.length === 0 ? (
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
						Ketuk baris siswa untuk menginput atau mengoreksi nilainya — penyimpanan
						dilakukan per-siswa lewat modal, bukan sekaligus. Siswa berlabel online
						sudah mengerjakan di aplikasi; hasilnya tampil read-only di sini.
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
										<th className="px-3 py-2 whitespace-nowrap">Benar</th>
										<th className="px-3 py-2">/100</th>
										<th className="px-3 py-2 min-w-[120px]">Catatan</th>
									</tr>
								</thead>
								<tbody>
									{data.students.map((s) => {
										const onl = s.onlineResult;
										const man = s.entry;
										const total = onl ? onl.totalScore : man ? man.total : null;
										return (
											<tr
												key={s.id}
												className="cursor-pointer border-b last:border-0 hover:bg-muted/40"
												title="Ketuk untuk membuka input/rekap nilai siswa ini"
												onClick={() => setModalStudent(s)}
											>
												<td className="sticky left-0 bg-card px-3 py-1.5">
													<div className="font-medium leading-tight">{s.name}</div>
													<div className="text-[11px] text-muted-foreground">
														{s.groupNames.join(", ") || "-"}
														{man?.scoredByName ? ` · diinput ${man.scoredByName}` : ""}
														{onl ? ` · ${statusLabel(onl.status)}` : ""}
													</div>
												</td>
												{data.columns.map((col) => {
													const oc = onl?.scores?.[col.key];
													const mv = man?.scores?.[col.key];
													return (
														<td key={col.key} className="px-3 py-1.5 tabular-nums">
															{onl ? (
																<>
																	<span className="font-medium">{oc?.score ?? 0}</span>
																	<span className="block text-[11px] text-muted-foreground">
																		benar {oc?.correct ?? 0}/{oc?.total ?? 0}
																	</span>
																</>
															) : mv !== undefined && mv !== null ? (
																<span className="font-medium">{mv}</span>
															) : (
																<span className="text-muted-foreground">—</span>
															)}
														</td>
													);
												})}
												{data.columns.length > 1 ? (
													<td className="px-3 py-1.5 font-medium tabular-nums">
														{total !== null ? total : <span className="font-normal text-muted-foreground">—</span>}
													</td>
												) : null}
												<td className="px-3 py-1.5 tabular-nums">
													{onl ? (
														<span>
															{onl.totalCorrect}/{onl.totalQuestions}
														</span>
													) : (
														<span className="text-muted-foreground">—</span>
													)}
												</td>
												<td className="px-3 py-1.5 tabular-nums text-muted-foreground">
													{total !== null ? to100(total, data.exam.maxScore) : "—"}
												</td>
												<td className="max-w-[180px] truncate px-3 py-1.5 text-xs text-muted-foreground">
													{man?.note || "—"}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</CardContent>
					</Card>
				</>
			)}

			{modalStudent ? (
					<StudentScoreModal
						key={modalStudent.id}
						examId={examId}
						columns={data.columns}
						maxScore={data.exam.maxScore}
						student={modalStudent}
						onClose={() => setModalStudent(null)}
						onDelete={(attemptId) => resetM.mutate(attemptId)}
						deletePending={resetM.isPending}
					/>
			) : null}
		</div>
	);
}

/**
 * Modal nilai per-siswa. Tiga mode:
 * - online  : siswa sudah mengerjakan di aplikasi — rekap read-only per kolom.
 * - input   : siswa belum punya nilai — form input per kolom + catatan.
 * - koreksi : sudah ada nilai manual — form terisi, bisa disimpan/dihapus.
 * Penyimpanan mengirim SATU siswa saja ke endpoint batch.
 */
function StudentScoreModal({
	examId,
	columns,
	maxScore,
	student,
	onClose,
	onDelete,
	deletePending,
}: {
	examId: string;
	columns: EntryColumn[];
	maxScore: number;
	student: ModalTarget;
	onClose: () => void;
	onDelete: (attemptId: string) => void;
	deletePending: boolean;
}) {
	const qc = useQueryClient();
	const onl = student.onlineResult ?? null;
	const man = student.entry ?? null;
	const readOnly = !!onl;

	const [scores, setScores] = useState<Record<string, string>>(() => {
		const init: Record<string, string> = {};
		for (const col of columns) {
			const v = man?.scores?.[col.key];
			init[col.key] = v !== undefined && v !== null ? String(v) : "";
		}
		return init;
	});
	const [note, setNote] = useState(man?.note ?? "");
	const [saveError, setSaveError] = useState<string | null>(null);

	const total = columns.reduce((sum, col) => sum + (Number(scores[col.key]) || 0), 0);
	const hasInput = columns.some((col) => (scores[col.key] ?? "").trim() !== "");

	const saveM = useMutation({
		mutationFn: () => {
			const clean: Record<string, number> = {};
			for (const col of columns) {
				const raw = (scores[col.key] ?? "").trim();
				if (raw !== "") clean[col.key] = Number(raw);
			}
			return apiFetch<SaveResult>(`/exams/${examId}/manual-entry`, {
				method: "POST",
				body: { entries: [{ studentId: student.id, scores: clean, note: note.trim() || undefined }] },
			});
		},
		onSuccess: (res) => {
			const mine = res.results.find((r) => r.studentId === student.id);
			if (res.failed > 0 || (mine && !mine.ok)) {
				setSaveError(mine?.message ?? "Nilai gagal disimpan.");
				return;
			}
			toast.success(`Nilai ${student.name} tersimpan.`);
			qc.invalidateQueries({ queryKey: ["exam-manual-entry", examId] });
			qc.invalidateQueries({ queryKey: ["exam-score-recap", examId] });
			qc.invalidateQueries({ queryKey: ["tutor-exam-score-recap", examId] });
			onClose();
		},
		onError: (e) => setSaveError(e instanceof ApiError ? e.message : "Gagal menyimpan nilai."),
	});

	return (
		<Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{student.name}</DialogTitle>
					<DialogDescription>
						{student.groupNames.join(", ") || "Tanpa kelompok"}
						{man?.scoredByName ? ` · diinput ${man.scoredByName}` : ""}
						{onl ? ` · dikerjakan ${statusLabel(onl.status)}` : ""}
					</DialogDescription>
				</DialogHeader>

				{readOnly && onl ? (
					<div className="flex flex-col gap-3">
						<div className="rounded-md border px-3 py-2 text-xs text-muted-foreground">
							Siswa ini sudah mengerjakan ujian secara online — hasilnya read-only.
							Bila nilainya harus diganti manual, reset attempt dulu lewat proctoring.
						</div>
						<table className="w-full text-sm">
							<thead>
								<tr className="border-b text-xs text-muted-foreground">
									<th className="py-1 text-left font-medium">Kolom</th>
									<th className="py-1 text-center font-medium">Benar</th>
									<th className="py-1 text-right font-medium">Skor</th>
								</tr>
							</thead>
							<tbody>
								{columns.map((col) => {
									const oc = onl.scores?.[col.key];
									return (
										<tr key={col.key} className="border-b last:border-0">
											<td className="py-1.5">{col.label}</td>
											<td className="py-1.5 text-center tabular-nums">
												{oc?.correct ?? 0}/{oc?.total ?? 0}
											</td>
											<td className="py-1.5 text-right font-medium tabular-nums">
												{oc?.score ?? 0}
												<span className="text-xs font-normal text-muted-foreground"> / {col.maxScore}</span>
											</td>
										</tr>
									);
								})}
								<tr className="font-medium">
									<td className="py-1.5">Total</td>
									<td className="py-1.5 text-center tabular-nums">
										{onl.totalCorrect}/{onl.totalQuestions}
									</td>
									<td className="py-1.5 text-right tabular-nums">
										{onl.totalScore}
										<span className="text-xs font-normal text-muted-foreground"> / {maxScore}</span>
										<span className="ml-2 text-xs font-normal text-muted-foreground">
											({to100(onl.totalScore, maxScore)}/100)
										</span>
									</td>
								</tr>
							</tbody>
						</table>
					</div>
				) : (
					<div className="flex flex-col gap-3">
						<div className="flex flex-col gap-2.5">
							{columns.map((col) => {
								const val = scores[col.key] ?? "";
								const over = val !== "" && Number(val) > col.maxScore;
								return (
									<label key={col.key} className="flex items-center gap-3">
										<span className="min-w-0 flex-1 text-sm">
											{col.label}
											<span className="block text-[11px] text-muted-foreground">maks {col.maxScore}</span>
										</span>
										<Input
											type="number"
											min={0}
											max={col.maxScore}
											value={val}
											aria-label={`${col.label} — ${student.name}`}
											className={`h-9 w-24 tabular-nums ${over ? "border-destructive" : ""}`}
											onChange={(e) => setScores((sc) => ({ ...sc, [col.key]: e.target.value }))}
										/>
									</label>
								);
							})}
							{columns.length > 1 ? (
								<div className="flex items-center gap-3 border-t pt-2.5 text-sm font-medium">
									<span className="flex-1">
										Total
										<span className="block text-[11px] font-normal text-muted-foreground">maks {maxScore}</span>
									</span>
									<span className="w-24 text-right tabular-nums">
										{total}
										<span className="ml-1 text-xs font-normal text-muted-foreground">
											({to100(total, maxScore)}/100)
										</span>
									</span>
								</div>
							) : null}
							<label className="flex flex-col gap-1 text-sm">
								<span className="text-xs text-muted-foreground">Catatan (opsional)</span>
								<Input
									value={note}
									placeholder="mis. susulan, remedial, titipan"
									aria-label={`Catatan — ${student.name}`}
									onChange={(e) => setNote(e.target.value)}
								/>
							</label>
						</div>
						{saveError ? (
							<div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
								{saveError}
							</div>
						) : null}
					</div>
				)}

				<DialogFooter className="flex-row justify-between gap-2 sm:justify-between">
					<div>
						{man && !readOnly ? (
							<Button
								type="button"
								variant="ghost"
								className="text-destructive hover:text-destructive"
								disabled={deletePending}
								onClick={() => {
									if (window.confirm(`Hapus nilai ${student.name}? Baris kembali kosong.`)) {
										onDelete(man.attemptId);
									}
								}}
							>
								<Trash2 className="size-4" /> Hapus nilai
							</Button>
						) : null}
					</div>
					<div className="flex gap-2">
						<Button type="button" variant="outline" onClick={onClose}>
							Tutup
						</Button>
						{!readOnly ? (
							<Button
								type="button"
								disabled={!hasInput || saveM.isPending}
								onClick={() => {
									setSaveError(null);
									saveM.mutate();
								}}
							>
								{saveM.isPending ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
								Simpan
							</Button>
						) : null}
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
