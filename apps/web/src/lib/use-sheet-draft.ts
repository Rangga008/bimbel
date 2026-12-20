"use client";

import { useState } from "react";

/**
 * Pola draft untuk FilterSheet — selama sheet terbuka, kontrol menulis ke
 * salinan draft; state filter asli halaman baru berubah saat sheet ditutup
 * (tombol Selesai / ketuk luar / Esc). Dengan begitu pengguna bisa memilih
 * BANYAK filter dulu tanpa daftar di belakang ikut berubah satu per satu.
 *
 * const draft = useSheetDraft(
 *   { status, channel },
 *   (v) => { setStatus(v.status); setChannel(v.channel); },
 * );
 * <FilterSheet onApply={draft.apply} ...>
 *   <ComboboxField value={draft.values.status} onChange={(v) => draft.set("status", v)} />
 * </FilterSheet>
 *
 * Opsi yang bergantung pada filter lain (mis. jenjang mengikuti program) harus
 * membaca draft.values agar ikut menyempit selama pengguna masih mengomposisi.
 */
export function useSheetDraft<T extends { [K in keyof T]: string }>(
	applied: T,
	applyValues: (values: T) => void,
) {
	const [draft, setDraft] = useState<T | null>(null);
	const values = draft ?? applied;
	const set = (key: keyof T, value: string) => {
		// Update fungsional — aman untuk cascade (mis. pilih program sekaligus
		// mengosongkan jenjang) tanpa kehilangan perubahan draft sebelumnya.
		setDraft((prev) => ({ ...(prev ?? applied), [key]: value }) as T);
	};
	const setMany = (patch: Partial<T>) => {
		setDraft((prev) => ({ ...(prev ?? applied), ...patch }));
	};
	const apply = () => {
		if (draft) {
			applyValues(draft);
			setDraft(null);
		}
	};
	const reset = () => setDraft(null);
	return { values, set, setMany, apply, reset };
}
