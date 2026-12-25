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
	Trash2,
	Users,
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
	};
	columns: EntryColumn[];
	students: EntryStudent[];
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

	const dataQ = useQuery({
		queryKey: ["exam-manual-entry", examId],
		queryFn: () => apiFetch<ManualEntryData>(`/exams/${examId}/manual-entry`),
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

	const dirty = useMemo(() => {
		if (!data) return new Set<string>();
		const out = new Set<string>();
		for (const s of data.students) {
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
	}, [data, draft, notes]);

	const totalOf = (sid: string) =>
		(data?.columns ?? []).reduce((sum, col) => sum + (Number(draft[sid]?.[col.key]) || 0), 0);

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
				<Button variant="outline" size="sm" onClick={() => router.push(basePath)}>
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

			{data.exam.groupCount === 0 ? (
				<Card>
					<CardContent className="py-10">
						<EmptyState
							icon={Users}
							title="Ujian belum ditargetkan ke kelompok"
							description="Daftar siswa input nilai diambil dari anggota kelompok target ujian. Atur kelompok target dulu lewat Kelola/Edit ujian."
						/>
					</CardContent>
				</Card>
			) : data.students.length === 0 ? (
				<Card>
					<CardContent className="py-10">
						<EmptyState
							icon={Users}
							title="Kelompok target belum beranggota"
							description="Belum ada siswa di kelompok target ujian ini."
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
									{data.students.map((s) => {
										const total = totalOf(s.id);
										const isDirty = dirty.has(s.id);
										return (
											<tr
												key={s.id}
												className={`border-b last:border-0 ${isDirty ? "bg-brand-gold-50/40" : ""}`}
											>
												<td className="sticky left-0 bg-card px-3 py-1.5">
													<div className="font-medium leading-tight">{s.name}</div>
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
