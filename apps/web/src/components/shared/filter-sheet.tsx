'use client';
import { useState } from 'react';
import { ListFilter, RotateCcw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetFooter,
} from '@/components/ui/sheet';

export interface FilterChip {
  label: string;
  onRemove: () => void;
}

/**
 * Pola filter kompak: satu tombol "Filter" dengan lencana jumlah aktif —
 * bidang filter pindah ke sheet (popup bawah) sehingga halaman tidak lagi
 * penuh barisan dropdown. Filter tetap berlaku langsung (live) seperti
 * sebelumnya; chip aktif tampil di luar dan bisa dicabut satu per satu.
 *
 * Dipakai halaman berfilter banyak (Analisis, Siswa, Rekap Kehadiran, dsb).
 */
export function FilterSheet({
  title = 'Filter',
  activeCount,
  chips = [],
  onReset,
  children,
  trailing,
  onApply,
}: {
  title?: string;
  activeCount: number;
  chips?: FilterChip[];
  onReset?: () => void;
  children: React.ReactNode;
  /** Konten tambahan di baris pemicu — mis. kolom pencarian yang tetap tampil. */
  trailing?: React.ReactNode;
  /** Dipanggil saat sheet tertutup (Selesai / ketuk luar / Esc) — dipakai pola
   *  draft: kontrol menulis draft selama sheet terbuka, diterapkan di sini. */
  onApply?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const handleOpenChange = (o: boolean) => {
    if (!o && open) onApply?.();
    setOpen(o);
  };
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          <ListFilter className="size-4" />
          Filter
          {activeCount > 0 ? (
            <Badge variant="default" className="ml-0.5 h-5 min-w-5 px-1 tabular-nums">
              {activeCount}
            </Badge>
          ) : null}
        </Button>
        {chips.map((c, i) => (
          <button
            key={`${c.label}-${i}`}
            type="button"
            onClick={c.onRemove}
            className="flex items-center gap-1 rounded-full border bg-muted/60 px-2.5 py-1 text-xs font-medium hover:bg-muted"
            title="Hapus filter ini"
          >
            {c.label}
            <X className="size-3" />
          </button>
        ))}
        {activeCount > 0 && onReset ? (
          <Button type="button" variant="ghost" size="sm" onClick={onReset}>
            <RotateCcw className="size-3.5" /> Reset
          </Button>
        ) : null}
        {trailing}
      </div>
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetContent side="bottom" className="max-h-[85vh] overflow-y-auto rounded-t-2xl">
          <SheetHeader>
            <SheetTitle>{title}</SheetTitle>
          </SheetHeader>
          <div className="grid gap-3 px-6 pb-2 sm:grid-cols-2">{children}</div>
          <SheetFooter className="flex-row justify-end gap-2">
            {onReset ? (
              <Button type="button" variant="outline" size="sm" onClick={onReset}>
                <RotateCcw className="size-3.5" /> Reset
              </Button>
            ) : null}
            <Button type="button" size="sm" onClick={() => handleOpenChange(false)}>
              Selesai
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}
