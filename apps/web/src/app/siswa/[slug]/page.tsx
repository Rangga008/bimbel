import { notFound } from "next/navigation";
import { SessionDayBoard } from "@/components/shared/session-day-board";
import { NotificationsInbox } from "@/components/phase1d/notifications-inbox";
import { StudentAttendanceView } from "@/components/phase1d/parent-attendance-view";
import { MaterialsManager } from "@/components/phase3a/materials-manager";
import { LatsolPage } from "@/components/phase3b/latsol-page";
import { ExamListStudent } from "@/components/phase3c/exam-list-student";
import { StudentPerformance } from "@/components/phase4a/student-performance";
import { LearningReportPage } from "@/components/shared/learning-report-page";
import { StudentRankingPage } from "@/components/phase4b/student-ranking";
import { WriterFeedbackTabs } from "@/components/feedback/feedback-tabs";
import { ProfilePage } from "@/components/shared/profile-page";
import { SkeletonPage } from "@/components/skeleton-page";
import { findNavItem } from "@/config/role-nav";

export default async function SiswaMenuPage({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	const item = findNavItem("siswa", slug);
	if (!item) notFound();
	if (slug === "jadwal")
		return (
			<SessionDayBoard
				endpoint="/sessions/mine-student"
				title="Jadwal Saya"
				subtitle="Jadwal sesi kelompok Anda, termasuk susulan per-siswa bila ada."
				showAttendance
			/>
		);
	if (slug === "materi")
		return <MaterialsManager canManage={false} basePath="/siswa/materi" />;
	if (slug === "ujian") return <ExamListStudent />;
	if (slug === "latsol")
		return <LatsolPage canManage={false} basePath="/siswa/latsol" />;
	if (slug === "performa") return <StudentPerformance />;
	if (slug === "kehadiran") return <StudentAttendanceView />;
	if (slug === "feedback") return <WriterFeedbackTabs />;
	if (slug === "ranking") return <StudentRankingPage />;
	if (slug === "laporan") return <LearningReportPage audience="self" />;
	if (slug === "pengumuman") return <NotificationsInbox />;
	if (slug === "profil") return <ProfilePage />;
	return <SkeletonPage role="siswa" title={item.label} />;
}

