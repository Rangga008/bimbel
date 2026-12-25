'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, FileUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { ExamStatus } from '@/lib/phase3c-types';
import {
  QuestionPicker,
  QuestionPickerFilters,
  emptyQuestionPickerFilters,
} from '@/components/shared/question-picker';
import { Phase1aSelectField } from '@/components/phase1a/phase1a-form-dialog';
import { ComboboxField } from '@/components/shared/combobox-field';
import {
  categoryOptions,
  sortLevels,
  tingkatCode,
  type HierarchyLevel,
} from '@/lib/content-taxonomy';
import { useContentCategories } from '@/components/shared/content-drilldown';
import { apiFetch } from '@/lib/api-client';
import type { GroupListItem } from '@/lib/phase1b-types';
import { QuestionImportDialog } from '@/components/phase3a/question-import-dialog';
import { ExamBacaanPanel } from '@/components/phase3c/exam-bacaan-panel';

/** Satu subtes di form — nama, durasi sendiri, mapel, dan soalnya sendiri. */
export interface ExamSubtesForm {
  name: string;
  durationMinutes: string;
  subjectId: string;
  pickerFilters: QuestionPickerFilters;
  questionIds: string[];
}

export function emptySubtes(base?: Partial<QuestionPickerFilters>): ExamSubtesForm {
  return {
    name: '',
    durationMinutes: '',
    subjectId: '',
    pickerFilters: { ...emptyQuestionPickerFilters, ...(base ?? {}) },
    questionIds: [],
  };
}

