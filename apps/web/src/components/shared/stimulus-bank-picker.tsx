"use client";

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpenText, Search } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { apiFetch } from '@/lib/api-client';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { plainPreview } from '@/components/shared/math-content';

export interface StimulusBankItem {
  stimulus: string;
  stimulusImageUrl: string | null;
  usageCount: number;
  updatedAt: string | null;
}

/**
 * Picker bank bacaan — cari teks bacaan yang pernah dipakai di soal lain,
 * klik untuk menyalinnya ke field di bawahnya. Pencarian sisi server
 * mengabaikan tag HTML jadi format tebal/miring tidak memutus kata.
 */
export function StimulusBankPicker({
  onPick,
  subjectId,
}: {
  onPick: (item: StimulusBankItem) => void;
  /** Bila diisi, bank dibatasi bacaan mapel ini saja. */
  subjectId?: string | null;
}) {
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(false);
  const debounced = useDebouncedValue(search, 300);

  const bankQ = useQuery({
    queryKey: ['stimulus-bank', debounced, subjectId ?? ''],
    enabled: open,
    queryFn: () => {
      const p = new URLSearchParams();
      if (debounced.trim()) p.set('search', debounced.trim());
      if (subjectId) p.set('subjectId', subjectId);
      const qs = p.toString();
      return apiFetch<StimulusBankItem[]>(`/questions/stimulus-bank${qs ? `?${qs}` : ''}`);
    },
  });

  return (
    <div className="flex flex-col gap-1.5">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="pl-8"
          placeholder="Cari di bank bacaan — klik hasil untuk memakainya…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
        />
      </div>
      {open && (
        <div className="max-h-56 overflow-y-auto rounded-md border">
          {bankQ.isLoading ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">Mencari bacaan…</p>
          ) : (bankQ.data ?? []).length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {debounced.trim() ? 'Tidak ada bacaan yang cocok.' : 'Bank bacaan masih kosong.'}
            </p>
          ) : (
            (bankQ.data ?? []).map((item, i) => (
              <button
                key={i}
                type="button"
                className="flex w-full items-start gap-2 border-b px-3 py-2 text-left transition-colors last:border-0 hover:bg-primary/5"
                onClick={() => {
                  onPick(item);
                  setOpen(false);
                  setSearch('');
                }}
              >
                <BookOpenText className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 text-xs leading-snug">
                  {plainPreview(item.stimulus, 140)}
                </span>
                <Badge variant="secondary" className="shrink-0 text-[10px]">
                  {item.usageCount} soal
                </Badge>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
