"use client";

import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, Printer } from "lucide-react";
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
 * matriks nilai per mapel dari satu/beberapa ujian terpilih (checkbox),
 * tabel Tes Kemampuan Dasar opsional + grafik + tanda tangan.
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
	const [category, setCategory] = useState("");
	const [basic, setBasic] = useState("");
	// null = semua ujian kategori tsb disertakan (default).
	const [excluded, setExcluded] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [reportHtml, setReportHtml] = useState<string | null>(null);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);

	const catsQ = useQuery({
		queryKey: ["content-categories"],
		queryFn: () => apiFetch<ContentCategoryItem[]>("/content-categories"),
	});
	const cats = (catsQ.data ?? []).filter((c) => c.isActive !== false);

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

	// Rekap seluruh ujian — tampil otomatis begitu siswa dipilih.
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

	// Ujian yang pernah dikerjakan — untuk checkbox "ujian yang disertakan".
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
	const catExams = exams.filter((e) => e.category === category);
	const includedIds = catExams
		.filter((e) => !excluded.has(e.id))
		.map((e) => e.id);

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
		if (!category) {
			toast.error("Pilih tipe ujian utama dulu (mis. TKA / Try Out).");
			return;
		}
		if (examsQ.isSuccess && catExams.length > 0 && includedIds.length === 0) {
			toast.error("Centang minimal satu ujian yang disertakan.");
			return;
		}
		const params = new URLSearchParams({ category });
		if (basic && basic !== category) params.set("basic", basic);
		// Kirim subset id kalau ada yang di-uncheck; kosong = semua.
		if (includedIds.length > 0 && includedIds.length < catExams.length) {
			params.set("exams", includedIds.join(","));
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

	return (
		<Card>
			<CardHeader>
				<CardTitle className="flex items-center gap-2 text-base">
					<FileText className="size-4.5 text-brand-blue-600" />
					Laporan Hasil Belajar
				</CardTitle>
				<CardDescription>
					Laporan resmi dengan kop bimbel — pilih tipe ujian lalu centang
					tes/ujian yang disertakan (bisa beberapa), nilai per mapel dijumlah
					dalam satu matriks + tabel Tes Kemampuan Dasar, grafik, dan tanda
					tangan. Laporan ditampilkan langsung di bawah.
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
									setExcluded(new Set());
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
									setExcluded(new Set());
								}}
								options={students.map((s) => ({ value: s.id, label: s.user?.name ?? s.name ?? s.id }))}
								placeholder={studentsQ.isLoading ? "Memuat…" : "— Pilih —"}
								emptyText="Tidak ada siswa bernama itu."
							/>
						</div>
					) : null}
					<div className="grid gap-1.5">
						<Label htmlFor="lrp-cat">Tipe ujian utama</Label>
						<ComboboxField
							id="lrp-cat"
							value={category}
							onChange={(v) => {
								setCategory(v);
								setExcluded(new Set());
							}}
							options={cats.map((c) => ({ value: c.code, label: c.name }))}
							placeholder={catsQ.isLoading ? "Memuat…" : "— Pilih tipe (mis. TKA / TO / UTBK) —"}
							emptyText="Tidak ada tipe bernama itu."
						/>
					</div>
					<div className="grid gap-1.5">
						<Label htmlFor="lrp-basic">
							Tes Kemampuan Dasar (opsional)
						</Label>
						<ComboboxField
							id="lrp-basic"
							value={basic}
							onChange={setBasic}
							options={cats.filter((c) => c.code !== category).map((c) => ({ value: c.code, label: c.name }))}
							placeholder="— Tidak ada —"
							emptyText="Tidak ada tipe bernama itu."
						/>
					</div>
				</div>

				{(audience === "self" || studentId) && (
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

				{category ? (
					<div className="grid gap-2">
						<Label>Ujian yang disertakan</Label>
						{examsQ.isLoading ? (
							<p className="text-sm text-muted-foreground">
								Memuat daftar ujian…
							</p>
						) : catExams.length === 0 ? (
							<p className="text-sm text-muted-foreground">
								Belum ada ujian bertipe ini yang sudah dikerjakan — laporan
								akan kosong untuk tabel utama.
							</p>
						) : (
							<div className="flex max-h-44 flex-col gap-1.5 overflow-y-auto rounded-md border p-3">
								{catExams.map((e) => {
									const checked = !excluded.has(e.id);
									return (
										<label
											key={e.id}
											className="flex cursor-pointer items-center gap-2 text-sm"
										>
											<input
												type="checkbox"
												className="size-4 accent-brand-blue-600"
												checked={checked}
												onChange={() => {
													const next = new Set(excluded);
													if (checked) next.add(e.id);
													else next.delete(e.id);
													setExcluded(next);
												}}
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
						)}
						{catExams.length > 0 ? (
							<p className="text-xs text-muted-foreground">
								{includedIds.length} dari {catExams.length} ujian disertakan.
							</p>
						) : null}
					</div>
				) : null}

				<div className="flex flex-wrap items-center gap-2">
					<Button
						onClick={handleShow}
						disabled={
							busy ||
							!category ||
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
			</CardContent>
		</Card>
	);
}