/** Parse menit subtes (input string) — kosong/tidak valid dianggap 0. */
function subtesMinutes(v: string): number {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Total durasi ujian mode subtes = jumlah durasi seluruh subtes. */
export function subtesTotalMinutes(subtes: ExamSubtesForm[]): number {
  return subtes.reduce((t, s) => t + subtesMinutes(s.durationMinutes), 0);
}

/** Sinkronisasi arah-atas: durasi total mengikuti jumlah subtes. Total lama
 *  dipertahankan selama belum ada subtes berdurasi — supaya mengaktifkan mode
 *  subtes tidak menghapus total yang sudah diketik. */
function withSyncedTotal(form: ExamFormState): ExamFormState {
  if (!form.subtes.length) return form;
  const total = subtesTotalMinutes(form.subtes);
  if (total === 0 && form.durationMinutes) return form;
  return { ...form, durationMinutes: total > 0 ? total : undefined };
}

/** Sinkronisasi arah-bawah: mengubah durasi total menskala durasi subtes
 *  secara proporsional (pembulatan, selisih dibebankan ke subtes terbesar)
 *  supaya jumlahnya tepat sama dengan total baru. */
function rescaleSubtesToTotal(subtes: ExamSubtesForm[], newTotal: number): ExamSubtesForm[] {
  if (!subtes.length || !(newTotal > 0)) return subtes;
  const cur = subtes.map((s) => subtesMinutes(s.durationMinutes));
  const sum = cur.reduce((a, b) => a + b, 0);
  let next: number[];
  if (sum === 0) {
    // Belum ada distribusi — ratakan; sisa pembagian ke subtes terakhir.
    const base = Math.floor(newTotal / subtes.length);
    next = subtes.map(() => base);
    next[next.length - 1] += newTotal - base * subtes.length;
  } else {
    next = cur.map((d) => Math.max(1, Math.round((d * newTotal) / sum)));
    const drift = newTotal - next.reduce((a, b) => a + b, 0);
    if (drift !== 0) {
      let biggest = 0;
      next.forEach((v, i) => {
        if (v > next[biggest]) biggest = i;
      });
      next[biggest] = Math.max(1, next[biggest] + drift);
    }
  }
  return subtes.map((s, i) => ({ ...s, durationMinutes: String(next[i]) }));
}

export interface ExamFormState {
  category: string;
  title: string;
  description: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  durationMinutes?: number;
  /** Proteksi fullscreen+kunci saat siswa keluar (default aktif). */
  proctoringEnabled: boolean;
  /** Acak urutan soal per attempt — bersubtes = acak dalam tiap subtes. */
  shuffleQuestions: boolean;
  /** true = siswa langsung melihat nilai+kunci setelah submit. */
  showResultImmediately: boolean;
  /** true = ujian tampil di halaman publik /tryout (peserta luar). */
  isPublic: boolean;
  /** Ujian kertas: siswa tidak mengerjakan online — nilai diinput manual. */
  paperBased: boolean;
  notes: string;
  /** Mode biasa — soal langsung milik ujian. */
  questionIds: string[];
  /** Mode multi-subtes (Try Out/UTBK) — bila terisi, `questionIds` diabaikan. */
  subtes: ExamSubtesForm[];
  /** Kelompok target — kosong = terbuka untuk semua siswa yang sesuai scope. */
  groupIds: string[];
  status?: ExamStatus;
  /** Filter pemilih soal mode biasa — tidak dikirim ke API. */
  pickerFilters: QuestionPickerFilters;
}

export function emptyExamForm(): ExamFormState {
  return {
    category: '',
    title: '',
    description: '',
    scheduledStartAt: '',
    scheduledEndAt: '',
    durationMinutes: undefined,
    proctoringEnabled: true,
    shuffleQuestions: false,
    showResultImmediately: false,
    isPublic: false,
    paperBased: false,
    notes: '',
    questionIds: [],
    subtes: [],
    groupIds: [],
    pickerFilters: { ...emptyQuestionPickerFilters },
  };
}

/** Total soal terpilih — gabungan semua subtes bila mode subtes. */
export function examQuestionCount(form: ExamFormState): number {
  return form.subtes.length
    ? form.subtes.reduce((n, s) => n + s.questionIds.length, 0)
    : form.questionIds.length;
}

import { QuickQuestionCreate } from '@/components/shared/quick-question-create';


/** Form Buat/Edit Ujian — dipakai di halaman terpisah (bukan modal).
 *  `withQuestions=false` (halaman Buat/Detail) menyembunyikan bagian soal.
 *  `questionsOnly=true` (halaman Kelola Soal) menampilkan hanya bagian soal. */
export function ExamForm({
  form,
  onChange,
  showStatus,
  withQuestions = true,
  questionsOnly = false,
}: {
  form: ExamFormState;
  onChange: (form: ExamFormState) => void;
  showStatus?: boolean;
  withQuestions?: boolean;
  questionsOnly?: boolean;
}) {
  const catsQ = useContentCategories();
  const groupsQ = useQuery({
    queryKey: ['groups'],
    queryFn: () => apiFetch<GroupListItem[]>('/groups'),
    enabled: !questionsOnly,
  });
  const [allLevelsGroups, setAllLevelsGroups] = useState(false);
  // Dialog import soal — 'main' = ujian biasa, angka = indeks subtes.
  const [importTarget, setImportTarget] = useState<'main' | number | null>(null);
  // Mode Kelola Soal: satu subtes per tampilan (navigasi panah), bukan
  // semua subtes ditumpuk ke bawah.
  const [activeSubtes, setActiveSubtes] = useState(0);

  const groups = (groupsQ.data ?? []).filter(
    (g) =>
      g.isActive &&
      (allLevelsGroups || !form.pickerFilters.levelId || g.levelId === form.pickerFilters.levelId),
  );

  const toggleQuestionSelection = (questionId: string) => {
    onChange({
      ...form,
      questionIds: form.questionIds.includes(questionId)
        ? form.questionIds.filter((id) => id !== questionId)
        : [...form.questionIds, questionId],
    });
  };

  const toggleGroup = (groupId: string) => {
    onChange({
      ...form,
      groupIds: form.groupIds.includes(groupId)
        ? form.groupIds.filter((id) => id !== groupId)
        : [...form.groupIds, groupId],
    });
  };

  const updateSubtes = (idx: number, patch: Partial<ExamSubtesForm>) => {
    onChange(
      withSyncedTotal({
        ...form,
        subtes: form.subtes.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
      }),
    );
  };

  const subtesMode = form.subtes.length > 0;

  // Gabung id hasil import ke pilihan target (ujian utama atau subtes).
  const mergeImported = (ids: string[]) => {
    if (importTarget === null || !ids.length) return;
    if (importTarget === 'main') {
      onChange({
        ...form,
        questionIds: [...new Set([...form.questionIds, ...ids])],
      });
    } else {
      const s = form.subtes[importTarget];
      if (s) {
        updateSubtes(importTarget, {
          questionIds: [...new Set([...s.questionIds, ...ids])],
        });
      }
    }
  };

  // Filter taksonomi yang dipakai dialog import = filter picker target.
  const importSeed =
    importTarget === null
      ? null
      : importTarget === 'main'
        ? form.pickerFilters
        : form.subtes[importTarget]?.pickerFilters;

  // Blok alat soal per subtes — dipakai di form penuh maupun mode questionsOnly.
  const subtesQuestionTools = (idx: number, s: ExamSubtesForm) => (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <QuickQuestionCreate
          seed={{
            tingkat: s.pickerFilters.tingkat,
            programId: s.pickerFilters.programId,
            levelId: s.pickerFilters.levelId,
            subjectId: s.pickerFilters.subjectId || s.subjectId,
            category: form.category,
          }}
          onCreated={(qid) =>
            updateSubtes(idx, { questionIds: [...s.questionIds, qid] })
          }
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setImportTarget(idx)}
        >
          <FileUp className="mr-1 h-4 w-4" /> Import Soal (Word/Excel)
        </Button>
      </div>
      <QuestionPicker
        // Default mapel modal = mapel subtes — soal subtes Matematika
        // otomatis tersaring Matematika (tetap bisa diubah di dalam modal).
        filters={{
          ...s.pickerFilters,
          category: form.category,
          subjectId: s.pickerFilters.subjectId || s.subjectId,
        }}
        onFiltersChange={(pickerFilters) => updateSubtes(idx, { pickerFilters })}
        selectedIds={s.questionIds}
        onToggle={(qid) =>
          updateSubtes(idx, {
            questionIds: s.questionIds.includes(qid)
              ? s.questionIds.filter((id) => id !== qid)
              : [...s.questionIds, qid],
          })
        }
        onAdd={(ids) =>
          updateSubtes(idx, {
            questionIds: [...new Set([...s.questionIds, ...ids])],
          })
        }
      />
    </>
  );

  // Blok alat soal mode biasa (tanpa subtes).
  const mainQuestionTools = (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <QuickQuestionCreate
          seed={{
            tingkat: form.pickerFilters.tingkat,
            programId: form.pickerFilters.programId,
            levelId: form.pickerFilters.levelId,
            subjectId: form.pickerFilters.subjectId,
            category: form.category,
          }}
          onCreated={(qid) =>
            onChange({ ...form, questionIds: [...form.questionIds, qid] })
          }
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setImportTarget('main')}
        >
          <FileUp className="mr-1 h-4 w-4" /> Import Soal (Word/Excel)
        </Button>
      </div>
      <QuestionPicker
        // Tipe di picker disinkronkan dengan kategori ujian — soal yang
        // ditawarkan selalu se-tipe dengan ujian yang dibuat.
        filters={{ ...form.pickerFilters, category: form.category }}
        onFiltersChange={(pickerFilters) =>
          onChange({ ...form, pickerFilters, category: pickerFilters.category })
        }
        selectedIds={form.questionIds}
        onToggle={toggleQuestionSelection}
        onAdd={(ids) =>
          onChange({
            ...form,
            questionIds: [...new Set([...form.questionIds, ...ids])],
          })
        }
      />
    </>
  );

  const importDialog = (
    <QuestionImportDialog
      open={importTarget !== null}
      onOpenChange={(o) => {
        if (!o) setImportTarget(null);
      }}
      initial={
        importSeed
          ? {
              tingkat: importSeed.tingkat,
              levelId: importSeed.levelId,
              subjectId:
                importTarget === 'main'
                  ? importSeed.subjectId
                  : typeof importTarget === 'number'
                    ? form.subtes[importTarget]?.subjectId || importSeed.subjectId
                    : importSeed.subjectId,
              category: form.category,
            }
          : undefined
      }
      onImported={mergeImported}
    />
  );

  // Mode Kelola Soal — hanya alat soal, pengaturan diatur di halaman Detail.
  if (questionsOnly) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Kelola Soal</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {subtesMode ? (
            (() => {
              const idx = Math.min(activeSubtes, form.subtes.length - 1);
              const s = form.subtes[idx];
              return (
                <>
                  {/* Navigasi antar-subtes: panah + chip (klik untuk lompat).
                      Chip menunjukkan jumlah soal yang sudah dipilih. */}
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      disabled={idx <= 0}
                      onClick={() => setActiveSubtes(idx - 1)}
                      aria-label="Subtes sebelumnya"
                    >
                      <ChevronLeft />
                    </Button>
                    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                      {form.subtes.map((st, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => setActiveSubtes(i)}
                          className={`flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                            i === idx
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'bg-muted/40 hover:bg-muted'
                          }`}
                        >
                          {i + 1}. {st.name || '(tanpa nama)'}
                          <span
                            className={`rounded-full px-1.5 text-[10px] ${
                              st.questionIds.length > 0
                                ? i === idx
                                  ? 'bg-primary-foreground/20'
                                  : 'bg-emerald-100 text-emerald-700'
                                : i === idx
                                  ? 'bg-primary-foreground/20'
                                  : 'bg-muted text-muted-foreground'
                            }`}
                          >
                            {st.questionIds.length}
                          </span>
                        </button>
                      ))}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      disabled={idx >= form.subtes.length - 1}
                      onClick={() => setActiveSubtes(idx + 1)}
                      aria-label="Subtes berikutnya"
                    >
                      <ChevronRight />
                    </Button>
                  </div>

                  <div className="flex flex-col gap-2 rounded-md border p-3">
                    <span className="text-sm font-medium">
                      Subtes {idx + 1}/{form.subtes.length}: {s.name || '(tanpa nama)'}
                      {s.durationMinutes ? ` · ${s.durationMinutes} menit` : ''}
                    </span>
                    {subtesQuestionTools(idx, s)}
                    {/* Bacaan milik subtes ini saja — tidak dicampur dengan
                        subtes lain. */}
                    <ExamBacaanPanel ids={s.questionIds} title={s.name || `Subtes ${idx + 1}`} />
                  </div>
                </>
              );
            })()
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Pilih soal dari bank soal, buat soal baru, atau impor dari
                Word/Excel — perubahan berlaku setelah disimpan.
              </p>
              {mainQuestionTools}
              <ExamBacaanPanel ids={form.questionIds} />
            </>
          )}
          {importDialog}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Detail Ujian</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Phase1aSelectField
          id="ex-category"
          label="Kategori ujian *"
          value={form.category}
          onChange={(v) => onChange({ ...form, category: v })}
          options={categoryOptions(catsQ.data)}
          placeholder="Harian/UTS/TO/Bab…"
        />
        {!withQuestions ? (
          // Mode buat: jenjang/mapel dipilih eksplisit di sini — pemilih soal
          // (yang biasanya memuat filter ini) disembunyikan sampai ujian dibuat.
          <ExamScopeSelects
            filters={form.pickerFilters}
            onChange={(pickerFilters) => onChange({ ...form, pickerFilters })}
          />
        ) : (
          <p className="-mt-1 text-xs text-muted-foreground">
            Jenjang &amp; mapel ujian mengikuti filter pemilih soal di bawah —
            daftar soal juga otomatis dibatasi ke tipe yang dipilih.
          </p>
        )}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ex-title">Judul Ujian *</Label>
          <Input
            id="ex-title"
            value={form.title}
            onChange={(e) => onChange({ ...form, title: e.target.value })}
            placeholder="Contoh: Ujian Bab 3 — Pecahan"
            required
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ex-description">Deskripsi</Label>
          <Textarea
            id="ex-description"
            value={form.description}
            onChange={(e) => onChange({ ...form, description: e.target.value })}
            placeholder="Deskripsi/petunjuk ujian (opsional)"
            rows={3}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ex-start">Waktu Mulai *</Label>
            <Input
              id="ex-start"
              type="datetime-local"
              value={form.scheduledStartAt}
              onChange={(e) => onChange({ ...form, scheduledStartAt: e.target.value })}
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ex-end">Waktu Selesai *</Label>
            <Input
              id="ex-end"
              type="datetime-local"
              value={form.scheduledEndAt}
              onChange={(e) => onChange({ ...form, scheduledEndAt: e.target.value })}
              required
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ex-duration">Durasi (menit) — Opsional</Label>
          <Input
            id="ex-duration"
            type="number"
            value={form.durationMinutes || ''}
            placeholder="Mis. 60"
            onChange={(e) =>
              // Hanya simpan angkanya — rescale subtes menunggu onBlur: rescale
              // per keystroke akan menskala ulang distribusi yang baru saja
              // diskala (angka 120 terbaca 1 lalu 12 lalu 120) dan merusak
              // proporsi durasi subtes secara permanen.
              onChange({
                ...form,
                durationMinutes: e.target.value ? parseInt(e.target.value) : undefined,
              })
            }
            onBlur={(e) => {
              // Mode subtes: total mengatur pembagian ke bawah — durasi subtes
              // diskala proporsional supaya jumlahnya tepat sama dengan total.
              const val = e.target.value ? parseInt(e.target.value) : 0;
              if (subtesMode && val > 0 && val !== subtesTotalMinutes(form.subtes)) {
                onChange({
                  ...form,
                  durationMinutes: val,
                  subtes: rescaleSubtesToTotal(form.subtes, val),
                });
              }
            }}
          />
          {subtesMode ? (
            <p className="text-xs text-muted-foreground">
              Total waktu duduk siswa — otomatis menjumlah dari durasi subtes;
              mengubahnya di sini menyesuaikan pembagian subtes secara proporsional.
              Attempt dikumpulkan otomatis begitu total ini habis sejak siswa mulai,
              jadi istirahat antar subtes ikut memakan waktu total.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Jam pengerjaan per siswa — jawaban tidak bisa disimpan dan attempt
              dikumpulkan otomatis begitu waktunya habis. Kosongkan untuk tidak
              membatasi (hanya mengikuti jadwal tutup ujian).
            </p>
          )}
        </div>

        <label
          htmlFor="ex-paper"
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3"
        >
          <input
            id="ex-paper"
            type="checkbox"
            checked={form.paperBased}
            onChange={(e) => onChange({ ...form, paperBased: e.target.checked })}
            className="mt-0.5 h-4 w-4 accent-emerald-600"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Ujian kertas (offline)</span>
            <span className="text-xs text-muted-foreground">
              Untuk kelas bawah yang tidak memegang HP: soal dicetak dari sistem,
              dikerjakan di kertas, lalu nilai diinput manual per subtes/mapel oleh
              tutor/admin. Ujian tidak tampil di daftar ujian online siswa dan tidak
              bisa dikerjakan lewat aplikasi.
            </span>
          </span>
        </label>

        <label
          htmlFor="ex-proctoring"
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3"
        >
          <input
            id="ex-proctoring"
            type="checkbox"
            checked={form.proctoringEnabled}
            onChange={(e) => onChange({ ...form, proctoringEnabled: e.target.checked })}
            className="mt-0.5 h-4 w-4 accent-emerald-600"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Proteksi ujian (proctoring)</span>
            <span className="text-xs text-muted-foreground">
              Aktif: ujian berjalan fullscreen — siswa yang keluar halaman/aplikasi langsung
              terkunci dan harus dibuka pengawas. Nonaktif: siswa bebas keluar-masuk,
              hanya auto-submit saat waktu habis.
            </span>
          </span>
        </label>

        <label
          htmlFor="ex-shuffle"
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3"
        >
          <input
            id="ex-shuffle"
            type="checkbox"
            checked={form.shuffleQuestions}
            onChange={(e) => onChange({ ...form, shuffleQuestions: e.target.checked })}
            className="mt-0.5 h-4 w-4 accent-emerald-600"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Acak urutan soal</span>
            <span className="text-xs text-muted-foreground">
              Aktif: tiap siswa mendapat urutan soal berbeda — untuk ujian
              bersubtes, soal diacak di dalam masing-masing subtes (urutan
              subtes tetap). Urutan tersimpan per sesi pengerjaan: nomor soal
              konsisten saat refresh, lanjut setelah unlock, dan hasil akhir.
            </span>
          </span>
        </label>

        <label
          htmlFor="ex-showresult"
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3"
        >
          <input
            id="ex-showresult"
            type="checkbox"
            checked={form.showResultImmediately}
            onChange={(e) => onChange({ ...form, showResultImmediately: e.target.checked })}
            className="mt-0.5 h-4 w-4 accent-emerald-600"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">Langsung tampilkan hasil setelah submit</span>
            <span className="text-xs text-muted-foreground">
              Aktif: siswa langsung melihat nilai, kunci, dan pembahasan begitu selesai.
              Nonaktif: hasil baru dirilis setelah waktu ujian berakhir / ujian diakhiri pengawas
              (cocok untuk try out serentak).
            </span>
          </span>
        </label>

        <label
          htmlFor="ex-ispublic"
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3"
        >
          <input
            id="ex-ispublic"
            type="checkbox"
            checked={form.isPublic}
            onChange={(e) => onChange({ ...form, isPublic: e.target.checked })}
            className="mt-0.5 h-4 w-4 accent-emerald-600"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">
              Tampilkan di halaman Try Out publik
            </span>
            <span className="text-xs text-muted-foreground">
              Ujian muncul di halaman /tryout beranda — untuk try out promosi
              yang bisa diikuti peserta luar. Peserta luar daftar akun,
              verifikasi HP, lalu masukkan kode akses ujian.
            </span>
          </span>
        </label>

        {/* Target kelompok — multi-select. Kosong = ujian terbuka sesuai scope. */}
        <div className="flex flex-col gap-1.5 rounded-lg border border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <Label>Kelompok Peserta (opsional)</Label>
            {!!form.pickerFilters.levelId && (
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={allLevelsGroups}
                  onChange={(e) => setAllLevelsGroups(e.target.checked)}
                  className="h-3.5 w-3.5"
                />
                Semua jenjang
              </label>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Bila dipilih, hanya anggota kelompok ini yang bisa mengerjakan —
            bisa lebih dari satu kelompok (mis. try out lintas kelas).
            Kosongkan untuk membuka ke semua siswa yang sesuai jenjang/mapel.
          </p>
          {groups.length === 0 ? (
            <p className="text-xs text-muted-foreground">Tidak ada kelompok aktif yang cocok.</p>
          ) : (
            <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
              {groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => toggleGroup(g.id)}
                  className={`rounded-md border px-2 py-1 text-xs ${
                    form.groupIds.includes(g.id)
                      ? 'border-emerald-600 bg-emerald-50 font-medium text-emerald-800'
                      : 'bg-background text-muted-foreground hover:bg-muted'
                  }`}
                >
                  {g.name}
                  {g.level?.name ? ` · ${g.level.name}` : ''}
                  <span className="ml-1 opacity-60">({g._count?.members ?? 0})</span>
                </button>
              ))}
            </div>
          )}
          {form.groupIds.length > 0 && (
            <Badge variant="secondary" className="w-fit">
              {form.groupIds.length} kelompok dipilih
            </Badge>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ex-notes">Catatan</Label>
          <Textarea
            id="ex-notes"
            value={form.notes}
            onChange={(e) => onChange({ ...form, notes: e.target.value })}
            placeholder="Catatan internal (opsional)"
            rows={2}
          />
        </div>
        {showStatus && form.status === 'ENDED' && (
          <p className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
            Ujian sudah berakhir (ENDED) — status tidak bisa diubah, tetapi
            judul, jadwal, dan susunan soal masih bisa diperbarui.
          </p>
        )}
        {showStatus && form.status !== 'ENDED' && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ex-status">Status</Label>
            <select
              id="ex-status"
              value={form.status}
              onChange={(e) => onChange({ ...form, status: e.target.value as ExamStatus })}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              <option value="DRAFT">DRAFT</option>
              <option value="PUBLISHED">PUBLISHED</option>
              <option value="LOCKED">LOCKED</option>
            </select>
            <p className="text-xs text-muted-foreground mt-1">
              DRAFT = belum terlihat siswa. PUBLISHED = siswa bisa mengerjakan. LOCKED = dikunci permanen.
              Status Berakhir (ENDED) hanya lewat tombol "Akhiri Ujian" — semua peserta auto-submit.
            </p>
          </div>
        )}

        {/* Mode subtes — Try Out/UTBK: tiap subtes mapel sendiri, durasi
            sendiri, soal sendiri, dikerjakan berurutan oleh siswa. */}
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <label className="flex cursor-pointer items-start gap-3">
            <input
              type="checkbox"
              checked={subtesMode}
              onChange={(e) =>
                onChange({
                  ...form,
                  subtes: e.target.checked
                    ? [emptySubtes({ ...form.pickerFilters, subjectId: '' })]
                    : [],
                })
              }
              className="mt-0.5 h-4 w-4 accent-emerald-600"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">Mode multi-subtes (Try Out / UTBK / TKA)</span>
              <span className="text-xs text-muted-foreground">
                Ujian dibagi beberapa subtes (mis. B. Indonesia → Matematika → IPA).
                Siswa mengerjakan satu per satu dengan durasi masing-masing;
                subtes yang selesai tidak bisa dibuka lagi.
              </span>
            </span>
          </label>

          {subtesMode && (
            <div className="flex flex-col gap-3">
              {form.subtes.map((s, idx) => (
                <div key={idx} className="flex flex-col gap-2 rounded-md border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">Subtes {idx + 1}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-destructive"
                      onClick={() =>
                        onChange(withSyncedTotal({ ...form, subtes: form.subtes.filter((_, i) => i !== idx) }))
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="flex flex-col gap-1.5">
                      <Label>Nama Subtes *</Label>
                      <Input
                        value={s.name}
                        onChange={(e) => updateSubtes(idx, { name: e.target.value })}
                        placeholder="Mis. Bahasa Indonesia"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label>Durasi (menit) *</Label>
                      <Input
                        type="number"
                        min={1}
                        value={s.durationMinutes}
                        onChange={(e) => updateSubtes(idx, { durationMinutes: e.target.value })}
                        placeholder="Mis. 20"
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label>Mapel subtes (opsional)</Label>
                      <SubtesSubjectSelect
                        levelId={form.pickerFilters.levelId}
                        value={s.subjectId}
                        onChange={(subjectId) =>
                          updateSubtes(idx, {
                            subjectId,
                            // Filter picker mengikuti mapel baru supaya
                            // modal Tambah Soal langsung menyaringnya.
                            pickerFilters: { ...s.pickerFilters, subjectId },
                          })
                        }
                      />
                    </div>
                  </div>
                  {withQuestions && subtesQuestionTools(idx, s)}
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit"
                onClick={() =>
                  onChange(
                    withSyncedTotal({
                      ...form,
                      subtes: [
                        ...form.subtes,
                        emptySubtes({ ...form.pickerFilters, subjectId: '' }),
                      ],
                    }),
                  )
                }
              >
                <Plus className="mr-1 h-4 w-4" /> Tambah Subtes
              </Button>
            </div>
          )}
        </div>

        {!subtesMode && withQuestions && mainQuestionTools}

        {/* Import soal langsung ke pilihan — soal duplikat otomatis memakai
            soal yang sudah ada di bank soal. */}
        {importDialog}
      </CardContent>
    </Card>
  );
}

/** Select Tingkat → Jenjang → Mapel untuk scope ujian — dipakai saat form
 *  tidak menampilkan pemilih soal (halaman Buat). */
function ExamScopeSelects({
  filters,
  onChange,
}: {
  filters: QuestionPickerFilters;
  onChange: (f: QuestionPickerFilters) => void;
}) {
  const levelsQ = useQuery({
    queryKey: ['levels-all'],
    queryFn: () => apiFetch<HierarchyLevel[]>('/levels'),
  });
  const subjectsQ = useQuery({
    queryKey: ['subjects'],
    queryFn: () => apiFetch<{ id: string; name: string; code: string }[]>('/master/subjects'),
  });
  const levels = levelsQ.data ?? [];

  const tingkatOptions = [
    ...new Set(levels.map((l) => tingkatCode(l)).filter((t): t is string => !!t)),
  ]
    .map((t) => ({
      value: t,
      label: t,
      sort: Math.min(
        ...levels
          .filter((l) => tingkatCode(l) === t)
          .map((l) => l.gradeLevel?.sortOrder ?? 9999),
      ),
    }))
    .sort((a, b) => a.sort - b.sort);
  if (levels.some((l) => !tingkatCode(l))) {
    tingkatOptions.push({ value: 'none', label: 'Lainnya', sort: 9999 });
  }

  const levelOptions = sortLevels(levels)
    .filter((l) => {
      const tk = tingkatCode(l);
      return !filters.tingkat || (filters.tingkat === 'none' ? !tk : tk === filters.tingkat);
    })
    .map((l) => ({
      value: l.id,
      label: l.program?.name ? `${l.name} — ${l.program.name}` : l.name,
    }));

  const selLevel = levels.find((l) => l.id === filters.levelId);
  const subjectOptions = selLevel?.levelSubjects?.length
    ? selLevel.levelSubjects
        .map((ls) => ls.subject)
        .filter((s): s is { id: string; name: string } => !!s)
        .map((s) => ({ value: s.id, label: s.name }))
    : (subjectsQ.data ?? []).map((s) => ({ value: s.id, label: `${s.code} — ${s.name}` }));

  return (
    <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-3">
      <Phase1aSelectField
        id="ex-tingkat"
        label="Tingkat"
        value={filters.tingkat}
        onChange={(v) => onChange({ ...filters, tingkat: v, levelId: '', subjectId: '' })}
        options={tingkatOptions}
        placeholder="SD/SMP/SMA…"
      />
      <Phase1aSelectField
        id="ex-level"
        label="Jenjang (opsional — kosong = semua jenjang bisa akses)"
        value={filters.levelId}
        onChange={(v) => {
          const lvl = levels.find((l) => l.id === v);
          onChange({
            ...filters,
            levelId: v,
            subjectId: '',
            programId: lvl?.program?.id ?? filters.programId,
          });
        }}
        options={levelOptions}
      />
      <Phase1aSelectField
        id="ex-subject"
        label="Mapel (opsional — kosong untuk multi-subtes)"
        value={filters.subjectId}
        onChange={(v) => onChange({ ...filters, subjectId: v })}
        options={subjectOptions}
        placeholder="Semua mapel"
      />
    </div>
  );
}

/** Select mapel untuk subtes — mapel dari jenjang ujian bila sudah dipilih. */
function SubtesSubjectSelect({
  levelId,
  value,
  onChange,
}: {
  levelId: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const levelsQ = useQuery({
    queryKey: ['levels-all'],
    queryFn: () =>
      apiFetch<{ id: string; levelSubjects?: { subject: { id: string; name: string } }[] }[]>(
        '/levels',
      ),
  });
  const subjectsQ = useQuery({
    queryKey: ['subjects'],
    queryFn: () => apiFetch<{ id: string; name: string; code: string }[]>('/master/subjects'),
    enabled: !levelsQ.data?.find((l) => l.id === levelId)?.levelSubjects?.length,
  });
  const lvl = levelsQ.data?.find((l) => l.id === levelId);
  const options = lvl?.levelSubjects?.length
    ? lvl.levelSubjects.map((ls) => ({ value: ls.subject.id, label: ls.subject.name }))
    : (subjectsQ.data ?? []).map((s) => ({ value: s.id, label: s.name }));
  return (
    <ComboboxField
      id="ex-subject"
      value={value}
      onChange={onChange}
      options={options}
      placeholder="Pilih mapel…"
      emptyText="Tidak ada mapel bernama itu."
    />
  );
}
