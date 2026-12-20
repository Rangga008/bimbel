"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { CheckCircle2, MessageSquareText, Save } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/shared/empty-state";
import { apiFetch, ApiError } from "@/lib/api-client";

interface SessionItem {
	id: string;
	startsAt: string;
	endsAt: string;
	status: string;
	group: { id: string; name: string; code: string | null };
	levelName: string | null;
	subject: { id: string; name: string; code: string } | null;
	tutorName: string | null;
	entry: {
		content: string;
		authorRole: "SISWA" | "ORANG_TUA";
		updatedAt: string;
	} | null;
}
interface SessionFeedbackContext {
	authorRole: "SISWA" | "ORANG_TUA";
	students: Array<{
		id: string;
		name: string;
		sessions: SessionItem[];
	}>;
}

function fmtSessionDate(iso: string) {
	const d = new Date(iso);
	return new Intl.DateTimeFormat("id-ID", {
		weekday: "long",
		day: "numeric",
		month: "long",
	}).format(d);
}
function fmtTime(iso: string) {
	const d = new Date(iso);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Satu kartu sesi — textarea feedback + simpan (upsert). */
function SessionCard({
	studentId,
	session,
}: {
	studentId: string;
	session: SessionItem;
}) {
	const qc = useQueryClient();
	const [draft, setDraft] = useState<string | null>(null);
	const value = draft ?? session.entry?.content ?? "";
	const dirty = draft !== null && draft.trim() !== (session.entry?.content ?? "").trim();

	const saveM = useMutation({
		mutationFn: () =>
			apiFetch("/me/session-feedback", {
				method: "POST",
				body: {
					sessionId: session.id,
					studentId,
					content: value.trim(),
				},
			}),
		onSuccess: () => {
			toast.success("Feedback tersimpan.");
			setDraft(null);
			qc.invalidateQueries({ queryKey: ["session-feedback-context"] });
		},
		onError: (e) =>
			toast.error(e instanceof ApiError ? e.message : "Gagal menyimpan feedback."),
	});

	const filled = !!session.entry && !dirty;
	return (
		<Card>
			<CardContent className="flex flex-col gap-2.5 pt-4">
				<div className="flex flex-wrap items-start justify-between gap-2">
					<div className="min-w-0">
						<p className="font-medium leading-tight">
							{fmtSessionDate(session.startsAt)}{" "}
							<span className="text-muted-foreground font-normal">
								{fmtTime(session.startsAt)}–{fmtTime(session.endsAt)}
							</span>
						</p>
						<p className="text-sm text-muted-foreground mt-0.5 break-words">
							{session.group.name}
							{session.subject ? ` • ${session.subject.name}` : ""}
							{session.tutorName ? ` • ${session.tutorName}` : ""}
						</p>
					</div>
					{filled ? (
						<Badge variant="secondary" className="shrink-0 gap-1">
							<CheckCircle2 className="h-3 w-3" /> Sudah diisi
						</Badge>
					) : null}
				</div>
				<Textarea
					value={value}
					onChange={(e) => setDraft(e.target.value)}
					placeholder="Bagaimana sesi ini menurut Anda/anak? Materi yang dibahas, kendala, saran untuk tutor…"
					className="min-h-[90px]"
					maxLength={2000}
				/>
				<div className="flex items-center justify-between gap-2">
					<p className="text-xs text-muted-foreground">
						{session.entry && !dirty
							? `Terakhir diisi ${new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(session.entry.updatedAt))} — bisa diubah kapan saja`
							: `${value.length}/2000`}
					</p>
					<Button
						size="sm"
						disabled={!dirty || !value.trim() || saveM.isPending}
						onClick={() => saveM.mutate()}
					>
						<Save className="h-3.5 w-3.5 mr-1" />
						{saveM.isPending ? "Menyimpan…" : session.entry ? "Perbarui" : "Simpan"}
					</Button>
				</div>
			</CardContent>
		</Card>
	);
}

/**
 * Form feedback PER SESI untuk ortu & siswa — daftar sesi yang sudah
 * berlangsung (21 hari terakhir), masing-masing dengan textarea sendiri.
 * Ortu dengan beberapa anak memilih anaknya dulu agar tidak tercampur.
 */
export function SessionFeedbackForm() {
	const [selectedStudentId, setSelectedStudentId] = useState<string | null>(null);
	const contextQ = useQuery({
		queryKey: ["session-feedback-context"],
		queryFn: () => apiFetch<SessionFeedbackContext>("/me/session-feedback/context"),
	});

	const students = useMemo(() => contextQ.data?.students ?? [], [contextQ.data]);
	const student =
		students.find((s) => s.id === selectedStudentId) ??
		(students.length === 1 ? students[0] : null);

	if (contextQ.isLoading) {
		return (
			<div className="flex flex-col gap-3">
				<Skeleton className="h-8 w-64" />
				<Skeleton className="h-40 w-full" />
				<Skeleton className="h-40 w-full" />
			</div>
		);
	}
	if (!students.length) {
		return (
			<EmptyState
				icon={MessageSquareText}
				title="Belum ada siswa terdaftar"
				description="Feedback per sesi bisa diisi setelah siswa terdaftar di sebuah kelompok."
			/>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			{students.length > 1 ? (
				<div className="flex flex-wrap gap-2">
					{students.map((s) => (
						<Button
							key={s.id}
							size="sm"
							variant={student?.id === s.id ? "default" : "outline"}
							onClick={() => setSelectedStudentId(s.id)}
						>
							{s.name}
						</Button>
					))}
				</div>
			) : null}

			{!student ? (
				<EmptyState
					icon={MessageSquareText}
					title="Pilih anak dulu"
					description="Pilih nama anak di atas untuk mengisi feedback sesinya."
				/>
			) : !student.sessions.length ? (
				<EmptyState
					icon={MessageSquareText}
					title="Belum ada sesi yang bisa diisi"
					description={`${student.name} belum punya sesi yang sudah berlangsung dalam 21 hari terakhir.`}
				/>
			) : (
				<>
					<p className="text-sm text-muted-foreground">
						Sesi <span className="font-medium text-foreground">{student.name}</span> yang
						sudah berlangsung — terbaru paling atas. Isi feedback per sesi; bisa diubah
						kapan saja.
					</p>
					{student.sessions.map((s) => (
						<SessionCard key={s.id} studentId={student.id} session={s} />
					))}
				</>
			)}
		</div>
	);
}
