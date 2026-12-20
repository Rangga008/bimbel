"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, Printer, Search, X } from "lucide-react";
import { toast } from "sonner";
import { apiFetch, apiFetchBlob, ApiError } from "@/lib/api-client";
import { ComboboxField } from "@/components/shared/combobox-field";
import { Button } from "@/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";

interface ContentCategoryItem {
	id: string;
	code: string;
	name: string;
	isActive?: boolean;
}

interface StudentOption {
	id: string;
	user?: { name: string };
	name?: string;
}

interface ReportExam {
	id: string;
	title: string;
	category: string | null;
	// Label tipe di-resolve server — mencakup kategori nonaktif yang tidak
	// dikembalikan endpoint /content-categories biasa.
	categoryLabel?: string;
	scheduledStartAt: string;
}

interface GroupOption {
	id: string;
	name: string;
}

interface ExamRecapRow {
	examId: string;
	title: string;
	categoryLabel: string;
	date: string;
	score: number;
	maxScore: number;
	percentage: number;
}

interface ExamRecap {
	student: { name: string };
	rows: ExamRecapRow[];
	examCount: number;
	avgPercentage: number | null;
}

function fmtDateShort(iso: string) {
	const d = new Date(iso);
	return Number.isNaN(d.getTime())
		? ""
		: d.toLocaleDateString("id-ID", {
				day: "numeric",
				month: "short",
				year: "numeric",
			});
}

/**
 * Halaman "Laporan Hasil Belajar" — dokumen resmi bergaya kop bimbel:
 * matriks nilai per mapel dari ujian yang dicentang (bebas lintas tipe),
 * plus tabel perbandingan dari 2 ujian yang dipilih sendiri (opsional).
 * audience:
 *  - "self"   : siswa — laporan diri sendiri.
 *  - "parent" : ortu — pilih anak dulu.
 *  - "staff"  : admin akademik/owner — pilih siswa.
 *  - "tutor"  : tutor — pilih siswa dari kelompok yang dia ampu.
 */
