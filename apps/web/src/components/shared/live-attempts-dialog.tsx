"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { FileCheck2, MonitorCheck, ShieldAlert } from "lucide-react";
import { apiFetch } from "@/lib/api-client";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type { RoleKey } from "@/config/role-nav";

interface LiveAttemptItem {
	attemptId: string;
	startedAt: string;
	violationCount: number;
	studentId: string;
	studentName: string;
	groupNames: string[];
	examId: string;
	examTitle: string;
	scheduledEndAt: string | null;
}

function fmtElapsed(startedAt: string, now: number): string {
	const ms = Math.max(0, now - new Date(startedAt).getTime());
	const totalMin = Math.floor(ms / 60000);
	if (totalMin < 1) return "baru mulai";
	const hours = Math.floor(totalMin / 60);
	const mins = totalMin % 60;
	if (hours === 0) return `${mins} mnt`;
	return `${hours} j ${mins} mnt`;
}

/**
 * Dialog "siapa yang sedang mengerjakan ujian sekarang" — dibuka dari badge
 * dashboard. Auto-refresh tiap 15 detik selama terbuka. Tutor dibatasi scope
 * mengampunya oleh server; tautan Pantau hanya ada untuk role yang punya
 * halaman proctoring (admin-academic & tutor).
 */
export function LiveAttemptsDialog({
	open,
	onOpenChange,
	role,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	role: RoleKey;
}) {
	const liveQ = useQuery({
		queryKey: ["live-attempts"],
		enabled: open,
		refetchInterval: 15000,
		queryFn: () => apiFetch<LiveAttemptItem[]>("/exam-attempts/live"),
	});
	const canProctor = role === "admin-academic" || role === "tutor";
	const now = Date.now();
	const items = liveQ.data ?? [];

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">
						<FileCheck2 className="size-4.5 text-warning" />
						Sedang mengerjakan ujian
					</DialogTitle>
					<DialogDescription>
						Siswa dengan attempt masih berjalan saat ini — diurut dari yang
						paling lama mulai. Daftar dimuat ulang otomatis tiap 15 detik.
					</DialogDescription>
				</DialogHeader>
				<div className="max-h-[60vh] overflow-y-auto">
					{liveQ.isLoading ? (
						<div className="flex flex-col gap-2">
							<Skeleton className="h-14 w-full" />
							<Skeleton className="h-14 w-full" />
							<Skeleton className="h-14 w-full" />
						</div>
					) : liveQ.isError ? (
						<p className="rounded-md border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
							Gagal memuat daftar — akun Anda mungkin tidak punya akses
							proctoring.
						</p>
					) : items.length === 0 ? (
						<p className="rounded-md border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
							Tidak ada siswa yang sedang mengerjakan ujian sekarang.
						</p>
					) : (
						<ul className="divide-y rounded-md border">
							{items.map((it) => (
								<li key={it.attemptId} className="flex items-center gap-3 px-3 py-2.5">
									<span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
										{it.studentName
											.split(" ")
											.slice(0, 2)
											.map((w) => w[0])
											.join("")
											.toUpperCase()}
									</span>
									<span className="min-w-0 flex-1">
										<span className="flex items-center gap-1.5">
											<span className="truncate text-sm font-medium">
												{it.studentName}
											</span>
											{it.violationCount > 0 ? (
												<Badge
													variant="destructive"
													className="gap-0.5 px-1.5 py-0 text-[10px]"
													title={`${it.violationCount} pelanggaran proctoring`}
												>
													<ShieldAlert className="size-2.5" />
													{it.violationCount}
												</Badge>
											) : null}
										</span>
										<span className="block truncate text-xs text-muted-foreground">
											{it.examTitle}
											{it.groupNames.length
												? ` · ${it.groupNames.join(", ")}`
												: ""}
										</span>
									</span>
									<span className="shrink-0 text-right">
										<span className="block text-xs font-medium text-warning">
											{fmtElapsed(it.startedAt, now)}
										</span>
										{canProctor ? (
											<Link
												href={`/${role}/ujian/${it.examId}/proctoring`}
												className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
											>
												<MonitorCheck className="size-3" />
												Pantau
											</Link>
										) : null}
									</span>
								</li>
							))}
						</ul>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
