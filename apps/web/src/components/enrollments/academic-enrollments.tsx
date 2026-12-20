"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ClipboardList, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/shared/empty-state";
import { ListPager } from "@/components/shared/list-pager";
import { ComboboxField } from "@/components/shared/combobox-field";
import { EnrollmentStatusTabs } from "./status-tabs";
import { PrintStatementButton } from "./statement-print";
import { apiFetch, ApiError } from "@/lib/api-client";
import type { GroupListItem } from "@/lib/phase1b-types";
import { ENROLLMENT_STATUS_META, type StaffEnrollment } from "./finance-enrollments";
import { FilterSheet } from "@/components/shared/filter-sheet";
import { useSheetDraft } from "@/lib/use-sheet-draft";

const CATEGORY_LABEL: Record<string, string> = {
	REGULER: "Reguler",
	EXTRA: "Extra",
	PRIVAT: "Privat",
};

const STATUS_FILTERS = [
	{ value: "ACCEPTED", label: "Siap Ditempatkan" },
	{ value: "PAID", label: "Menunggu Verifikasi Finance" },
	{ value: "PENDING_PAYMENT", label: "Menunggu Bayar" },
	{ value: "PLACED", label: "Sudah Ditempatkan" },
	{ value: "REJECTED", label: "Ditolak" },
	{ value: "", label: "Semua" },
];

function err(e: unknown, fb: string) {
	return e instanceof ApiError ? e.message : fb;
}

