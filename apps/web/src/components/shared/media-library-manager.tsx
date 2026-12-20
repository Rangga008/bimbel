"use client";

import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
	FileText,
	Images,
	LoaderCircle,
	Search,
	Trash2,
	Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/shared/empty-state";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { apiFetch, ApiError, resolveAssetUrl } from "@/lib/api-client";
import { useDebouncedValue } from "@/lib/use-debounced-value";
import type { MediaAssetItem } from "@/components/shared/image-picker-field";
import { FilterSheet } from "@/components/shared/filter-sheet";
import { ComboboxField } from "@/components/shared/combobox-field";
import { useSheetDraft } from "@/lib/use-sheet-draft";

const ACCEPTED =
	"image/jpeg,image/png,image/webp,image/gif,image/svg+xml,application/pdf,.pdf";

function errMsg(e: unknown, fallback: string) {
	return e instanceof ApiError ? e.message : fallback;
}

const CATEGORY_META = {
	ACADEMIC: {
		title: "Pustaka Media",
		subtitle:
			"Gambar untuk soal/konten dan PDF untuk materi. JPG/PNG/WebP/GIF/SVG maks 2MB, PDF maks 10MB.",
		empty: "Upload gambar/PDF pertama untuk dipakai di soal, materi, dan konten.",
	},
	FINANCE: {
		title: "Pustaka Keuangan",
		subtitle:
			"Bukti pembayaran, kwitansi hasil generate, dan dokumen keuangan lainnya.",
		empty: "Upload bukti pembayaran/dokumen keuangan pertama.",
	},
	BRANDING: {
		title: "Pustaka Branding",
		subtitle: "Logo dan aset identitas aplikasi.",
		empty: "Upload logo/aset branding pertama.",
	},
} as const;

type MediaCategory = keyof typeof CATEGORY_META;

/**
 * Halaman pustaka media per kategori — akademik (soal/materi), finance
 * (bukti & kwitansi), branding (logo). Backend menegakkan permission
 * per kategori.
 */
