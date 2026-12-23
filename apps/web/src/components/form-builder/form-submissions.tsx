"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
	CheckCircle2,
	Eye,
	FileDown,
	Inbox,
	Loader2,
	Phone,
	Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/shared/empty-state";
import { ListPager } from "@/components/shared/list-pager";
import { apiFetch, ApiError, resolveAssetUrl } from "@/lib/api-client";

interface AnswerRow {
	id: string;
	value: string;
	question: { id: string; label: string; type: string; sortOrder: number };
}

export interface SubmissionRow {
	id: string;
	status: "NEW" | "CONTACTED" | "VERIFIED" | "REJECTED";
	programInterest: string | null;
	reviewerNotes: string | null;
	reviewedAt: string | null;
	createdAt: string;
	reviewedBy: { name: string } | null;
	answers: AnswerRow[];
}

interface SubmissionListResponse {
	total: number;
	page: number;
	pageSize: number;
	counts: Record<string, number>;
	rows: SubmissionRow[];
}

const STATUS_META: Record<string, { label: string; variant: "secondary" | "outline" | "destructive" | "default" }> = {
	NEW: { label: "Baru", variant: "default" },
	CONTACTED: { label: "Sudah Dihubungi", variant: "secondary" },
	VERIFIED: { label: "Terverifikasi", variant: "secondary" },
	REJECTED: { label: "Ditolak", variant: "destructive" },
};

const STATUS_TABS = [
	{ value: "NEW", label: "Baru" },
	{ value: "CONTACTED", label: "Dihubungi" },
	{ value: "VERIFIED", label: "Terverifikasi" },
	{ value: "REJECTED", label: "Ditolak" },
	{ value: "", label: "Semua" },
];

