"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FeedbackForm } from "@/components/feedback/feedback-form";
import { FeedbackMatrix } from "@/components/feedback/feedback-matrix";
import { SessionFeedbackForm } from "@/components/feedback/session-feedback-form";
import { SessionFeedbackBrowser } from "@/components/feedback/session-feedback-browser";

/**
 * Halaman feedback ortu/siswa — dua sistem berjalan berdampingan:
 * "Per Sesi" (baru, diisi per pertemuan) dan "Mingguan" (lama, per mapel).
 */
export function WriterFeedbackTabs() {
	return (
		<Tabs defaultValue="sesi" className="w-full">
			<TabsList>
				<TabsTrigger value="sesi">Feedback per Sesi</TabsTrigger>
				<TabsTrigger value="mingguan">Feedback Mingguan</TabsTrigger>
			</TabsList>
			<TabsContent value="sesi" className="mt-4">
				<SessionFeedbackForm />
			</TabsContent>
			<TabsContent value="mingguan" className="mt-4">
				<FeedbackForm />
			</TabsContent>
		</Tabs>
	);
}

/**
 * Halaman baca feedback untuk tutor & admin — "Per Sesi" menampilkan sesi
 * yang dia ajar (tutor) atau semua sesi dengan picker dimensi (admin);
 * "Mingguan" tetap matriks siswa×mapel per kelompok.
 */
export function ReaderFeedbackTabs({
	admin = false,
	matrixTitle,
}: {
	admin?: boolean;
	matrixTitle?: string;
}) {
	return (
		<Tabs defaultValue="sesi" className="w-full">
			<TabsList>
				<TabsTrigger value="sesi">Feedback per Sesi</TabsTrigger>
				<TabsTrigger value="mingguan">Feedback Mingguan</TabsTrigger>
			</TabsList>
			<TabsContent value="sesi" className="mt-4">
				<SessionFeedbackBrowser admin={admin} />
			</TabsContent>
			<TabsContent value="mingguan" className="mt-4">
				<FeedbackMatrix
					showGroupPicker
					title={matrixTitle ?? "Feedback Siswa Mingguan"}
				/>
			</TabsContent>
		</Tabs>
	);
}
