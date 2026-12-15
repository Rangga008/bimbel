"use client";
// Strip minggu (Sen–Min) ala aplikasi mobile: navigasi ‹ › per minggu, label
// bulan, tombol "Hari ini", titik di tanggal yang punya isi. Dipakai bersama
// oleh papan jadwal harian dan picker absensi.
import { useState } from "react";
import { CalendarCheck2, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const DAY_NAMES = ["Sen", "Sel", "Rab", "Kam", "Jum", "Sab", "Min"];
const MONTH_NAMES = [
	"Januari", "Februari", "Maret", "April", "Mei", "Juni",
	"Juli", "Agustus", "September", "Oktober", "November", "Desember",
];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];


/** Sel grid tanggal untuk picker: null = slot kosong sebelum tanggal 1 (Senin=0). */
function pickerCells(year: number, month: number): (Date | null)[] {
	const first = new Date(year, month, 1);
	const offset = (first.getDay() + 6) % 7;
	const daysInMonth = new Date(year, month + 1, 0).getDate();
	const cells: (Date | null)[] = Array.from({ length: offset }, () => null);
	for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));
	return cells;
}

export function dayKey(d: Date) {
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function mondayOf(d: Date) {
	const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
	x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
	return x;
}

export function WeekStrip({
	selected,
	onSelect,
	dotKeys,
}: {
	/** Tanggal terpilih — strip menampilkan minggu (Senin s.d. Minggu) yang memuatnya. */
	selected: Date;
	onSelect: (d: Date) => void;
	/** Kunci hari (yyyy-mm-dd) yang menampilkan titik penanda. */
	dotKeys?: ReadonlySet<string>;
}) {
	const today = new Date();
	const [monthPickerOpen, setMonthPickerOpen] = useState(false);
	// Tahun+bulan yang sedang dijelajah di panel picker — default mengikuti tanggal terpilih.
	const [pickerYear, setPickerYear] = useState(() => selected.getFullYear());
	const [pickerMonth, setPickerMonth] = useState(() => selected.getMonth());
	const todayKey = dayKey(today);
	const selectedKey = dayKey(selected);
	const weekStart = mondayOf(selected);
	const weekDays = Array.from({ length: 7 }, (_, i) => {
		const d = new Date(weekStart);
		d.setDate(weekStart.getDate() + i);
		return d;
	});

	const shiftWeek = (dir: -1 | 1) => {
		const d = new Date(selected);
		d.setDate(d.getDate() + dir * 7);
		onSelect(d);
	};

	// Label bulan — rentang minggu bisa melintasi bulan/tahun.
	const weekEnd = weekDays[6];
	const monthLabel =
		weekStart.getMonth() === weekEnd.getMonth() && weekStart.getFullYear() === weekEnd.getFullYear()
			? `${MONTH_NAMES[weekStart.getMonth()]} ${weekStart.getFullYear()}`
			: weekStart.getFullYear() === weekEnd.getFullYear()
				? `${MONTH_SHORT[weekStart.getMonth()]}–${MONTH_SHORT[weekEnd.getMonth()]} ${weekEnd.getFullYear()}`
				: `${MONTH_SHORT[weekStart.getMonth()]} ${weekStart.getFullYear()}–${MONTH_SHORT[weekEnd.getMonth()]} ${weekEnd.getFullYear()}`;

	return (
		<div className="flex flex-col gap-3">
			<div className="flex items-center justify-between gap-2">
				<Button variant="outline" size="icon" className="size-8" onClick={() => shiftWeek(-1)} aria-label="Minggu sebelumnya">
					<ChevronLeft className="size-4" />
				</Button>
				<button
					type="button"
					onClick={() => { setPickerYear(selected.getFullYear()); setPickerMonth(selected.getMonth()); setMonthPickerOpen((o) => !o); }}
					className="flex items-center gap-1 rounded-md px-2 py-1 text-sm font-semibold hover:bg-muted"
					aria-expanded={monthPickerOpen}
				>
					{monthLabel}
					<ChevronDown className={cn("size-3.5 text-muted-foreground transition-transform", monthPickerOpen && "rotate-180")} />
				</button>
				<div className="flex items-center gap-1">
					<Button
						variant="outline" size="sm" className="h-8 gap-1"
						onClick={() => { onSelect(new Date(today.getFullYear(), today.getMonth(), today.getDate())); setMonthPickerOpen(false); }}
						title="Kembali ke tanggal hari ini"
					>
						<CalendarCheck2 className="size-3.5" />
						Hari ini
					</Button>
					<Button variant="outline" size="icon" className="size-8" onClick={() => shiftWeek(1)} aria-label="Minggu berikutnya">
						<ChevronRight className="size-4" />
					</Button>
				</div>
			</div>

			{monthPickerOpen ? (
				<div className="flex flex-col gap-2 rounded-xl border bg-muted/30 p-3">
					<div className="flex items-center justify-between">
						<Button variant="ghost" size="icon" className="size-7" onClick={() => setPickerYear((y) => y - 1)} aria-label="Tahun sebelumnya">
							<ChevronLeft className="size-4" />
						</Button>
						<p className="text-sm font-semibold">{pickerYear}</p>
						<Button variant="ghost" size="icon" className="size-7" onClick={() => setPickerYear((y) => y + 1)} aria-label="Tahun berikutnya">
							<ChevronRight className="size-4" />
						</Button>
					</div>
					<div className="grid grid-cols-4 gap-1">
						{MONTH_SHORT.map((m, idx) => {
							const isCurrent = pickerYear === selected.getFullYear() && idx === selected.getMonth();
							const isBrowsing = idx === pickerMonth;
							return (
								<button
									key={m}
									type="button"
									onClick={() => setPickerMonth(idx)}
									className={cn(
										"rounded-lg px-2 py-1.5 text-sm transition-colors",
										isBrowsing
											? "bg-brand-blue-600 font-semibold text-white"
											: isCurrent
												? "font-semibold text-brand-blue-700 ring-1 ring-inset ring-brand-blue-300 hover:bg-muted dark:text-brand-blue-300"
												: "hover:bg-muted",
									)}
								>
									{m}
								</button>
							);
						})}
					</div>
					{/* Grid tanggal bulan yang dipilih di atas — pencet tanggal langsung
					    memilih + menutup panel. Titik penanda sesi tetap tampil. */}
					<div className="grid grid-cols-7 gap-0.5 border-t pt-2 text-center">
						{DAY_NAMES.map((d) => (
							<div key={d} className="py-0.5 text-[10px] font-medium text-muted-foreground">{d}</div>
						))}
						{pickerCells(pickerYear, pickerMonth).map((d, i) => {
							if (!d) return <div key={`kosong-${i}`} />;
							const key = dayKey(d);
							const isSelected = key === selectedKey;
							const isToday = key === todayKey;
							const hasDot = dotKeys?.has(key) ?? false;
							return (
								<button
									key={key}
									type="button"
									onClick={() => {
										onSelect(new Date(d.getFullYear(), d.getMonth(), d.getDate()));
										setMonthPickerOpen(false);
									}}
									className={cn(
										"flex flex-col items-center gap-0.5 rounded-lg py-1 text-sm transition-colors",
										isSelected
											? "bg-brand-blue-600 font-semibold text-white"
											: isToday
												? "bg-brand-blue-50 font-semibold text-brand-blue-700 hover:bg-brand-blue-100 dark:bg-brand-blue-950/40 dark:text-brand-blue-300"
												: "hover:bg-muted",
									)}
								>
									<span className="leading-none tabular-nums">{d.getDate()}</span>
									<span
										className={cn(
											"size-1 rounded-full",
											hasDot ? (isSelected ? "bg-white" : "bg-brand-blue-500") : "bg-transparent",
										)}
									/>
								</button>
							);
						})}
					</div>
				</div>
			) : null}

			<div className="grid grid-cols-7 gap-1">
				{weekDays.map((d) => {
					const key = dayKey(d);
					const isSelected = key === selectedKey;
					const isToday = key === todayKey;
					const hasDot = dotKeys?.has(key) ?? false;
					return (
						<button
							key={key}
							type="button"
							onClick={() => onSelect(new Date(d.getFullYear(), d.getMonth(), d.getDate()))}
							className={cn(
								"flex flex-col items-center gap-0.5 rounded-xl px-1 py-2 transition-colors",
								isSelected
									? "bg-brand-blue-600 text-white shadow-sm"
									: isToday
										? "bg-brand-blue-50 text-brand-blue-700 hover:bg-brand-blue-100 dark:bg-brand-blue-950/40 dark:text-brand-blue-300"
										: "hover:bg-muted",
							)}
						>
							<span className={cn("text-[11px] font-medium", isSelected ? "text-white/80" : "text-muted-foreground")}>
								{DAY_NAMES[(d.getDay() + 6) % 7]}
							</span>
							<span className="text-base font-semibold leading-none">{d.getDate()}</span>
							<span
								className={cn(
									"mt-0.5 size-1.5 rounded-full",
									hasDot ? (isSelected ? "bg-white" : "bg-brand-blue-500") : "bg-transparent",
								)}
							/>
						</button>
					);
				})}
			</div>
		</div>
	);
}
