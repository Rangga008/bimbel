"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
	ArrowDown,
	ArrowUp,
	Eye,
	EyeOff,
	FileUp,
	GripVertical,
	Pencil,
	Plus,
	Trash2,
	X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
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
import { apiFetch, ApiError } from "@/lib/api-client";

export interface FormQuestionRow {
	id: string;
	label: string;
	type: string;
	options: string[] | null;
	required: boolean;
	helpText: string | null;
	sortOrder: number;
	isActive: boolean;
}

const TYPE_LABEL: Record<string, string> = {
	TEXT: "Teks singkat",
	TEXTAREA: "Teks panjang",
	DATE: "Tanggal",
	PHONE: "No. HP",
	NUMBER: "Angka",
	SELECT: "Dropdown",
	RADIO: "Pilihan tunggal",
	CHECKBOX: "Pilihan ganda",
	FILE: "Upload file",
};

const TYPE_OPTIONS = Object.entries(TYPE_LABEL).map(([value, label]) => ({
	value,
	label,
}));

const CHOICE_TYPES = new Set(["SELECT", "RADIO", "CHECKBOX"]);

interface DraftState {
	label: string;
	type: string;
	options: string[];
	required: boolean;
	helpText: string;
}

const EMPTY_DRAFT: DraftState = {
	label: "",
	type: "TEXT",
	options: [],
	required: false,
	helpText: "",
};

