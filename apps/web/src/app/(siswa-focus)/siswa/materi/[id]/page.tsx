"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, BookOpen } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch, resolveAssetUrl } from "@/lib/api-client";
import { ZoomableImage, useZoomLauncher, zoomableImgTarget } from "@/components/shared/zoomable-image";
import type { MaterialRow } from "@/lib/phase3a-types";

/** Materi disimpan sebagai HTML rich-text — disanitasi pakai DOMPurify
 *  (browser) supaya script/on* handler/javascript: URL tidak bisa jalan di
 *  browser siswa (stored XSS). Konten dirender hanya setelah mount: SSR tidak
 *  ikut menyuntikkan HTML mentah dan DOMPurify tidak butuh jsdom. */
function MaterialHtml({ html }: { html: string }) {
	const [clean, setClean] = useState<string | null>(null);
	const zoom = useZoomLauncher();
	useEffect(() => {
		let active = true;
		import("dompurify").then(({ default: DOMPurify }) => {
			if (!active) return;
			setClean(
				DOMPurify.sanitize(html, {
					USE_PROFILES: { html: true },
					FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed"],
				}),
			);
		});
		return () => {
			active = false;
		};
	}, [html]);
	if (clean === null) return <Skeleton className="h-40 w-full" />;
	return (
		<>
			{/* Gambar di dalam HTML materi bisa diketuk untuk diperbesar —
			    delegasi klik karena <img> dirender dari string HTML. */}
			<div
				className="prose max-w-none rounded-md border bg-white p-4 [&_img]:cursor-zoom-in"
				onClick={(e) => {
					const img = zoomableImgTarget(e);
					if (img) zoom.launch(img.src, img.alt || "Gambar materi");
				}}
				dangerouslySetInnerHTML={{ __html: clean }}
			/>
			{zoom.overlay}
		</>
	);
}

function isImage(type: string | null) {
	if (!type) return false;
	const t = type.toLowerCase();
	return t.startsWith("image/");
}

function isPdf(type: string | null) {
	if (!type) return false;
	const t = type.toLowerCase();
	return t === "application/pdf" || t === "pdf";
}

export default function MaterialViewPage() {
	const params = useParams();
	const router = useRouter();
	const id = typeof params.id === "string" ? params.id : "";

	const q = useQuery({
		queryKey: ["material", id],
		queryFn: () => apiFetch<MaterialRow>(`/materials/${id}`),
		enabled: !!id,
	});

	const m = q.data;

	return (
		<div className="min-h-screen bg-background">
			<header className="sticky top-0 z-30 flex items-center gap-3 border-b bg-background/95 px-4 py-3 backdrop-blur">
				<Button variant="ghost" size="sm" onClick={() => router.back()}>
					<ArrowLeft className="mr-1.5 size-4" />
					Kembali
				</Button>
				{m ? (
					<div className="min-w-0">
						<p className="truncate text-sm font-semibold">{m.title}</p>
						<p className="truncate text-xs text-muted-foreground">
							{m.subject?.name ?? "-"} · {m.level?.name ?? "-"}
						</p>
					</div>
				) : null}
			</header>

			<main className="mx-auto w-full max-w-4xl p-4 sm:p-6">
				{q.isLoading ? (
					<Skeleton className="h-64 w-full" />
				) : q.isError ? (
					<p className="text-sm text-destructive">Gagal memuat materi.</p>
				) : m ? (
					<div className="flex flex-col gap-4">
						<div className="flex items-start gap-3">
							<div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-brand-blue-50 text-primary">
								<BookOpen className="size-5" />
							</div>
							<div className="min-w-0 flex-1">
								<h1 className="text-xl font-semibold tracking-tight">{m.title}</h1>
								<p className="text-sm text-muted-foreground">{m.description || "Tidak ada deskripsi"}</p>
								<div className="mt-2 flex flex-wrap gap-1.5">
									{m.category && <Badge>{m.category}</Badge>}
									{m.subject && <Badge variant="secondary">{m.subject.name}</Badge>}
									{m.level && <Badge variant="outline">{m.level.name}</Badge>}
									{m.program && <Badge variant="outline">{m.program.name}</Badge>}
								</div>
							</div>
						</div>

						{m.content ? <MaterialHtml html={m.content} /> : null}

						{m.fileUrl ? (
							<div className="rounded-md border bg-white p-2">
								{isImage(m.fileType) ? (
									<ZoomableImage
										src={resolveAssetUrl(m.fileUrl)}
										alt={m.title}
										className="max-w-full mx-auto max-h-[80vh] w-auto object-contain"
									/>
								) : isPdf(m.fileType) ? (
									<>
										{/* PDF viewer native iframe hanya bisa discroll di
										    desktop. Di HP: tombol buka di tab baru supaya
										    PDF terbuka penuh dan bisa discroll. */}
										<iframe
											src={resolveAssetUrl(m.fileUrl)}
											title={m.title}
											className="hidden h-[80vh] w-full sm:block"
										/>
										<a
											href={resolveAssetUrl(m.fileUrl)}
											target="_blank"
											rel="noopener noreferrer"
											className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground sm:hidden"
										>
											Buka PDF
										</a>
									</>
								) : (
									<a
										href={resolveAssetUrl(m.fileUrl)}
										target="_blank"
										rel="noopener noreferrer"
										className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
									>
										Buka file
									</a>
								)}
							</div>
						) : null}
					</div>
				) : null}
			</main>
		</div>
	);
}