export function MediaLibraryManager({
	category = "ACADEMIC",
}: {
	category?: MediaCategory;
}) {
	const meta = CATEGORY_META[category];
	const qc = useQueryClient();
	const [search, setSearch] = useState("");
	const debouncedSearch = useDebouncedValue(search);
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [ext, setExt] = useState("");
	const [uploader, setUploader] = useState("");
	// Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
	const filterDraft = useSheetDraft(
		{ from, to, ext, uploader },
		(v) => { setFrom(v.from); setTo(v.to); setExt(v.ext); setUploader(v.uploader); },
	);
	const [deleteTarget, setDeleteTarget] = useState<MediaAssetItem | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const listQ = useQuery({
		queryKey: ["media-assets", category, debouncedSearch, from, to, ext, uploader],
		queryFn: () => {
			const p = new URLSearchParams({ category });
			if (debouncedSearch) p.set("search", debouncedSearch);
			if (from) p.set("from", from);
			if (to) p.set("to", to);
			if (ext) p.set("ext", ext);
			if (uploader) p.set("uploader", uploader);
			return apiFetch<MediaAssetItem[]>(`/media?${p.toString()}`);
		},
	});

	// Opsi "asal file" — nama pengupload yang pernah mengisi pustaka ini.
	const uploadersQ = useQuery({
		queryKey: ["media-uploaders", category],
		queryFn: () => apiFetch<string[]>(`/media/uploaders?category=${category}`),
	});

	const uploadM = useMutation({
		mutationFn: (f: File) => {
			const fd = new FormData();
			fd.append("file", f);
			fd.append("category", category);
			return apiFetch<MediaAssetItem>("/media", { method: "POST", body: fd });
		},
		onSuccess: () => {
			toast.success("File terupload ke pustaka.");
			qc.invalidateQueries({ queryKey: ["media-assets"] });
		},
		onError: (e) => toast.error(errMsg(e, "Gagal mengupload file.")),
	});

	const deleteM = useMutation({
		mutationFn: (id: string) => apiFetch(`/media/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast.success("File dihapus dari pustaka.");
			setDeleteTarget(null);
			qc.invalidateQueries({ queryKey: ["media-assets"] });
		},
		onError: (e) => toast.error(errMsg(e, "Gagal menghapus file.")),
	});

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div>
					<h1 className="text-2xl font-semibold tracking-tight">{meta.title}</h1>
					<p className="text-sm text-muted-foreground">{meta.subtitle}</p>
				</div>
				<Button
					onClick={() => fileInputRef.current?.click()}
					disabled={uploadM.isPending}
				>
					{uploadM.isPending ? (
						<LoaderCircle className="size-4 animate-spin" />
					) : (
						<Upload className="size-4" />
					)}
					Upload File
				</Button>
			</div>
			<input
				ref={fileInputRef}
				type="file"
				accept={ACCEPTED}
				className="hidden"
				onChange={(e) => {
					const f = e.target.files?.[0];
					if (f) uploadM.mutate(f);
					e.target.value = "";
				}}
			/>
			<div className="flex flex-wrap items-end gap-3">
				<div className="relative w-full max-w-xs">
					<Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder="Cari nama file..."
						className="pl-9"
					/>
				</div>
			<FilterSheet
				title="Filter Pustaka Media"
				activeCount={[from, to, ext, uploader].filter(Boolean).length}
				chips={[
					...(from ? [{ label: `Dari ${from}`, onRemove: () => setFrom("") }] : []),
					...(to ? [{ label: `Sampai ${to}`, onRemove: () => setTo("") }] : []),
					...(ext ? [{ label: `Tipe ${ext.toUpperCase()}`, onRemove: () => setExt("") }] : []),
					...(uploader ? [{ label: `Asal ${uploader}`, onRemove: () => setUploader("") }] : []),
				]}
				onReset={() => { filterDraft.reset(); setFrom(""); setTo(""); setExt(""); setUploader(""); }}
				onApply={filterDraft.apply}
			>
				<div className="flex flex-col gap-1.5">
					<span className="text-xs font-medium text-muted-foreground">Dari tanggal</span>
					<Input type="date" value={filterDraft.values.from} onChange={(e) => filterDraft.set('from', e.target.value)} />
				</div>
				<div className="flex flex-col gap-1.5">
					<span className="text-xs font-medium text-muted-foreground">Sampai tanggal</span>
					<Input type="date" value={filterDraft.values.to} onChange={(e) => filterDraft.set('to', e.target.value)} />
				</div>
				<ComboboxField
					id="media-filter-ext"
					label="Tipe file"
					value={filterDraft.values.ext}
					onChange={(v) => filterDraft.set('ext', v)}
					options={['jpg', 'png', 'webp', 'gif', 'svg', 'pdf', 'doc', 'docx'].map((x) => ({ value: x, label: x.toUpperCase() }))}
					placeholder="Semua tipe"
				/>
				<ComboboxField
					id="media-filter-uploader"
					label="Asal (pengupload)"
					value={filterDraft.values.uploader}
					onChange={(v) => filterDraft.set('uploader', v)}
					options={(uploadersQ.data ?? []).map((u) => ({ value: u, label: u }))}
					placeholder="Semua asal"
				/>
			</FilterSheet>
			</div>

			{listQ.isLoading ? (
				<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
					{Array.from({ length: 8 }).map((_, i) => (
						<div key={i} className="aspect-video animate-pulse rounded-lg bg-muted" />
					))}
				</div>
			) : listQ.data?.length ? (
				<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
					{listQ.data.map((a) => (
						<Card key={a.id} className="group overflow-hidden py-0">
							<a
								href={resolveAssetUrl(a.url)}
								target="_blank"
								rel="noopener noreferrer"
								className="block bg-muted/30"
							>
								{a.mime === "application/pdf" ? (
									<div className="flex aspect-video w-full flex-col items-center justify-center gap-1.5">
										<FileText className="size-9 text-brand-blue-500" />
										<span className="text-[10px] font-medium uppercase text-muted-foreground">
											Dokumen PDF
										</span>
									</div>
								) : (
									<img
										src={resolveAssetUrl(a.url)}
										alt={a.name}
										className="aspect-video w-full object-contain"
										loading="lazy"
									/>
								)}
							</a>
							<CardContent className="flex items-center justify-between gap-2 px-3 py-2">
								<div className="min-w-0">
									<p className="truncate text-xs font-medium" title={a.name}>
										{a.name}
									</p>
									<p className="text-[11px] text-muted-foreground">
										{(a.size / 1024).toFixed(0)} KB
										{a.uploadedBy ? ` · ${a.uploadedBy}` : ""}
										{a.createdAt
											? ` · ${new Date(a.createdAt).toLocaleDateString("id-ID")}`
											: ""}
									</p>
								</div>
								<Button
									variant="ghost"
									size="sm"
									className="size-7 shrink-0 p-0 text-destructive"
									aria-label={`Hapus ${a.name}`}
									onClick={() => setDeleteTarget(a)}
								>
									<Trash2 className="size-3.5" />
								</Button>
							</CardContent>
						</Card>
					))}
				</div>
			) : (
				<EmptyState
					icon={Images}
					title={search ? "File tidak ditemukan" : "Pustaka masih kosong"}
					description={
						search
							? `Tidak ada file yang cocok dengan "${search}".`
							: meta.empty
					}
				/>
			)}

			<ConfirmDialog
				open={deleteTarget !== null}
				onOpenChange={(o) => !o && setDeleteTarget(null)}
				title="Hapus file?"
				description={`"${deleteTarget?.name}" dihapus permanen. Soal/materi yang sudah memakainya akan kehilangan file.`}
				confirmLabel="Hapus"
				pending={deleteM.isPending}
				onConfirm={() => deleteTarget && deleteM.mutate(deleteTarget.id)}
			/>
		</div>
	);
}