/** Halaman "Pendaftaran" admin academic — tempatkan siswa yang diterima finance ke kelompok. */
export function AcademicEnrollments() {
	const qc = useQueryClient();
	const [status, setStatus] = useState("ACCEPTED");
	const [search, setSearch] = useState("");
	const [programId, setProgramId] = useState("");
	const [placeTarget, setPlaceTarget] = useState<StaffEnrollment | null>(null);
	const [groupId, setGroupId] = useState("");

	// Ambil semua sekali — count per kategori dihitung lokal agar tab akurat.
	const listQ = useQuery({
		queryKey: ["enrollments", "all"],
		queryFn: () => apiFetch<StaffEnrollment[]>("/enrollments"),
	});

	const groupsQ = useQuery({
		queryKey: ["groups-for-enrollment", placeTarget?.level.id, placeTarget?.program.id],
		enabled: placeTarget !== null,
		queryFn: () =>
			apiFetch<GroupListItem[]>(
				`/groups?programId=${placeTarget?.program.id ?? ""}`,
			).then((groups) =>
				// Samakan dengan aturan backend: kelompok tanpa jenjang atau jenjang yang sama.
				groups.filter(
					(g) =>
						g.isActive &&
						(g.levelId === null || g.levelId === placeTarget?.level.id),
				),
			),
	});

	const placeM = useMutation({
		mutationFn: () =>
			apiFetch(`/enrollments/${placeTarget?.id}/place`, {
				method: "POST",
				body: { groupId },
			}),
		onSuccess: () => {
			toast.success(`${placeTarget?.childName} ditempatkan ke kelompok.`);
			setPlaceTarget(null);
			setGroupId("");
			qc.invalidateQueries({ queryKey: ["enrollments"] });
			qc.invalidateQueries({ queryKey: ["groups"] });
		},
		onError: (e) => toast.error(err(e, "Gagal menempatkan siswa.")),
	});

	const allItems = listQ.data ?? [];
	const countOf = (s: string) =>
		s === "" ? allItems.length : allItems.filter((e) => e.status === s).length;
	const programOptions = [
		...new Map(allItems.map((e) => [e.program.id, e.program.name])).entries(),
	];
	const [page, setPage] = useState(0);
	const [pageSize, setPageSize] = useState(10);
	const [sort, setSort] = useState<"newest" | "az" | "za">("newest");
	const [dateFrom, setDateFrom] = useState("");
	const [dateTo, setDateTo] = useState("");
	// Draft komposisi filter di dalam sheet — diterapkan saat sheet ditutup.
	const filterDraft = useSheetDraft(
		{ sort, programId, dateFrom, dateTo },
		(v) => {
			setSort(v.sort as "newest" | "az" | "za");
			setProgramId(v.programId);
			setDateFrom(v.dateFrom);
			setDateTo(v.dateTo);
			setPage(0);
		},
	);
	const q = search.trim().toLowerCase();
	const items = allItems
		.filter((e) => (status === "" ? true : e.status === status))
		.filter((e) => (programId === "" ? true : e.program.id === programId))
		.filter((e) =>
			q === ""
				? true
				: [e.childName, e.student?.user?.name, e.parent?.user?.name, e.group?.name]
						.filter(Boolean)
						.some((v) => String(v).toLowerCase().includes(q)),
		);
	const itemsFilteredByDate = items.filter((e) => {
		if (!dateFrom && !dateTo) return true;
		const d = new Date(e.createdAt);
		const day = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
		if (dateFrom) {
			const [y, m, dd] = dateFrom.split("-").map(Number);
			if (day < new Date(y, m - 1, dd).getTime()) return false;
		}
		if (dateTo) {
			const [y, m, dd] = dateTo.split("-").map(Number);
			if (day > new Date(y, m - 1, dd).getTime()) return false;
		}
		return true;
	});
	const sortedItems = sort === "newest" ? itemsFilteredByDate : [...itemsFilteredByDate].sort((a, b) => {
		const cmp = a.childName.localeCompare(b.childName, "id");
		return sort === "az" ? cmp : -cmp;
	});
	const pageCount = Math.max(1, Math.ceil(sortedItems.length / pageSize));
	const safePage = Math.min(page, pageCount - 1);
	const shownItems = sortedItems.slice(safePage * pageSize, (safePage + 1) * pageSize);
	const th = "px-3 py-2 text-left font-medium whitespace-nowrap";
	const td = "px-3 py-2 align-top";

	return (
		<div className="flex flex-col gap-4">
			<div>
				<h1 className="text-2xl font-semibold tracking-tight">Pendaftaran</h1>
				<p className="text-sm text-muted-foreground">
					Tempatkan siswa baru yang sudah diverifikasi finance ke kelompok belajar.
				</p>
			</div>
			<EnrollmentStatusTabs
				options={STATUS_FILTERS}
				value={status}
				countOf={countOf}
				onChange={(v) => {
					setStatus(v);
					setPage(0);
				}}
			/>

			{/* Filter pencarian + program — difilter lokal dari daftar lengkap. */}
			<div className="flex flex-wrap items-center gap-2">
				<Input
					className="h-9 w-full sm:w-64"
					placeholder="Cari nama anak / ortu / kelompok..."
					value={search}
					onChange={(e) => {
						setSearch(e.target.value);
						setPage(0);
					}}
				/>
				<FilterSheet
					title="Filter Pendaftaran"
					activeCount={[sort !== 'newest' ? '1' : '', programId, dateFrom, dateTo].filter(Boolean).length}
					chips={[
						...(sort !== 'newest' ? [{ label: `Urutan: ${sort === 'az' ? 'Nama A-Z' : 'Nama Z-A'}`, onRemove: () => { setSort('newest'); setPage(0); } }] : []),
						...(programId ? [{ label: `Program: ${programOptions.find(([id]) => id === programId)?.[1] ?? 'terpilih'}`, onRemove: () => { setProgramId(''); setPage(0); } }] : []),
						...(dateFrom ? [{ label: `Dari ${dateFrom}`, onRemove: () => { setDateFrom(''); setPage(0); } }] : []),
						...(dateTo ? [{ label: `Sampai ${dateTo}`, onRemove: () => { setDateTo(''); setPage(0); } }] : []),
					]}
					onReset={() => { filterDraft.reset(); setSort('newest'); setProgramId(''); setDateFrom(''); setDateTo(''); setPage(0); }}
					onApply={filterDraft.apply}
				>
					<div className="flex flex-col gap-1.5">
						<span className="text-xs font-medium text-muted-foreground">Urutan</span>
						<select
							value={filterDraft.values.sort}
							onChange={(e) => filterDraft.set('sort', e.target.value)}
							className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
						>
							<option value="newest">Terbaru</option>
							<option value="az">Nama A-Z</option>
							<option value="za">Nama Z-A</option>
						</select>
					</div>
					<div className="flex flex-col gap-1.5">
						<span className="text-xs font-medium text-muted-foreground">Dari tanggal daftar</span>
						<Input
							type="date"
							className="h-9"
							value={filterDraft.values.dateFrom}
							onChange={(e) => filterDraft.set('dateFrom', e.target.value)}
						/>
					</div>
					<div className="flex flex-col gap-1.5">
						<span className="text-xs font-medium text-muted-foreground">Sampai tanggal daftar</span>
						<Input
							type="date"
							className="h-9"
							value={filterDraft.values.dateTo}
							onChange={(e) => filterDraft.set('dateTo', e.target.value)}
						/>
					</div>
					<ComboboxField
						id="academic-enr-program-filter"
						label="Program"
						value={filterDraft.values.programId}
						onChange={(v) => filterDraft.set('programId', v)}
						options={programOptions.map(([id, name]) => ({ value: id, label: name }))}
						placeholder="Semua program"
					/>
				</FilterSheet>
			</div>

			{listQ.isLoading ? <Skeleton className="h-40 w-full" /> : null}
			{listQ.isError ? (
				<Card>
					<CardContent className="py-10 text-center text-sm text-destructive">
						{err(listQ.error, "Gagal memuat pendaftaran.")}
					</CardContent>
				</Card>
			) : null}
			{!listQ.isLoading && items.length === 0 ? (
				<EmptyState icon={ClipboardList} title="Tidak ada pendaftaran" description="Belum ada pendaftaran dengan status ini." />
			) : null}

			{items.length > 0 ? (
				<>
				<div className="overflow-x-auto rounded-md border">
					<table className="w-full text-sm">
						<thead>
							<tr className="border-b bg-muted/50">
								<th className={th}>Anak / Ortu</th>
								<th className={th}>Program</th>
								<th className={th}>Kelompok</th>
								<th className={th}>Status</th>
								<th className={th}>Aksi</th>
							</tr>
						</thead>
						<tbody>
							{shownItems.map((e) => {
								const meta = ENROLLMENT_STATUS_META[e.status];
								return (
									<tr key={e.id} className="border-b last:border-0">
										<td className={`${td} whitespace-nowrap`}>
											<span className="font-medium">{e.childName}</span>
											<p className="text-xs text-muted-foreground">ortu {e.parent?.user?.name}</p>
											<p className="text-xs text-muted-foreground">
												{new Date(e.createdAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })}
											</p>
										</td>
										<td className={td}>
											<div className="flex flex-wrap gap-1">
												<Badge variant="outline">{CATEGORY_LABEL[e.program.category] ?? e.program.category}</Badge>
												<Badge variant="outline">{e.level.name}</Badge>
											</div>
										</td>
										<td className={`${td} whitespace-nowrap`}>
											{e.group ? e.group.name : <span className="text-muted-foreground">—</span>}
										</td>
										<td className={`${td} whitespace-nowrap`}>
											<Badge variant={meta.variant}>{meta.label}</Badge>
										</td>
										<td className={`${td} whitespace-nowrap`}>
											<div className="flex flex-wrap gap-1.5">
												{e.status === "ACCEPTED" ? (
													<Button size="sm" onClick={() => { setPlaceTarget(e); setGroupId(""); }}>
														<Users /> Tempatkan
													</Button>
												) : null}
												<PrintStatementButton enrollmentId={e.id} base="/enrollments" />
											</div>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			<ListPager
				page={safePage}
				pageCount={pageCount}
				total={sortedItems.length}
				shown={shownItems.length}
				onPageChange={setPage}
				pageSize={pageSize}
				onPageSizeChange={(sz) => {
					setPageSize(sz);
					setPage(0);
				}}
				pageSizeOptions={[5, 10, 20, 50, 100]}
				className="mt-3"
			/>
			</>
			) : null}

			<Dialog open={placeTarget !== null} onOpenChange={(o) => { if (!o) setPlaceTarget(null); }}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Tempatkan {placeTarget?.childName ?? ""}</DialogTitle>
						<DialogDescription>
							Pilih kelompok untuk {placeTarget?.program.name} — {placeTarget?.level.name}. Hanya kelompok aktif dari program &amp; jenjang yang sesuai.
						</DialogDescription>
					</DialogHeader>
					<form
						className="flex flex-col gap-3"
						onSubmit={(ev) => {
							ev.preventDefault();
							placeM.mutate();
						}}
					>
						<div className="flex flex-col gap-1.5">
							<Label htmlFor="enr-group">Kelompok *</Label>
							<ComboboxField
								id="enr-group"
								value={groupId}
								onChange={setGroupId}
								options={(groupsQ.data ?? []).map((g) => ({
									value: g.id,
									label: `${g.name}${g.capacity ? ` (${g._count.members}/${g.capacity})` : ` (${g._count.members} siswa)`}`,
								}))}
								placeholder={groupsQ.isLoading ? "Memuat kelompok..." : "Pilih kelompok"}
								emptyText="Belum ada kelompok untuk jenjang ini — buat dulu di halaman Kelompok."
							/>
						</div>
						<DialogFooter>
							<Button type="button" variant="outline" onClick={() => setPlaceTarget(null)}>
								Batal
							</Button>
							<Button type="submit" disabled={placeM.isPending || !groupId}>
								{placeM.isPending ? "Memproses..." : "Tempatkan"}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</div>
	);
}
