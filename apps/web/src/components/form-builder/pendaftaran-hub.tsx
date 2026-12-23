"use client";

import { useState, type ReactNode } from "react";
import { ClipboardList, FileText, Inbox } from "lucide-react";
import { FormBuilderManager } from "./form-builder-manager";
import { FormSubmissions } from "./form-submissions";
import { useAuthStore } from "@/stores/auth-store";

const TABS = [
	{ value: "pipeline", label: "Pipeline Pendaftaran", icon: ClipboardList },
	{ value: "formulir", label: "Formulir Masuk", icon: Inbox },
	{ value: "builder", label: "Susun Formulir", icon: FileText },
] as const;

type TabValue = (typeof TABS)[number]["value"];

/** Hub halaman Pendaftaran — pipeline enrollment (lama) + formulir buku tamu
 *  dinamis (baru, pengganti Google Form). Tab Susun Formulir hanya untuk yang
 *  memegang enrollment.review (admin finance). */
export function PendaftaranHub({ pipeline }: { pipeline: ReactNode }) {
	const perms = useAuthStore((s) => s.user?.permissions ?? []);
	const canReview = perms.includes("registration_form.manage");
	const canView = canReview || perms.includes("registration_form.view");
	const [tab, setTab] = useState<TabValue>("pipeline");

	const visibleTabs = TABS.filter(
		(t) =>
			(t.value !== "builder" || canReview) &&
			(t.value !== "formulir" || canView),
	);

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap gap-1 rounded-xl border bg-muted/40 p-1">
				{visibleTabs.map((t) => {
					const Icon = t.icon;
					const active = tab === t.value;
					return (
						<button
							key={t.value}
							type="button"
							onClick={() => setTab(t.value)}
							className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
								active
									? "bg-background text-foreground shadow-sm"
									: "text-muted-foreground hover:text-foreground"
							}`}
						>
							<Icon className="size-4" />
							{t.label}
						</button>
					);
				})}
			</div>

			{tab === "pipeline" ? pipeline : null}
			{tab === "formulir" ? <FormSubmissions canReview={canReview} /> : null}
			{tab === "builder" && canReview ? (
				<FormBuilderManager canManage={canReview} />
			) : null}
		</div>
	);
}
