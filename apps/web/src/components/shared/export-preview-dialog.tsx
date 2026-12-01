"use client";

import { FileDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";

export interface ExportPreviewSection {
	title: string;
	headers: string[];
	rows: string[][];
}

/**
 * Pratinjau sebelum unduh export (Excel/CSV) — menampilkan persis kolom &
 * baris yang akan tertulis ke file, dengan ringkasan jumlah data. Konfirmasi
 * baru memicu unduhan sungguhan.
 */
export function ExportPreviewDialog({
	open,
	onOpenChange,
	title,
	fileLabel,
	headers,
	rows,
	sections,
	onConfirm,
	loading,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	/** mis. "laporan-rekap-program.xlsx" */
	fileLabel: string;
	headers?: string[];
	rows?: string[][];
	sections?: ExportPreviewSection[];
	onConfirm: () => void;
	loading?: boolean;
}) {
	const secs: ExportPreviewSection[] =
		sections && sections.length > 0
			? sections
			: [{ title: "", headers: headers ?? [], rows: rows ?? [] }];
	const totalRows = secs.reduce((n, s) => n + s.rows.length, 0);
	const PREVIEW_MAX = 10;

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-4xl">
				<DialogHeader>
					<DialogTitle>Pratinjau Export</DialogTitle>
					<DialogDescription>
						Data berikut yang akan diunduh sebagai{" "}
						<span className="font-mono font-medium">{fileLabel}</span> —{" "}
						{totalRows} baris data
						{secs.length > 1 ? ` dalam ${secs.length} tabel` : ""}. Periksa
						dulu sebelum mengunduh.
					</DialogDescription>
				</DialogHeader>

				<div className="flex max-h-[55vh] flex-col gap-4 overflow-y-auto pr-1">
					{secs.map((sec, si) => (
						<div key={si} className="flex flex-col gap-1.5">
							{sec.title ? (
								<p className="text-sm font-medium">
									{sec.title}{" "}
									<span className="font-normal text-muted-foreground">
										({sec.rows.length} baris × {sec.headers.length} kolom)
									</span>
								</p>
							) : (
								<p className="text-sm text-muted-foreground">
									{sec.rows.length} baris × {sec.headers.length} kolom
								</p>
							)}
							<div className="overflow-x-auto rounded-md border">
								<table className="w-full text-xs">
									<thead>
										<tr className="border-b bg-muted/50">
											<th className="px-2 py-1.5 text-left font-medium text-muted-foreground">
												#
											</th>
											{sec.headers.map((h, i) => (
												<th
													key={i}
													className="px-2 py-1.5 text-left font-medium whitespace-nowrap"
												>
													{h}
												</th>
											))}
										</tr>
									</thead>
									<tbody>
										{sec.rows.slice(0, PREVIEW_MAX).map((row, ri) => (
											<tr key={ri} className="border-b last:border-0">
												<td className="px-2 py-1 text-muted-foreground tabular-nums">
													{ri + 1}
												</td>
												{row.map((cell, ci) => (
													<td key={ci} className="px-2 py-1 whitespace-nowrap">
														{cell || "—"}
													</td>
												))}
											</tr>
										))}
									</tbody>
								</table>
							</div>
							{sec.rows.length > PREVIEW_MAX ? (
								<p className="text-xs text-muted-foreground">
									… dan {sec.rows.length - PREVIEW_MAX} baris lainnya ikut
									terunduh di file.
								</p>
							) : null}
						</div>
					))}
					{totalRows === 0 ? (
						<p className="py-6 text-center text-sm text-muted-foreground">
							Tidak ada data untuk filter/periode ini — file akan berisi
							header saja.
						</p>
					) : null}
				</div>

				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						Batal
					</Button>
					<Button onClick={onConfirm} disabled={loading}>
						<FileDown className="size-4" />
						{loading ? "Menyiapkan…" : "Unduh Sekarang"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