export function LearningReportPage({
	audience,
}: {
	audience: "self" | "parent" | "staff" | "tutor";
}) {
	const [groupId, setGroupId] = useState("");
	const [studentId, setStudentId] = useState("");
	// Ujian yang disertakan — bawaan KOSONG: pengguna memfilter tipe dulu lalu
	// mencentang ujiannya, alih-alih membuang satu per satu dari daftar penuh.
	const [included, setIncluded] = useState<Set<string>>(new Set());
	const [examSearch, setExamSearch] = useState("");
	// Filter tampilan daftar per tipe — tidak memengaruhi ujian yang sudah
	// terpilih, hanya menyaring baris checkbox yang terlihat.
	const [typeFilter, setTypeFilter] = useState("ALL");
	// Pasangan pembanding bebas — 2 ujian apa pun (TO SNBT Maret vs Mei, dsb).
	const [compareA, setCompareA] = useState("");
	const [compareB, setCompareB] = useState("");
	// Ganti siswa = ganti daftar ujian — pilihan & pembanding siswa sebelumnya
	// tidak berlaku lagi.
	useEffect(() => {
		setIncluded(new Set());
		setCompareA("");
		setCompareB("");
	}, [studentId]);
	const [busy, setBusy] = useState(false);
	const [reportHtml, setReportHtml] = useState<string | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);

	const catsQ = useQuery({
		queryKey: ["content-categories"],
		queryFn: () => apiFetch<ContentCategoryItem[]>("/content-categories"),
	});
	// Nama kategori dibaca dari SEMUA kategori termasuk nonaktif — ujian lama
	// masih membawa kode kategori yang sudah di-nonaktifkan (mis. AI-MASUK-PTN),
	// dan badge-nya tetap harus tampil sebagai nama, bukan kode mentah.
	const cats = catsQ.data ?? [];

	// Kelompok — kaskade pemilih siswa. /groups sudah auto-scope untuk tutor
	// (hanya kelompok yang dia ampu), jadi satu endpoint cukup untuk semua.
	const groupsQ = useQuery({
		queryKey: ["learning-report-groups", audience],
		queryFn: () => apiFetch<GroupOption[]>("/groups"),
		enabled: audience === "staff" || audience === "tutor",
	});
	const groups = groupsQ.data ?? [];

	const studentsQ = useQuery({
		queryKey: ["learning-report-students", audience, groupId],
		queryFn: () =>
			apiFetch<StudentOption[]>(
				audience === "parent"
					? "/me/children"
					: audience === "tutor"
						? `/analytics/my-students${groupId ? `?groupId=${groupId}` : ""}`
						: `/students${groupId ? `?groupId=${groupId}` : ""}`,
			),
		enabled: audience !== "self",
	});
	const students = studentsQ.data ?? [];

	// Rekap seluruh ujian — tabel referensi di bagian bawah halaman.
	const recapQ = useQuery({
		queryKey: ["exam-recap", audience, studentId],
		queryFn: () =>
			apiFetch<ExamRecap>(
				audience === "self"
					? "/analytics/my-exam-recap"
					: audience === "parent"
						? `/analytics/parent/child/${studentId}/exam-recap`
						: `/analytics/student/${studentId}/exam-recap`,
			),
		enabled: audience === "self" || !!studentId,
	});
	const recap = recapQ.data ?? null;

	// Ujian yang pernah dikerjakan — untuk pemilih "ujian yang disertakan".
	const examsQ = useQuery({
		queryKey: ["learning-report-exams", audience, studentId],
		queryFn: () =>
			apiFetch<ReportExam[]>(
				audience === "self"
					? "/analytics/my-report-exams"
					: audience === "parent"
						? `/analytics/parent/child/${studentId}/report-exams`
						: `/analytics/student/${studentId}/report-exams`,
			),
		enabled: audience === "self" || !!studentId,
	});
	const exams = examsQ.data ?? [];
	// Label tipe untuk badge/grup — dari definisi kategori konten.
	const catName = (code: string | null) =>
		code ? (cats.find((c) => c.code === code)?.name ?? code) : "Tanpa Tipe";
	// Label tampilan satu grup — label server menang (mencakup kategori
	// nonaktif), jatuh ke lookup kategori aktif lalu kode mentah.
	const groupName = (cat: string, list: ReportExam[]) =>
		cat ? (list[0]?.categoryLabel ?? catName(cat)) : "Tanpa Tipe";
	// Grup per tipe (urut tanggal dalam grup) — pola rapor: centang bebas lintas tipe.
	const examGroups = (() => {
		const map = new Map<string, ReportExam[]>();
		for (const e of [...exams].sort((a, b) => a.scheduledStartAt.localeCompare(b.scheduledStartAt))) {
			const key = e.category ?? "";
			if (!map.has(key)) map.set(key, []);
			map.get(key)!.push(e);
		}
		return [...map.entries()];
	})();
	// Grup yang tampil di daftar — disaring chip filter tipe bila aktif.
	const visibleGroups = typeFilter === "ALL"
		? examGroups
		: examGroups.filter(([cat]) => cat === typeFilter);
	const includedIds = exams
		.filter((e) => included.has(e.id))
		.map((e) => e.id);
	const includedExams = exams.filter((e) => included.has(e.id));
	// Pencarian memfilter baris checkbox — chip & hitungan tetap utuh.
	const searchLc = examSearch.trim().toLowerCase();
	const matchSearch = (e: ReportExam) =>
		!searchLc || e.title.toLowerCase().includes(searchLc);

	const toggleExam = (id: string, checked: boolean) => {
		const next = new Set(included);
		if (checked) next.add(id);
		else next.delete(id);
		setIncluded(next);
	};
	const setGroupChecked = (list: ReportExam[], checked: boolean) => {
		const next = new Set(included);
		for (const e of list) {
			if (checked) next.add(e.id);
			else next.delete(e.id);
		}
		setIncluded(next);
	};
	const setAllChecked = (checked: boolean) =>
		setIncluded(checked ? new Set(exams.map((e) => e.id)) : new Set());
	// Memilih ujian pembanding otomatis mencentangnya di daftar atas — pengguna
	// menganggap keduanya satu pilihan, dan laporan tanpa ujian tercentang tidak
	// bisa ditampilkan. Sebaliknya tidak pernah auto-lepas: ujian bisa jadi
	// sudah dicentang manual sebelum dipilih sebagai pembanding.
	const pickCompare = (setter: (v: string) => void) => (v: string) => {
		setter(v);
		if (v) {
			const next = new Set(included);
			next.add(v);
			setIncluded(next);
		}
	};

	// Opsi pembanding — semua ujian siswa, label dengan tanggal agar mudah
	// membedakan tryout bertajuk mirip beda waktu.
	const compareOptions = [...exams]
		.sort((a, b) => a.scheduledStartAt.localeCompare(b.scheduledStartAt))
		.map((e) => ({
			value: e.id,
			label: `${e.title} — ${fmtDateShort(e.scheduledStartAt)}`,
		}));

	const endpoint =
		audience === "self"
			? "/analytics/my-learning-report/print"
			: audience === "parent"
				? `/analytics/parent/child/${studentId}/learning-report/print`
				: `/analytics/student/${studentId}/learning-report/print`;

	async function handleShow() {
		if (audience !== "self" && !studentId) {
			toast.error(
				audience === "parent" ? "Pilih anak dulu." : "Pilih siswa dulu.",
			);
			return;
		}
		if (examsQ.isSuccess && includedIds.length === 0) {
			toast.error(
				exams.length === 0
					? "Belum ada ujian yang selesai dikerjakan."
					: "Centang minimal satu ujian yang disertakan.",
			);
			return;
		}
		if ((compareA && !compareB) || (!compareA && compareB)) {
			toast.error("Lengkapi kedua ujian pembanding, atau kosongkan keduanya.");
			return;
		}
		if (compareA && compareA === compareB) {
			toast.error("Ujian pembanding awal dan akhir harus berbeda.");
			return;
		}
		const params = new URLSearchParams();
		// Seleksi rapor selalu eksplisit — lintas tipe tanpa filter kategori.
		params.set("exams", includedIds.join(","));
		if (compareA && compareB) {
			params.set("compareA", compareA);
			params.set("compareB", compareB);
		}
		setBusy(true);
		try {
			const blob = await apiFetchBlob(`${endpoint}?${params}`);
			// Buang <script> auto-print dari dokumen — preview tidak boleh
			// langsung memunculkan dialog print; cetak lewat tombol.
			setReportHtml(
				(await blob.text()).replace(/<script[\s\S]*?<\/script>/gi, ""),
			);
		} catch (e) {
			toast.error(e instanceof ApiError ? e.message : "Gagal memuat laporan.");
		} finally {
			setBusy(false);
		}
	}

	async function handlePrintRecap() {
		const ep =
			audience === "self"
				? "/analytics/my-exam-recap/print"
				: audience === "parent"
					? `/analytics/parent/child/${studentId}/exam-recap/print`
					: `/analytics/student/${studentId}/exam-recap/print`;
		try {
			const blob = await apiFetchBlob(ep);
			// Buka di tab baru — dokumen punya auto-print, dialog cetak
			// langsung muncul di sana.
			window.open(URL.createObjectURL(blob), "_blank");
		} catch (e) {
			toast.error(e instanceof ApiError ? e.message : "Gagal memuat cetakan rekap.");
		}
	}

	const studentPicked = audience === "self" || !!studentId;

	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2 text-base">
					<FileText className="size-4.5 text-brand-blue-600" />
					Laporan Hasil Belajar
				</CardTitle>
				<CardDescription>
					Laporan resmi dengan kop bimbel ala rapor — centang ujian mana saja
					yang disertakan (bebas lintas tipe), nilai per mapel digabung dalam
					satu matriks. Opsional: pilih 2 ujian untuk dibandingkan (mis. try
					out awal vs akhir). Laporan ditampilkan langsung di bawah.
				</CardDescription>
			</CardHeader>
			<CardContent className="flex flex-col gap-4">
				<div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
					{audience === "staff" || audience === "tutor" ? (
						<div className="grid gap-1.5">
							<Label htmlFor="lrp-group">Kelompok</Label>
							<ComboboxField
								id="lrp-group"
								value={groupId}
								onChange={(v) => {
									setGroupId(v);
									// Siswa terpilih belum tentu anggota kelompok baru — reset.
									setStudentId("");
								}}
								options={groups.map((g) => ({ value: g.id, label: g.name }))}
								placeholder={groupsQ.isLoading ? "Memuat…" : "— Semua kelompok —"}
								emptyText="Tidak ada kelompok bernama itu."
							/>
						</div>
					) : null}
					{audience !== "self" ? (
						<div className="grid gap-1.5">
							<Label htmlFor="lrp-student">
								{audience === "parent" ? "Anak" : "Siswa"}
							</Label>
							<ComboboxField
								id="lrp-student"
								value={studentId}
								onChange={(v) => {
									setStudentId(v);
								}}
								options={students.map((s) => ({ value: s.id, label: s.user?.name ?? s.name ?? s.id }))}
								placeholder={studentsQ.isLoading ? "Memuat…" : "— Pilih —"}
								emptyText="Tidak ada siswa bernama itu."
							/>
						</div>
					) : null}
				</div>

				{studentPicked && (
					<div className="grid gap-2.5 rounded-md border border-brand-blue-200 bg-brand-blue-50/40 p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<Label className="text-sm font-semibold">
								Ujian yang disertakan dalam laporan
							</Label>
							<div className="flex items-center gap-2">
								<span className="text-xs text-muted-foreground">
									{includedIds.length} dari {exams.length} terpilih
								</span>
								{included.size < exams.length ? (
									<button
										type="button"
										className="text-xs text-brand-blue-700 hover:underline"
										onClick={() => setAllChecked(true)}
									>
										Pilih semua
									</button>
								) : null}
								{included.size > 0 ? (
									<button
										type="button"
										className="text-xs text-brand-blue-700 hover:underline"
										onClick={() => setAllChecked(false)}
									>
										Hapus semua
									</button>
								) : null}
							</div>
						</div>
						{examsQ.isLoading ? (
							<p className="text-sm text-muted-foreground">
								Memuat daftar ujian…
							</p>
						) : exams.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								Belum ada ujian yang sudah dikerjakan.
							</p>
						) : (
							<>
								<div className="relative">
									<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
									<input
										type="text"
										value={examSearch}
										onChange={(e) => setExamSearch(e.target.value)}
										placeholder="Ketik untuk mencari ujian…"
										className="h-9 w-full rounded-md border bg-background pr-3 pl-8 text-sm outline-none focus:border-brand-blue-400"
									/>
								</div>
								{includedExams.length > 0 ? (
									<div className="flex max-h-20 flex-wrap gap-1.5 overflow-y-auto">
										{includedExams.map((e) => (
											<span
												key={e.id}
												className="inline-flex items-center gap-1 rounded-full border border-brand-blue-300 bg-white px-2 py-0.5 text-xs"
											>
												<span className="max-w-40 truncate">{e.title}</span>
												<button
													type="button"
													aria-label={`Keluarkan ${e.title}`}
													className="text-muted-foreground hover:text-destructive"
													onClick={() => toggleExam(e.id, false)}
												>
													<X className="size-3" />
												</button>
											</span>
										))}
									</div>
								) : (
									<p className="text-xs text-muted-foreground">
										Belum ada ujian terpilih — centang di daftar bawah.
									</p>
								)}
								<div className="flex gap-1.5 overflow-x-auto pb-0.5">
									<button
										type="button"
										onClick={() => setTypeFilter("ALL")}
										className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
											typeFilter === "ALL"
												? "border-brand-blue-600 bg-brand-blue-600 text-white"
												: "bg-white text-muted-foreground hover:border-brand-blue-400 hover:text-foreground"
										}`}
									>
										Semua tipe · {exams.length}
									</button>
									{examGroups.map(([cat, list]) => (
										<button
											key={cat || "none"}
											type="button"
											onClick={() => setTypeFilter(cat)}
											className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
												typeFilter === cat
													? "border-brand-blue-600 bg-brand-blue-600 text-white"
													: "bg-white text-muted-foreground hover:border-brand-blue-400 hover:text-foreground"
											}`}
										>
											{groupName(cat, list)} · {list.length}
										</button>
									))}
								</div>
								<div className="flex max-h-72 flex-col gap-3 overflow-y-auto rounded-md border bg-white p-3">
									{visibleGroups.every(([, l]) => l.filter(matchSearch).length === 0) && (
										<p className="py-4 text-center text-xs text-muted-foreground">
											Tidak ada ujian yang cocok dengan filter/pencarian.
										</p>
									)}
									{visibleGroups.map(([cat, list]) => {
										const visible = list.filter(matchSearch);
										if (visible.length === 0) return null;
										const allIn = list.every((e) => included.has(e.id));
										return (
											<div key={cat || "none"} className="grid gap-1.5">
												<div className="flex items-center gap-2">
													<Badge variant="secondary">{groupName(cat, list)}</Badge>
													<span className="text-xs text-muted-foreground">
														{list.length} ujian
													</span>
													<button
														type="button"
														className="text-xs text-brand-blue-700 hover:underline"
														onClick={() => setGroupChecked(list, !allIn)}
													>
														{allIn ? "Kosongkan" : "Semua"}
													</button>
													<div className="h-px flex-1 bg-border" />
												</div>
												{visible.map((e) => {
													const checked = included.has(e.id);
													return (
														<label
															key={e.id}
															className="flex cursor-pointer items-center gap-2 text-sm"
														>
															<input
																type="checkbox"
																className="size-4 accent-brand-blue-600"
																checked={checked}
																onChange={(ev) => toggleExam(e.id, ev.target.checked)}
															/>
															<span className="min-w-0 flex-1 truncate">
																{e.title}
															</span>
															<Badge variant="outline" className="shrink-0">
																{fmtDateShort(e.scheduledStartAt)}
															</Badge>
														</label>
													);
												})}
											</div>
										);
									})}
								</div>
								<p className="text-xs text-muted-foreground">
									Nilai per mapel dari ujian terpilih digabung dalam satu
									matriks lintas tipe.
								</p>
							</>
						)}
					</div>
				)}

				{studentPicked && exams.length >= 2 && (
					<div className="grid gap-2 rounded-md border p-3">
						<Label className="text-sm font-semibold">
							Perbandingan ujian{" "}
							<span className="font-normal text-muted-foreground">(opsional)</span>
						</Label>
						<p className="text-xs text-muted-foreground">
							Pilih dua ujian untuk dibandingkan — mis. try out SNBT awal vs
							akhir program. Tabel perbandingan per mapel (beserta perubahan)
							tampil di dokumen laporan.
						</p>
						<div className="grid gap-3 sm:grid-cols-2">
							<div className="grid gap-1.5">
								<Label htmlFor="lrp-cmpa" className="text-xs">
									Ujian awal
								</Label>
								<ComboboxField
									id="lrp-cmpa"
									value={compareA}
									onChange={pickCompare(setCompareA)}
									options={compareOptions.filter((o) => o.value !== compareB)}
									placeholder="— Tidak dibandingkan —"
									emptyText="Tidak ada ujian bernama itu."
								/>
							</div>
							<div className="grid gap-1.5">
								<Label htmlFor="lrp-cmpb" className="text-xs">
									Ujian akhir
								</Label>
								<ComboboxField
									id="lrp-cmpb"
									value={compareB}
									onChange={pickCompare(setCompareB)}
									options={compareOptions.filter((o) => o.value !== compareA)}
									placeholder="— Tidak dibandingkan —"
									emptyText="Tidak ada ujian bernama itu."
								/>
							</div>
						</div>
					</div>
				)}

				<div className="flex flex-wrap items-center gap-2">
					<Button
						onClick={handleShow}
						disabled={
							busy ||
							includedIds.length === 0 ||
							(audience !== "self" && !studentId)
						}
					>
						<FileText className="mr-1.5 size-4" />
						{busy ? "Menyiapkan…" : "Tampilkan Laporan"}
					</Button>
					{reportHtml ? (
						<Button
							variant="outline"
							onClick={() => {
								// Cetak dari iframe preview — dokumen yang sama
								// persis, jadi hasil PDF = tampilan di layar.
								const win = iframeRef.current?.contentWindow;
								if (!win) {
									toast.error("Preview belum siap — coba lagi.");
									return;
								}
								win.focus();
								win.print();
							}}
						>
							<Printer className="mr-1.5 size-4" />
							Cetak / Simpan PDF
						</Button>
					) : null}
				</div>

				{reportHtml ? (
					// Preview lewat iframe — CSS global laporan (*, body, table)
					// terisolasi di dokumen iframe, tidak menimpa halaman
					// aplikasi (sebelumnya innerHTML → style bocor, layar
					// "mengecil"). Print dari iframe = persis tampilannya.
					<iframe
						ref={iframeRef}
						title="Preview laporan hasil belajar"
						srcDoc={reportHtml}
						className="mt-4 h-[80vh] w-full rounded-md border bg-white"
					/>
				) : null}

				{studentPicked && (
					<div className="grid gap-2 rounded-md border p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<Label className="text-sm font-semibold">
								Rekap Seluruh Ujian
								{recap ? (
									<span className="ml-2 font-normal text-muted-foreground">
										{recap.examCount} ujian selesai
									</span>
								) : null}
							</Label>
							{recap && recap.rows.length > 0 ? (
								<Button
									variant="outline"
									size="sm"
									onClick={handlePrintRecap}
								>
									<Printer className="mr-1.5 size-4" />
									Cetak Rekap
								</Button>
							) : null}
						</div>
						{recapQ.isLoading ? (
							<p className="text-sm text-muted-foreground">Memuat rekap ujian…</p>
						) : recapQ.isError ? (
							<p className="text-sm text-muted-foreground">Gagal memuat rekap ujian.</p>
						) : !recap || recap.rows.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								Belum ada ujian yang selesai dikerjakan.
							</p>
						) : (
							<div className="overflow-x-auto rounded-md border">
								<table className="w-full text-sm">
									<thead>
										<tr className="border-b bg-muted/50 text-left">
											<th className="px-3 py-2 font-medium">No</th>
											<th className="px-3 py-2 font-medium">Nama Ujian</th>
											<th className="px-3 py-2 font-medium">Tanggal</th>
											<th className="px-3 py-2 font-medium">Tipe</th>
											<th className="px-3 py-2 text-center font-medium">Nilai</th>
											<th className="px-3 py-2 text-center font-medium">Maks</th>
											<th className="px-3 py-2 text-center font-medium">%</th>
										</tr>
									</thead>
									<tbody>
										{recap.rows.map((r, i) => (
											<tr key={r.examId} className="border-b last:border-0">
												<td className="px-3 py-2 text-muted-foreground">{i + 1}</td>
												<td className="px-3 py-2">{r.title}</td>
												<td className="px-3 py-2 whitespace-nowrap text-muted-foreground">
													{fmtDateShort(r.date)}
												</td>
												<td className="px-3 py-2 whitespace-nowrap">
													<Badge variant="outline">{r.categoryLabel}</Badge>
												</td>
												<td className="px-3 py-2 text-center tabular-nums">{r.score}</td>
												<td className="px-3 py-2 text-center tabular-nums text-muted-foreground">
													{r.maxScore}
												</td>
												<td className="px-3 py-2 text-center font-medium tabular-nums">
													{r.percentage}
												</td>
											</tr>
										))}
									</tbody>
									<tfoot>
										<tr className="bg-brand-blue-50 font-medium">
											<td colSpan={6} className="px-3 py-2">
												Rata-rata persentase ({recap.examCount} ujian)
											</td>
											<td className="px-3 py-2 text-center tabular-nums">
												{recap.avgPercentage ?? "-"}
											</td>
										</tr>
									</tfoot>
								</table>
							</div>
						)}
					</div>
				)}
			</CardContent>
		</Card>
	);
}