/** Kelola susunan pertanyaan formulir info pendaftaran publik (finance). */
export function FormBuilderManager({ canManage }: { canManage: boolean }) {
	const qc = useQueryClient();
	const [dialogOpen, setDialogOpen] = useState(false);
	const [editing, setEditing] = useState<FormQuestionRow | null>(null);
	const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);

	const questionsQ = useQuery({
		queryKey: ["form-builder-questions"],
		queryFn: () => apiFetch<FormQuestionRow[]>("/form-builder/questions?all=1"),
	});
	const questions = questionsQ.data ?? [];

	function invalidate() {
		qc.invalidateQueries({ queryKey: ["form-builder-questions"] });
	}

	const saveM = useMutation({
		mutationFn: (payload: { id?: string; body: Record<string, unknown> }) =>
			payload.id
				? apiFetch(`/form-builder/questions/${payload.id}`, {
						method: "PATCH",
						body: payload.body,
					})
				: apiFetch("/form-builder/questions", { method: "POST", body: payload.body }),
		onSuccess: () => {
			toast.success(editing ? "Pertanyaan diperbarui." : "Pertanyaan ditambahkan.");
			setDialogOpen(false);
			invalidate();
		},
		onError: (err) =>
			toast.error(err instanceof ApiError ? err.message : "Gagal menyimpan."),
	});

	const deleteM = useMutation({
		mutationFn: (id: string) =>
			apiFetch(`/form-builder/questions/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast.success("Pertanyaan dihapus.");
			invalidate();
		},
		onError: (err) =>
			toast.error(err instanceof ApiError ? err.message : "Gagal menghapus."),
	});

	const reorderM = useMutation({
		mutationFn: ({ id, sortOrder }: { id: string; sortOrder: number }) =>
			apiFetch(`/form-builder/questions/${id}`, {
				method: "PATCH",
				body: { sortOrder },
			}),
		onSuccess: invalidate,
		onError: () => toast.error("Gagal mengubah urutan."),
	});

	const toggleM = useMutation({
		mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
			apiFetch(`/form-builder/questions/${id}`, {
				method: "PATCH",
				body: { isActive },
			}),
		onSuccess: invalidate,
		onError: (err) =>
			toast.error(err instanceof ApiError ? err.message : "Gagal mengubah status."),
	});

	function openCreate() {
		setEditing(null);
		setDraft(EMPTY_DRAFT);
		setDialogOpen(true);
	}

	function openEdit(q: FormQuestionRow) {
		setEditing(q);
		setDraft({
			label: q.label,
			type: q.type,
			options: q.options ?? [],
			required: q.required,
			helpText: q.helpText ?? "",
		});
		setDialogOpen(true);
	}

	function handleSave() {
		if (!draft.label.trim()) {
			toast.error("Label pertanyaan wajib diisi.");
			return;
		}
		const cleanOptions = draft.options.map((o) => o.trim()).filter(Boolean);
		if (CHOICE_TYPES.has(draft.type) && !cleanOptions.length) {
			toast.error("Jenis pilihan wajib punya minimal 1 opsi jawaban.");
			return;
		}
		saveM.mutate({
			id: editing?.id,
			body: {
				label: draft.label.trim(),
				type: draft.type,
				options: CHOICE_TYPES.has(draft.type) ? cleanOptions : undefined,
				required: draft.required,
				helpText: draft.helpText.trim() || undefined,
			},
		});
	}

	function move(index: number, dir: -1 | 1) {
		const target = questions[index + dir];
		const current = questions[index];
		if (!target || !current) return;
		// Tukar sortOrder keduanya — aman walau nilai awal sama (fallback index).
		reorderM.mutate({ id: current.id, sortOrder: target.sortOrder });
		reorderM.mutate({ id: target.id, sortOrder: current.sortOrder });
		if (target.sortOrder === current.sortOrder) {
			reorderM.mutate({ id: target.id, sortOrder: current.sortOrder + dir });
		}
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p className="text-sm text-muted-foreground">
					Susun pertanyaan yang tampil di halaman publik{" "}
					<a href="/info-pendaftaran" target="_blank" rel="noopener noreferrer" className="text-brand-blue-600 underline">
						/info-pendaftaran
					</a>
					. Pertanyaan nonaktif tidak tampil tapi riwayat jawabannya tersimpan.
				</p>
				{canManage ? (
					<Button size="sm" className="gap-1.5" onClick={openCreate}>
						<Plus className="size-4" /> Tambah Pertanyaan
					</Button>
				) : null}
			</div>

			{questionsQ.isLoading ? (
				<div className="flex flex-col gap-2">
					{[1, 2, 3].map((i) => (
						<Skeleton key={i} className="h-16 rounded-xl" />
					))}
				</div>
			) : questions.length === 0 ? (
				<EmptyState
					icon={FileUp}
					title="Belum ada pertanyaan"
					description="Tambahkan pertanyaan pertama — formulir publik langsung menampilkannya begitu ada pertanyaan aktif."
				/>
			) : (
				<div className="flex flex-col gap-2">
					{questions.map((q, i) => (
						<Card key={q.id} className={q.isActive ? "" : "opacity-60"}>
							<CardContent className="flex flex-wrap items-center gap-3 px-4 py-3">
								<GripVertical className="size-4 shrink-0 text-muted-foreground/50" />
								<div className="min-w-0 w-full sm:w-auto sm:flex-1">
									<div className="flex flex-wrap items-center gap-2">
										<span className="font-medium">
											{q.label}
											{q.required ? <span className="ml-0.5 text-destructive">*</span> : null}
										</span>
										<Badge variant="secondary" className="text-[11px]">
											{TYPE_LABEL[q.type] ?? q.type}
										</Badge>
										{!q.isActive ? (
											<Badge variant="outline" className="text-[11px]">
												Nonaktif
											</Badge>
										) : null}
									</div>
									{q.options?.length ? (
										<p className="mt-0.5 truncate text-xs text-muted-foreground">
											Opsi: {q.options.join(" · ")}
										</p>
									) : null}
								</div>
								{canManage ? (
									<div className="flex shrink-0 items-center gap-1">
										<Button
											size="sm"
											variant="ghost"
											className="icon-sm"
											disabled={i === 0 || reorderM.isPending}
											onClick={() => move(i, -1)}
											aria-label="Naik"
										>
											<ArrowUp className="size-4" />
										</Button>
										<Button
											size="sm"
											variant="ghost"
											className="icon-sm"
											disabled={i === questions.length - 1 || reorderM.isPending}
											onClick={() => move(i, 1)}
											aria-label="Turun"
										>
											<ArrowDown className="size-4" />
										</Button>
										<Button
											size="sm"
											variant="ghost"
											className="icon-sm"
											onClick={() => openEdit(q)}
											aria-label="Edit"
										>
											<Pencil className="size-4" />
										</Button>
										<Button
											size="sm"
											variant="ghost"
											className="icon-sm"
											onClick={() => toggleM.mutate({ id: q.id, isActive: !q.isActive })}
											aria-label={q.isActive ? "Nonaktifkan" : "Aktifkan"}
											title={q.isActive ? "Nonaktifkan" : "Aktifkan"}
										>
											{q.isActive ? <EyeOff className="size-4" /> : <Eye className="size-4 text-emerald-600" />}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											className="icon-sm text-destructive"
											disabled={deleteM.isPending}
											onClick={() => {
												if (window.confirm(`Hapus pertanyaan "${q.label}"?`)) {
													deleteM.mutate(q.id);
												}
											}}
											aria-label="Hapus"
										>
											<Trash2 className="size-4" />
										</Button>
									</div>
								) : null}
							</CardContent>
						</Card>
					))}
				</div>
			)}

			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent className="max-w-lg">
					<DialogHeader>
						<DialogTitle>{editing ? "Edit Pertanyaan" : "Tambah Pertanyaan"}</DialogTitle>
						<DialogDescription>
							Pertanyaan aktif langsung tampil di formulir publik.
						</DialogDescription>
					</DialogHeader>
					<div className="flex flex-col gap-4">
						<div className="flex flex-col gap-1.5">
							<Label>Label pertanyaan</Label>
							<Input
								value={draft.label}
								onChange={(e) => setDraft({ ...draft, label: e.target.value })}
								placeholder="mis. Nama lengkap calon siswa"
							/>
						</div>
						<div className="flex flex-col gap-1.5">
							<Label>Jenis jawaban</Label>
							<select
								value={draft.type}
								onChange={(e) => setDraft({ ...draft, type: e.target.value })}
								className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
							>
								{TYPE_OPTIONS.map((t) => (
									<option key={t.value} value={t.value}>
										{t.label}
									</option>
								))}
							</select>
						</div>
						{CHOICE_TYPES.has(draft.type) ? (
							<div className="flex flex-col gap-1.5">
								<Label>Opsi jawaban</Label>
								<div className="flex flex-col gap-2">
									{draft.options.map((opt, i) => (
										<div key={i} className="flex items-center gap-2">
											<Input
												value={opt}
												onChange={(e) =>
													setDraft({
														...draft,
														options: draft.options.map((o, j) =>
															j === i ? e.target.value : o,
														),
													})
												}
												placeholder={`Opsi ${i + 1}`}
											/>
											<Button
												size="sm"
												variant="ghost"
												className="icon-sm shrink-0"
												onClick={() =>
													setDraft({
														...draft,
														options: draft.options.filter((_, j) => j !== i),
													})
												}
												aria-label="Hapus opsi"
											>
												<X className="size-4" />
											</Button>
										</div>
									))}
									<Button
										size="sm"
										variant="outline"
										className="gap-1.5 self-start"
										onClick={() =>
											setDraft({ ...draft, options: [...draft.options, ""] })
										}
									>
										<Plus className="size-4" /> Tambah Opsi
									</Button>
								</div>
							</div>
						) : null}
						<div className="flex flex-col gap-1.5">
							<Label>Teks bantuan (opsional)</Label>
							<Textarea
								value={draft.helpText}
								onChange={(e) => setDraft({ ...draft, helpText: e.target.value })}
								rows={2}
								placeholder="mis. Isi nomor yang aktif WhatsApp"
							/>
						</div>
						<div className="flex items-center gap-2">
							<Checkbox
								id="q-required"
								checked={draft.required}
								onCheckedChange={(c) => setDraft({ ...draft, required: c === true })}
							/>
							<Label htmlFor="q-required" className="font-normal">
								Wajib diisi pengisi formulir
							</Label>
						</div>
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setDialogOpen(false)}>
							Batal
						</Button>
						<Button onClick={handleSave} disabled={saveM.isPending}>
							{saveM.isPending ? "Menyimpan…" : "Simpan"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