function fmtDate(iso: string) {
	return new Date(iso).toLocaleString("id-ID", {
		day: "numeric",
		month: "short",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
}

/** Jawaban teks untuk ringkasan — checkbox dipecah, file dilewati. */
function answerText(a: AnswerRow): string {
	if (a.question.type === "FILE") return "[file]";
	if (a.question.type === "CHECKBOX") {
		try {
			return (JSON.parse(a.value) as string[]).join(", ");
		} catch {
			return a.value;
		}
	}
	return a.value;
}

/** Tebak nomor HP dari jawaban untuk tombol WA cepat. */
function findPhone(row: SubmissionRow): string | null {
	for (const a of row.answers) {
		if (a.question.type !== "PHONE") continue;
		const digits = a.value.replace(/[^\d+]/g, "");
		if (digits.length >= 9) return digits;
	}
	return null;
}

function waLink(phone: string): string {
	let p = phone.replace(/^\+/, "");
	if (p.startsWith("0")) p = `62${p.slice(1)}`;
	return `https://wa.me/${p}`;
}

/** Inbox kiriman formulir info pendaftaran — verifikasi oleh admin finance,
 *  terlihat juga oleh admin academic (read sesuai permission). */
export function FormSubmissions({ canReview }: { canReview: boolean }) {
	const qc = useQueryClient();
	const [status, setStatus] = useState("NEW");
	const [searchInput, setSearchInput] = useState("");
	const [search, setSearch] = useState("");
	const [page, setPage] = useState(0);
	const [pageSize, setPageSize] = useState(10);
	const [detail, setDetail] = useState<SubmissionRow | null>(null);
	const [reviewNotes, setReviewNotes] = useState("");
	const [reviewStatus, setReviewStatus] = useState<string>("");

	const listQ = useQuery({
		queryKey: ["form-submissions", status, search, page, pageSize],
		queryFn: () => {
			const params = new URLSearchParams();
			if (status) params.set("status", status);
			if (search) params.set("search", search);
			params.set("page", String(page));
			params.set("pageSize", String(pageSize));
			return apiFetch<SubmissionListResponse>(`/form-submissions?${params}`);
		},
	});

	function invalidate() {
		qc.invalidateQueries({ queryKey: ["form-submissions"] });
	}

	const reviewM = useMutation({
		mutationFn: (args: { id: string; status: string; reviewerNotes?: string }) =>
			apiFetch(`/form-submissions/${args.id}/review`, {
				method: "PATCH",
				body: { status: args.status, reviewerNotes: args.reviewerNotes },
			}),
		onSuccess: () => {
			toast.success("Status kiriman diperbarui.");
			invalidate();
			setDetail(null);
		},
		onError: (err) =>
			toast.error(err instanceof ApiError ? err.message : "Gagal menyimpan."),
	});

	const deleteM = useMutation({
		mutationFn: (id: string) =>
			apiFetch(`/form-submissions/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast.success("Kiriman dihapus.");
			invalidate();
			setDetail(null);
		},
		onError: (err) =>
			toast.error(err instanceof ApiError ? err.message : "Gagal menghapus."),
	});

	const rows = listQ.data?.rows ?? [];
	const counts = listQ.data?.counts ?? {};
	const pageCount = Math.max(1, Math.ceil((listQ.data?.total ?? 0) / pageSize));

	function summary(row: SubmissionRow): string {
		return row.answers
			.filter((a) => a.question.type !== "FILE")
			.slice(0, 2)
			.map((a) => answerText(a).slice(0, 40))
			.join(" · ");
	}

	function openDetail(row: SubmissionRow) {
		setDetail(row);
		setReviewNotes(row.reviewerNotes ?? "");
		setReviewStatus(row.status);
	}

	return (
		<div className="flex flex-col gap-4">
			{/* Tab status dengan hitungan */}
			<div className="flex flex-wrap items-center gap-2">
				{STATUS_TABS.map((t) => {
					const active = status === t.value;
					const count = t.value ? (counts[t.value] ?? 0) : listQ.data?.total;
					return (
						<button
							key={t.value || "all"}
							type="button"
							onClick={() => {
								setStatus(t.value);
								setPage(0);
							}}
							className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
								active
									? "border-brand-blue-600 bg-brand-blue-600 text-white"
									: "border-input bg-background hover:border-brand-blue-400"
							}`}
						>
							{t.label}
							{t.value && count !== undefined ? (
								<span className={`ml-1.5 tabular-nums ${active ? "text-white/80" : "text-muted-foreground"}`}>
									{count}
								</span>
							) : null}
						</button>
					);
				})}
				<form
					className="ml-auto flex items-center gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						setSearch(searchInput.trim());
						setPage(0);
					}}
				>
					<Input
						value={searchInput}
						onChange={(e) => setSearchInput(e.target.value)}
						placeholder="Cari isi jawaban…"
						className="h-8 w-48 text-xs"
					/>
					<Button type="submit" size="sm" variant="outline" className="h-8 text-xs">
						Cari
					</Button>
				</form>
			</div>

			{listQ.isLoading ? (
				<div className="flex flex-col gap-2">
					{[1, 2, 3].map((i) => (
						<Skeleton key={i} className="h-16 rounded-xl" />
					))}
				</div>
			) : rows.length === 0 ? (
				<EmptyState
					icon={Inbox}
					title="Belum ada kiriman"
					description={
						status
							? "Tidak ada kiriman berstatus ini — coba tab lain atau ubah pencarian."
							: "Kiriman formulir dari halaman /info-pendaftaran akan muncul di sini."
					}
				/>
			) : (
				<div className="flex flex-col gap-2">
					{rows.map((row) => {
						const meta = STATUS_META[row.status] ?? STATUS_META.NEW;
						return (
							<Card key={row.id}>
								<CardContent className="flex items-center gap-3 px-4 py-3">
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className="text-sm font-medium">
												{summary(row) || "(tanpa jawaban teks)"}
											</span>
											<Badge variant={meta.variant} className="text-[11px]">
												{meta.label}
											</Badge>
											{row.programInterest ? (
												<Badge variant="outline" className="text-[11px]">
													{row.programInterest}
												</Badge>
											) : null}
										</div>
										<p className="mt-0.5 text-xs text-muted-foreground">
											{fmtDate(row.createdAt)}
											{row.reviewedBy ? ` · ditinjau ${row.reviewedBy.name}` : ""}
										</p>
									</div>
									<Button
										size="sm"
										variant="ghost"
										className="icon-sm shrink-0"
										onClick={() => openDetail(row)}
										aria-label="Detail"
									>
										<Eye className="size-4" />
									</Button>
								</CardContent>
							</Card>
						);
					})}
				</div>
			)}

			<ListPager
				page={page}
				pageCount={pageCount}
				total={listQ.data?.total ?? 0}
				shown={rows.length}
				onPageChange={setPage}
				pageSize={pageSize}
				onPageSizeChange={(s) => {
					setPageSize(s);
					setPage(0);
				}}
			/>

			{/* Dialog detail + verifikasi */}
			<Dialog open={!!detail} onOpenChange={(open) => !open && setDetail(null)}>
				<DialogContent className="max-w-lg">
					<DialogHeader>
						<DialogTitle>Detail Kiriman Formulir</DialogTitle>
						<DialogDescription>
							{detail ? fmtDate(detail.createdAt) : ""}
							{detail?.programInterest ? ` · minat ${detail.programInterest}` : ""}
						</DialogDescription>
					</DialogHeader>
					{detail ? (
						<div className="flex flex-col gap-4">
							<div className="flex flex-col gap-3 rounded-xl border bg-muted/30 p-4">
								{detail.answers.map((a) => (
									<div key={a.id} className="flex flex-col gap-0.5">
										<p className="text-xs font-medium text-muted-foreground">
											{a.question.label}
										</p>
										{a.question.type === "FILE" ? (
											<a
												href={resolveAssetUrl(a.value)}
												target="_blank"
												rel="noopener noreferrer"
												className="inline-flex items-center gap-1.5 text-sm text-brand-blue-600 underline"
											>
												<FileDown className="size-3.5" />
												Lihat file terupload
											</a>
										) : (
											<p className="text-sm whitespace-pre-wrap">{answerText(a)}</p>
										)}
									</div>
								))}
							</div>

							{/* Aksi cepat WA ke pengisi */}
							{findPhone(detail) ? (
								<a
									href={waLink(findPhone(detail)!)}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1.5 self-start rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
								>
									<Phone className="size-3.5" />
									Hubungi {findPhone(detail)} lewat WhatsApp
								</a>
							) : null}

							{canReview ? (
								<>
									<div className="flex flex-col gap-1.5">
										<Label>Status verifikasi</Label>
										<select
											value={reviewStatus}
											onChange={(e) => setReviewStatus(e.target.value)}
											className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
										>
											<option value="NEW">Baru — belum ditindaklanjuti</option>
											<option value="CONTACTED">Sudah dihubungi</option>
											<option value="VERIFIED">Terverifikasi / selesai</option>
											<option value="REJECTED">Ditolak / tidak valid</option>
										</select>
									</div>
									<div className="flex flex-col gap-1.5">
										<Label>Catatan peninjau (opsional)</Label>
										<Textarea
											value={reviewNotes}
											onChange={(e) => setReviewNotes(e.target.value)}
											rows={2}
											placeholder="mis. Sudah dihubungi, diminta datang Sabtu"
										/>
									</div>
								</>
							) : null}
						</div>
					) : null}
					<DialogFooter className="flex items-center gap-2">
						{canReview && detail ? (
							<>
								<Button
									variant="ghost"
									size="sm"
									className="mr-auto text-destructive"
									disabled={deleteM.isPending}
									onClick={() => {
										if (window.confirm("Hapus kiriman ini beserta seluruh jawabannya?")) {
											deleteM.mutate(detail.id);
										}
									}}
								>
									<Trash2 className="mr-1 size-4" />
									Hapus
								</Button>
								<Button variant="outline" onClick={() => setDetail(null)}>
									Tutup
								</Button>
								<Button
									disabled={reviewM.isPending}
									onClick={() =>
										detail &&
										reviewM.mutate({
											id: detail.id,
											status: reviewStatus,
											reviewerNotes: reviewNotes.trim() || undefined,
										})
									}
								>
									{reviewM.isPending ? (
										<Loader2 className="mr-1 size-4 animate-spin" />
									) : (
										<CheckCircle2 className="mr-1 size-4" />
									)}
									Simpan
								</Button>
							</>
						) : (
							<Button variant="outline" onClick={() => setDetail(null)}>
								Tutup
							</Button>
						)}
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
