"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
	ArrowLeft,
	CheckCircle2,
	FileUp,
	Loader2,
	Send,
	Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { SiteHeader } from "@/components/public/site-header";
import { SiteFooter } from "@/components/public/site-footer";
import { apiFetch, ApiError } from "@/lib/api-client";

type QuestionType =
	| "TEXT"
	| "TEXTAREA"
	| "DATE"
	| "PHONE"
	| "NUMBER"
	| "SELECT"
	| "RADIO"
	| "CHECKBOX"
	| "FILE";

interface FormQuestion {
	id: string;
	label: string;
	type: QuestionType;
	options: string[] | null;
	required: boolean;
	helpText: string | null;
	sortOrder: number;
}

interface UploadState {
	url: string | null;
	fileName: string | null;
	uploading: boolean;
}

const inputCls =
	"h-10 rounded-xl border-input bg-background focus-visible:ring-brand-blue-500";

/** Halaman publik formulir info pendaftaran — pengganti Google Form.
 *  Pertanyaan disusun dinamis oleh admin finance; kiriman masuk inbox
 *  pendaftaran dan memicu notifikasi WhatsApp ke admin. */
function InfoPendaftaranInner() {
	const searchParams = useSearchParams();
	const programInterest = searchParams.get("program")?.trim() || null;

	const definitionQ = useQuery({
		queryKey: ["public-registration-form"],
		queryFn: () =>
			apiFetch<{ questions: FormQuestion[] }>("/public/registration-form", {
				auth: false,
			}),
		staleTime: 30_000,
	});
	const tokenQ = useQuery({
		queryKey: ["public-registration-form-token"],
		queryFn: () =>
			apiFetch<{ token: string }>("/public/registration-form/token", {
				auth: false,
			}),
		staleTime: 0,
		gcTime: 0,
	});

	const [values, setValues] = useState<Record<string, string>>({});
	const [checkboxValues, setCheckboxValues] = useState<Record<string, string[]>>({});
	const [uploads, setUploads] = useState<Record<string, UploadState>>({});
	const [website, setWebsite] = useState(""); // honeypot
	const [submitting, setSubmitting] = useState(false);
	const [done, setDone] = useState(false);
	const tokenRef = useRef<string>("");
	useEffect(() => {
		if (tokenQ.data?.token) tokenRef.current = tokenQ.data.token;
	}, [tokenQ.data]);

	const questions = useMemo(
		() => definitionQ.data?.questions ?? [],
		[definitionQ.data],
	);

	function setValue(id: string, v: string) {
		setValues((prev) => ({ ...prev, [id]: v }));
	}

	function toggleCheckbox(id: string, opt: string, checked: boolean) {
		setCheckboxValues((prev) => {
			const cur = new Set(prev[id] ?? []);
			if (checked) cur.add(opt);
			else cur.delete(opt);
			return { ...prev, [id]: [...cur] };
		});
	}

	async function uploadFile(q: FormQuestion, file: File) {
		if (!tokenRef.current) {
			toast.error("Token formulir belum siap — tunggu sebentar lalu coba lagi.");
			return;
		}
		setUploads((prev) => ({
			...prev,
			[q.id]: { url: null, fileName: file.name, uploading: true },
		}));
		try {
			const fd = new FormData();
			fd.append("file", file);
			fd.append("token", tokenRef.current);
			const res = await apiFetch<{ url: string }>(
				"/public/registration-form/upload",
				{ method: "POST", body: fd, auth: false },
			);
			setUploads((prev) => ({
				...prev,
				[q.id]: { url: res.url, fileName: file.name, uploading: false },
			}));
			toast.success(`File "${file.name}" terupload.`);
		} catch (err) {
			setUploads((prev) => ({
				...prev,
				[q.id]: { url: null, fileName: null, uploading: false },
			}));
			toast.error(
				err instanceof ApiError ? err.message : "Upload gagal — coba lagi.",
			);
		}
	}

	function validate(): string | null {
		for (const q of questions) {
			if (!q.required) continue;
			if (q.type === "CHECKBOX") {
				if (!(checkboxValues[q.id] ?? []).length) return `"${q.label}" wajib diisi.`;
			} else if (q.type === "FILE") {
				if (!uploads[q.id]?.url) return `"${q.label}" wajib diupload.`;
			} else if (!(values[q.id] ?? "").trim()) {
				return `"${q.label}" wajib diisi.`;
			}
		}
		return null;
	}

	async function handleSubmit(e: React.FormEvent) {
		e.preventDefault();
		const errMsg = validate();
		if (errMsg) {
			toast.error(errMsg);
			return;
		}
		if (!tokenRef.current) {
			toast.error("Token formulir belum siap — muat ulang halaman.");
			return;
		}
		setSubmitting(true);
		try {
			const answers = questions
				.map((q) => {
					if (q.type === "CHECKBOX") {
						const arr = checkboxValues[q.id] ?? [];
						return { questionId: q.id, value: arr.length ? JSON.stringify(arr) : "" };
					}
					if (q.type === "FILE") {
						return { questionId: q.id, value: uploads[q.id]?.url ?? "" };
					}
					return { questionId: q.id, value: (values[q.id] ?? "").trim() };
				})
				.filter((a) => a.value !== "");
			await apiFetch("/public/registration-form/submit", {
				method: "POST",
				auth: false,
				body: {
					answers,
					token: tokenRef.current,
					website,
					programInterest: programInterest ?? undefined,
				},
			});
			setDone(true);
			window.scrollTo({ top: 0, behavior: "smooth" });
		} catch (err) {
			toast.error(
				err instanceof ApiError
					? err.message
					: "Gagal mengirim formulir — coba lagi.",
			);
		} finally {
			setSubmitting(false);
		}
	}

	function renderField(q: FormQuestion) {
		const common = { id: `q-${q.id}` };
		switch (q.type) {
			case "TEXTAREA":
				return (
					<Textarea
						{...common}
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						rows={3}
						className="rounded-xl"
					/>
				);
			case "DATE":
				return (
					<Input
						{...common}
						type="date"
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						className={inputCls}
					/>
				);
			case "PHONE":
				return (
					<Input
						{...common}
						type="tel"
						inputMode="tel"
						placeholder="08xxxxxxxxxx"
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						className={inputCls}
					/>
				);
			case "NUMBER":
				return (
					<Input
						{...common}
						type="number"
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						className={inputCls}
					/>
				);
			case "SELECT":
				return (
					<select
						{...common}
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						className="h-10 w-full rounded-xl border border-input bg-background px-3 text-sm"
					>
						<option value="">— Pilih —</option>
						{(q.options ?? []).map((opt) => (
							<option key={opt} value={opt}>
								{opt}
							</option>
						))}
					</select>
				);
			case "RADIO":
				return (
					<RadioGroup
						value={values[q.id] ?? ""}
						onValueChange={(v) => setValue(q.id, v)}
						className="gap-2"
					>
						{(q.options ?? []).map((opt) => (
							<div key={opt} className="flex items-center gap-2">
								<RadioGroupItem value={opt} id={`q-${q.id}-${opt}`} />
								<Label htmlFor={`q-${q.id}-${opt}`} className="font-normal">
									{opt}
								</Label>
							</div>
						))}
					</RadioGroup>
				);
			case "CHECKBOX":
				return (
					<div className="flex flex-col gap-2">
						{(q.options ?? []).map((opt) => {
							const checked = (checkboxValues[q.id] ?? []).includes(opt);
							return (
								<div key={opt} className="flex items-center gap-2">
									<Checkbox
										id={`q-${q.id}-${opt}`}
										checked={checked}
										onCheckedChange={(c) => toggleCheckbox(q.id, opt, c === true)}
									/>
									<Label htmlFor={`q-${q.id}-${opt}`} className="font-normal">
										{opt}
									</Label>
								</div>
							);
						})}
					</div>
				);
			case "FILE": {
				const up = uploads[q.id];
				return (
					<div className="flex flex-col gap-2">
						{up?.url ? (
							<div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm">
								<CheckCircle2 className="size-4 shrink-0 text-emerald-600" />
								<span className="min-w-0 flex-1 truncate">{up.fileName}</span>
								<button
									type="button"
									className="shrink-0 text-muted-foreground hover:text-destructive"
									onClick={() =>
										setUploads((prev) => ({
											...prev,
											[q.id]: { url: null, fileName: null, uploading: false },
										}))
									}
									aria-label="Hapus file"
								>
									<Trash2 className="size-4" />
								</button>
							</div>
						) : (
							<label
								className={`flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed px-3 py-4 text-sm text-muted-foreground transition-colors hover:border-brand-blue-400 hover:text-brand-blue-600 ${up?.uploading ? "pointer-events-none opacity-60" : ""}`}
							>
								{up?.uploading ? (
									<Loader2 className="size-4 animate-spin" />
								) : (
									<FileUp className="size-4" />
								)}
								{up?.uploading ? "Mengupload…" : "Pilih file (JPG/PNG/PDF, maks 5MB)"}
								<input
									type="file"
									accept="image/jpeg,image/png,image/webp,application/pdf"
									className="hidden"
									onChange={(e) => {
										const f = e.target.files?.[0];
										if (f) uploadFile(q, f);
										e.target.value = "";
									}}
								/>
							</label>
						)}
					</div>
				);
			}
			default:
				return (
					<Input
						{...common}
						value={values[q.id] ?? ""}
						onChange={(e) => setValue(q.id, e.target.value)}
						className={inputCls}
					/>
				);
		}
	}

	return (
		<div className="min-h-screen bg-background">
			<SiteHeader />

			{/* Hero */}
			<section className="relative overflow-hidden bg-brand-blue-900 text-white">
				<div
					aria-hidden
					className="absolute inset-0"
					style={{
						backgroundImage:
							"linear-gradient(135deg, #032a41 0%, #074c74 45%, #0c5d8d 75%, #0f77b4 100%)",
					}}
				/>
				<div
					aria-hidden
					className="absolute -top-24 right-0 size-[20rem] rounded-full bg-brand-blue-500/25 blur-3xl"
				/>
				<div className="relative mx-auto max-w-3xl px-4 py-12 sm:px-6 md:py-16">
					<Link
						href="/program"
						className="mb-4 inline-flex items-center gap-1.5 text-sm text-brand-blue-200 transition-colors hover:text-white"
					>
						<ArrowLeft className="size-4" />
						Lihat Program
					</Link>
					<h1 className="text-3xl font-bold tracking-tight sm:text-4xl">
						Info &amp; Pendaftaran
					</h1>
					<p className="mt-3 max-w-xl text-brand-blue-100">
						Isi formulir berikut — tim kami akan menghubungi Anda lewat WhatsApp
						untuk proses pendaftaran selanjutnya.
						{programInterest ? (
							<>
								{" "}
								Anda memilih program{" "}
								<span className="font-semibold text-brand-gold-300">
									{programInterest}
								</span>
								.
							</>
						) : null}
					</p>
				</div>
			</section>

			<section className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
				{done ? (
					<Card className="border-emerald-200">
						<CardContent className="flex flex-col items-center gap-4 px-6 py-12 text-center">
							<span className="flex size-16 items-center justify-center rounded-full bg-emerald-100">
								<CheckCircle2 className="size-8 text-emerald-600" />
							</span>
							<div>
								<h2 className="text-xl font-bold">Formulir Terkirim!</h2>
								<p className="mt-2 max-w-md text-sm text-muted-foreground">
									Terima kasih — data Anda sudah kami terima. Tim kami akan
									menghubungi Anda lewat WhatsApp untuk langkah selanjutnya.
									Pastikan nomor yang Anda isi aktif.
								</p>
							</div>
							<div className="flex flex-wrap justify-center gap-3">
								<Button render={<Link href="/program" />} variant="outline">
									Lihat Program Lain
								</Button>
								<Button render={<Link href="/" />}>Kembali ke Beranda</Button>
							</div>
						</CardContent>
					</Card>
				) : definitionQ.isLoading ? (
					<div className="flex flex-col gap-4">
						{[1, 2, 3, 4].map((i) => (
							<Skeleton key={i} className="h-20 rounded-2xl" />
						))}
					</div>
				) : definitionQ.isError ? (
					<Card>
						<CardContent className="px-6 py-10 text-center text-sm text-muted-foreground">
							Formulir gagal dimuat — periksa koneksi lalu muat ulang halaman.
						</CardContent>
					</Card>
				) : questions.length === 0 ? (
					<Card>
						<CardContent className="px-6 py-10 text-center text-sm text-muted-foreground">
							Formulir pendaftaran belum tersedia saat ini — silakan hubungi
							kami langsung lewat tombol WhatsApp di halaman utama.
						</CardContent>
					</Card>
				) : (
					<form onSubmit={handleSubmit} className="flex flex-col gap-5">
						<Card>
							<CardContent className="flex flex-col gap-5 px-5 py-6 sm:px-6">
								{questions.map((q) => (
									<div key={q.id} className="flex flex-col gap-1.5">
										<Label htmlFor={`q-${q.id}`}>
											{q.label}
											{q.required ? (
												<span className="ml-0.5 text-destructive">*</span>
											) : null}
										</Label>
										{renderField(q)}
										{q.helpText ? (
											<p className="text-xs text-muted-foreground">{q.helpText}</p>
										) : null}
									</div>
								))}
								{/* Honeypot — tersembunyi dari manusia, hanya diisi bot. */}
								<input
									type="text"
									name="website"
									value={website}
									onChange={(e) => setWebsite(e.target.value)}
									className="hidden"
									tabIndex={-1}
									autoComplete="off"
									aria-hidden
								/>
							</CardContent>
						</Card>
						<Button
							type="submit"
							size="lg"
							disabled={submitting || !tokenQ.data}
							className="gap-2 bg-brand-gold-400 font-semibold text-brand-blue-900 hover:bg-brand-gold-300"
						>
							{submitting ? (
								<Loader2 className="size-4 animate-spin" />
							) : (
								<Send className="size-4" />
							)}
							{submitting ? "Mengirim…" : "Kirim Formulir"}
						</Button>
						<p className="text-center text-xs text-muted-foreground">
							Data yang Anda isi hanya digunakan untuk proses pendaftaran.
						</p>
					</form>
				)}
			</section>

			<SiteFooter />
		</div>
	);
}

export default function InfoPendaftaranPage() {
	return (
		<Suspense>
			<InfoPendaftaranInner />
		</Suspense>
	);
}
