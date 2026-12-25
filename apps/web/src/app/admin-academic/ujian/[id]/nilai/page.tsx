import { ExamManualEntry } from "@/components/phase3c/exam-manual-entry";

export default async function AdminAcademicUjianNilaiPage({
	params,
}: {
	params: Promise<{ id: string }>;
}) {
	const { id } = await params;
	return <ExamManualEntry examId={id} basePath="/admin-academic/ujian" />;
}
