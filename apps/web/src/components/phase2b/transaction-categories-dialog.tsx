"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Pencil, Plus, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { apiFetch, ApiError } from "@/lib/api-client";

export interface TransactionCategory {
	id: string;
	name: string;
	direction: "IN" | "OUT";
	isActive: boolean;
	sortOrder: number;
}

function err(e: unknown, fb: string) {
	return e instanceof ApiError ? e.message : fb;
}

/**
 * Manajemen tipe pemasukan/pengeluaran transaksi harian — tambah, ubah nama,
 * aktif/nonaktif, hapus (hanya bila belum dipakai transaksi). Dipakai dari
 * halaman Transaksi Harian; picker di form "Catat Transaksi" membaca daftar
 * yang sama.
 */
export function TransactionCategoriesDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (o: boolean) => void;
}) {
	const qc = useQueryClient();
	const [newName, setNewName] = useState<Record<"IN" | "OUT", string>>({ IN: "", OUT: "" });
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editName, setEditName] = useState("");

	const listQ = useQuery({
		queryKey: ["transaction-categories", "all"],
		queryFn: () => apiFetch<TransactionCategory[]>("/transaction-categories?all=1"),
		enabled: open,
	});

	const invalidate = () => {
		qc.invalidateQueries({ queryKey: ["transaction-categories"] });
	};

	const createM = useMutation({
		mutationFn: (input: { name: string; direction: "IN" | "OUT" }) =>
			apiFetch<TransactionCategory>("/transaction-categories", {
				method: "POST",
				body: input,
			}),
		onSuccess: (_, v) => {
			toast.success(`Tipe "${v.name}" ditambahkan.`);
			setNewName((p) => ({ ...p, [v.direction]: "" }));
			invalidate();
		},
		onError: (e) => toast.error(err(e, "Gagal menambah tipe.")),
	});

	const updateM = useMutation({
		mutationFn: (input: { id: string } & Partial<Pick<TransactionCategory, "name" | "isActive">>) =>
			apiFetch<TransactionCategory>(`/transaction-categories/${input.id}`, {
				method: "PATCH",
				body: { name: input.name, isActive: input.isActive },
			}),
		onSuccess: () => {
			setEditingId(null);
			invalidate();
		},
		onError: (e) => toast.error(err(e, "Gagal mengubah tipe.")),
	});

	const deleteM = useMutation({
		mutationFn: (id: string) =>
			apiFetch(`/transaction-categories/${id}`, { method: "DELETE" }),
		onSuccess: () => {
			toast.success("Tipe dihapus.");
			invalidate();
		},
		onError: (e) => toast.error(err(e, "Gagal menghapus tipe.")),
	});

	const renderSection = (direction: "IN" | "OUT", title: string) => {
		const items = (listQ.data ?? []).filter((c) => c.direction === direction);
		return (
			<div className="flex flex-col gap-2">
				<h3 className="text-sm font-semibold">{title}</h3>
				<div className="flex flex-col gap-1">
					{items.length === 0 ? (
						<p className="text-xs text-muted-foreground py-1">
							Belum ada tipe — tambahkan di bawah.
						</p>
					) : null}
					{items.map((c) => (
						<div
							key={c.id}
							className="flex items-center gap-1.5 rounded-md border px-2 py-1.5"
						>
							{editingId === c.id ? (
								<>
									<Input
										className="h-8 flex-1"
										value={editName}
										onChange={(e) => setEditName(e.target.value)}
										maxLength={100}
										autoFocus
										onKeyDown={(e) => {
											if (e.key === "Enter" && editName.trim()) {
												updateM.mutate({ id: c.id, name: editName.trim() });
											}
											if (e.key === "Escape") setEditingId(null);
										}}
									/>
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label="Simpan nama"
										title="Simpan"
										disabled={!editName.trim() || updateM.isPending}
										onClick={() => updateM.mutate({ id: c.id, name: editName.trim() })}
									>
										<Check className="size-4 text-primary" />
									</Button>
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label="Batal ubah"
										title="Batal"
										onClick={() => setEditingId(null)}
									>
										<X className="size-4" />
									</Button>
								</>
							) : (
								<>
									<span className={`flex-1 text-sm ${c.isActive ? "" : "text-muted-foreground line-through"}`}>
										{c.name}
									</span>
									{!c.isActive ? <Badge variant="outline" className="text-[10px]">Nonaktif</Badge> : null}
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label={`Ubah nama ${c.name}`}
										title="Ubah nama"
										onClick={() => { setEditingId(c.id); setEditName(c.name); }}
									>
										<Pencil className="size-4 text-primary" />
									</Button>
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label={c.isActive ? `Nonaktifkan ${c.name}` : `Aktifkan ${c.name}`}
										title={c.isActive ? "Nonaktifkan" : "Aktifkan lagi"}
										disabled={updateM.isPending}
										onClick={() => updateM.mutate({ id: c.id, isActive: !c.isActive })}
									>
										{c.isActive ? <X className="size-4 text-warning-600" /> : <Check className="size-4 text-emerald-600" />}
									</Button>
									<Button
										size="icon-sm"
										variant="ghost"
										aria-label={`Hapus ${c.name}`}
										title="Hapus (hanya bila belum dipakai)"
										disabled={deleteM.isPending}
										onClick={() => deleteM.mutate(c.id)}
									>
										<Trash2 className="size-4 text-destructive" />
									</Button>
								</>
							)}
						</div>
					))}
				</div>
				<div className="flex gap-1.5">
					<Input
						className="h-9 flex-1"
						placeholder={`Tipe ${title.toLowerCase()} baru…`}
						value={newName[direction]}
						maxLength={100}
						onChange={(e) => setNewName((p) => ({ ...p, [direction]: e.target.value }))}
						onKeyDown={(e) => {
							if (e.key === "Enter" && newName[direction].trim()) {
								createM.mutate({ name: newName[direction].trim(), direction });
							}
						}}
					/>
					<Button
						size="icon"
						variant="outline"
						aria-label={`Tambah tipe ${title.toLowerCase()}`}
						title="Tambah"
						disabled={!newName[direction].trim() || createM.isPending}
						onClick={() => createM.mutate({ name: newName[direction].trim(), direction })}
					>
						<Plus className="size-4" />
					</Button>
				</div>
			</div>
		);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>Kelola Tipe Transaksi</DialogTitle>
					<DialogDescription>
						Tipe pemasukan &amp; pengeluaran untuk pencatatan transaksi harian.
						Tipe yang sudah dipakai transaksi tidak bisa dihapus — nonaktifkan
						saja agar tidak muncul di pilihan.
					</DialogDescription>
				</DialogHeader>
				<div className="flex flex-col gap-5">
					{renderSection("IN", "Pemasukan")}
					{renderSection("OUT", "Pengeluaran")}
				</div>
			</DialogContent>
		</Dialog>
	);
}
