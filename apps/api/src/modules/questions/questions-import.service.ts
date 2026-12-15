import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import type { QuestionType } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TutorScopeService } from '../../common/tutor-scope/tutor-scope.service';
import { ContentCategoriesService } from '../content-categories/content-categories.service';
import { MediaService } from '../media/media.service';
import { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { QuestionsService } from './questions.service';
import type { CreateQuestionDto } from './dto/question.dto';

/** Batas waktu parse arsip .docx — mencegah request menggantung di file korup. */
const DOCX_PARSE_TIMEOUT_MS = 15_000;

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new BadRequestException(message)), ms),
    ),
  ]);
}

/** Satu soal hasil parse file import (sebelum divalidasi jadi DTO). */
interface ParsedRow {
  no: number;
  type?: string;
  /** Bacaan bersama — satu teks dipakai beberapa soal. */
  stimulus?: string;
  content: string;
  options: string[];
  kunci: string;
  points?: number;
  difficulty?: string;
  explanation?: string;
  /** relId gambar (word/_rels) per field — diupload saat commit. */
  contentImages: string[];
  optionImages: Record<number, string[]>;
  explanationImages: string[];
  warnings: string[];
}

export interface ImportRowResult {
  no: number;
  content: string;
  type?: string;
  ok: boolean;
  errors: string[];
  images?: number;
  /** True bila soal identik sudah ada — soal lama diperbarui & dipakai. */
  duplicate?: boolean;
  /** True bila soal lama diperbarui dari baris import. */
  updated?: boolean;
  /** Id soal — baru dibuat (import) atau yang sudah ada (duplikat). */
  questionId?: string;
}

export interface ImportResult {
  parsed: number;
  created: number;
  /** Jumlah soal lama yang diperbarui (duplikat). */
  updated: number;
  dryRun: boolean;
  rows: ImportRowResult[];
  /** Semua id soal hasil import — untuk auto-pilih di form ujian/latsol. */
  questionIds?: string[];
}

const TYPE_ALIASES: Record<string, QuestionType> = {
  PG: 'SINGLE_CHOICE',
  'PILIHAN GANDA': 'SINGLE_CHOICE',
  SINGLE_CHOICE: 'SINGLE_CHOICE',
  PGK: 'MULTIPLE_CHOICE',
  'PILIHAN GANDA KOMPLEKS': 'MULTIPLE_CHOICE',
  MULTIPLE_CHOICE: 'MULTIPLE_CHOICE',
  BS: 'TRUE_FALSE',
  'BENAR/SALAH': 'TRUE_FALSE',
  'BENAR-SALAH': 'TRUE_FALSE',
  TRUE_FALSE: 'TRUE_FALSE',
  BSK: 'TRUE_FALSE_COMPLEX',
  'BS KOMPLEKS': 'TRUE_FALSE_COMPLEX',
  'BENAR/SALAH KOMPLEKS': 'TRUE_FALSE_COMPLEX',
  'BENAR-SALAH KOMPLEKS': 'TRUE_FALSE_COMPLEX',
  TRUE_FALSE_COMPLEX: 'TRUE_FALSE_COMPLEX',
  ISIAN: 'SHORT_ANSWER',
  'ISIAN SINGKAT': 'SHORT_ANSWER',
  SHORT_ANSWER: 'SHORT_ANSWER',
  ESSAY: 'ESSAY',
  ESAI: 'ESSAY',
};

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E'];
const DIFFICULTIES = new Set(['EASY', 'MEDIUM', 'HARD']);

/**
 * Template Word (.docx) sebagai teks paragraf — dipakai untuk generate file
 * template DAN sebagai acuan format saat parsing.
 */
const DOCX_TEMPLATE_LINES = [
  'TEMPLATE IMPORT SOAL — BIMBEL GFS',
  '',
  'PETUNJUK:',
  '- Isi tabel di bawah: 1 baris = 1 soal. Tambahkan/salin baris sesuai kebutuhan.',
  '- Tipe: PG (pilihan ganda) | PGK (ganda kompleks) | BS (benar/salah) |',
  '  BSK (benar/salah kompleks — tabel pernyataan) | ISIAN | ESSAY.',
  '- Kunci: huruf opsi (mis. B), beberapa huruf untuk PGK (mis. A,C), Benar/Salah untuk BS,',
  '  teks jawaban untuk ISIAN. Untuk ESSAY kunci OPSIONAL — terisi: jawaban siswa',
  '  dinilai otomatis (angka cocok walau beda format: 2.172 = 2172; teks toleran typo',
  '  kecil); dikosongkan: essay dinilai manual oleh tutor/admin.',
  '- Opsi hanya diisi untuk PG/PGK/BSK (maksimal E). Tipe lain boleh dikosongkan.',
  '- BSK = tabel benar/salah seperti di kertas ujian: tiap pernyataan di Opsi A..E,',
  '  kunci per-pernyataan dipisah koma — "Benar,Salah,Benar,Salah" atau singkat "B,S,B,S".',
  '  Siswa menjawab B atau S per pernyataan; nilai dihitung per-pernyataan.',
  '- BACAAN BERSAMA: tulis teks SEKALI di baris Tipe "BACAAN" + beri nama di',
  '  kolom No (mis. B1). Soal yang memakainya cukup isi kolom Bacaan = nama itu',
  '  (mis. B1) — jadi tiap soal MEMILIH bacaannya, tidak harus berurutan.',
  '  Kolom Bacaan juga bisa diisi teks langsung bila bacaan hanya dipakai 1 soal.',
  '- GAMBAR: tempel gambar langsung di sel Soal/Opsi/Pembahasan — otomatis terupload.',
  '- FORMAT TEKS: tebal/miring/garis-bawah di dalam sel ikut terbawa — tulis',
  '  bagian yang ditekankan dengan format Word seperti biasa (mis. istilah penting',
  '  ditebalkan). Superscript/subscript otomatis jadi rumus seperti semula.',
  '- Format alternatif: satu tabel kecil per soal — kolom 1 label (No/Tipe/Soal/A/B/…/Kunci), kolom 2 isi.',
  '- Jenjang, mapel, dan kategori DIPILIH di halaman import — tidak perlu ditulis di file.',
];

const XLSX_HEADERS = [
  'No',
  'Tipe',
  'Soal',
  'Opsi A',
  'Opsi B',
  'Opsi C',
  'Opsi D',
  'Opsi E',
  'Kunci',
  'Poin',
  'Kesulitan',
  'Pembahasan',
  'Bacaan',
];

/** Alias tipe file (PG/PGK/BS/ISIAN/ESSAY) ↔ enum QuestionType. */
const TYPE_TO_ALIAS: Record<QuestionType, string> = {
  SINGLE_CHOICE: 'PG',
  MULTIPLE_CHOICE: 'PGK',
  TRUE_FALSE: 'BS',
  TRUE_FALSE_COMPLEX: 'BSK',
  SHORT_ANSWER: 'ISIAN',
  ESSAY: 'ESSAY',
};

/** Contoh bacaan bersama — ditampilkan di baris Tipe=BACAAN pada template. */
const BACAAN_CONTOH =
  'Contoh bacaan bernama B1 — dipilih oleh 2 soal lewat kolom Bacaan: "Dalam sebuah kotak terdapat angka-angka. Amati pola bilangan berikut lalu jawab pertanyaan."';

/** Baris marker BACAAN — bernama (kolom No = nama); soal memilihnya lewat
 *  kolom Bacaan = nama itu. Mengikuti urutan header. */
function bacaanMarkerRow(name: string, text: string): (string | number)[] {
  return [name, 'BACAAN', text, '', '', '', '', '', '', '', '', '', ''];
}

/** Satu baris contoh per tipe soal — untuk template docx/xlsx. */
function exampleRow(no: number, type: QuestionType): (string | number)[] {
  const t = TYPE_TO_ALIAS[type];
  switch (type) {
    case 'SINGLE_CHOICE':
      return [no, t, `Contoh soal pilihan ganda no ${no}: Berdasarkan bacaan, berapa hasil 2 + 2?`, '3', '4', '5', '6', '', 'B', 1, 'EASY', '2 + 2 = 4.', 'B1'];
    case 'MULTIPLE_CHOICE':
      return [no, t, `Contoh soal ganda kompleks no ${no}: Masih dari bacaan B1 — pilih semua bilangan genap.`, '2', '3', '4', '5', '', 'A,C', 2, 'MEDIUM', '', 'B1'];
    case 'TRUE_FALSE':
      return [no, t, `Contoh soal benar/salah no ${no}: Generator mengkonversi energi gerak menjadi listrik.`, '', '', '', '', '', 'Benar', 1, 'EASY', '', ''];
    case 'TRUE_FALSE_COMPLEX':
      // BSK — tabel pernyataan seperti kertas ujian: tiap opsi = 1 pernyataan,
      // kunci per-pernyataan dipisah koma (contoh: 4 pernyataan, 2 benar 2 salah).
      return [no, t, `Contoh soal benar/salah kompleks no ${no}: Tentukan benar/salah tiap pernyataan berikut!`, 'Generator adalah perangkat pembangkit listrik', 'Batubara adalah bahan bakar PLTU', 'Generator mengkonversi listrik menjadi gerak', 'Motor mengkonversi gerak menjadi listrik', '', 'Benar,Benar,Salah,Salah', 1, 'EASY', 'Hanya pernyataan A dan B yang benar.', ''];
    case 'SHORT_ANSWER':
      return [no, t, `Contoh soal isian no ${no}: Ibukota Indonesia adalah ...`, '', '', '', '', '', 'Jakarta', 1, 'MEDIUM', '', ''];
    default:
      // Essay berkunci numerik — jawaban siswa otomatis benar bila setara
      // (2172 / 2.172 / 2172,0). Kunci boleh dikosongkan → dinilai manual.
      return [no, t, `Contoh soal essay no ${no}: Hitunglah 310 + 1.862 = ... (tulis jawaban akhirnya saja)`, '', '', '', '', '', '2172', 3, 'MEDIUM', '310 + 1.862 = 2.172.', ''];
  }
}

/** Normalisasi query types: 'PG,BS,ISIAN' atau nama enum (SINGLE_CHOICE dst). */
function parseTemplateTypes(types?: string): QuestionType[] {
  const all: QuestionType[] = [
    'SINGLE_CHOICE',
    'MULTIPLE_CHOICE',
    'TRUE_FALSE',
    'TRUE_FALSE_COMPLEX',
    'SHORT_ANSWER',
    'ESSAY',
  ];
  if (!types?.trim()) return all;
  const picked = types
    .split(/[,\s]+/)
    .map((t) => TYPE_ALIASES[t.trim().toUpperCase()])
    .filter((t): t is QuestionType => !!t);
  return picked.length ? picked : all;
}

function parseTemplateCount(count?: string): number {
  const n = Number(count);
  if (!Number.isFinite(n) || n < 1) return 5;
  return Math.min(Math.floor(n), 100);
}

@Injectable()
export class QuestionsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly questions: QuestionsService,
    private readonly tutorScope: TutorScopeService,
    private readonly contentCategories: ContentCategoriesService,
    private readonly media: MediaService,
  ) {}

  // ---------- TEMPLATE ----------

  async templateXlsx(count?: string, types?: string): Promise<Buffer> {
    const n = parseTemplateCount(count);
    const typeList = parseTemplateTypes(types);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Soal');
    // Landscape + fit-to-width bila template dicetak/dilihat sebagai lembar.
    ws.pageSetup = { orientation: 'landscape', fitToWidth: 1, fitToHeight: 0 };
    ws.columns = XLSX_HEADERS.map((h, i) => ({
      header: h,
      key: `c${i}`,
      width: i === 2 ? 50 : i >= 3 && i <= 7 ? 22 : 14,
    }));
    ws.getRow(1).font = { bold: true };
    ws.addRow(bacaanMarkerRow('B1', BACAAN_CONTOH));
    for (let i = 0; i < n; i++) {
      ws.addRow(exampleRow(i + 1, typeList[i % typeList.length]));
    }
    const guide = wb.addWorksheet('Petunjuk');
    [
      'Isi kolom sesuai header di sheet "Soal".',
      'Tipe: PG | PGK | BS | ISIAN | ESSAY.',
      'Kunci: huruf opsi (B), beberapa huruf untuk PGK (A,C), Benar/Salah untuk BS, teks untuk ISIAN, kosong untuk ESSAY.',
      'Kesulitan: EASY | MEDIUM | HARD (opsional). Poin: angka (opsional).',
      'BS bisa banyak pernyataan: isi tiap pernyataan di Opsi A..E, kunci dipisah koma (mis. "Benar,Salah,Benar,Salah").',
      'Bacaan bersama: tulis baris dengan Tipe = BACAAN — semua soal di bawahnya memakai teks itu sampai baris BACAAN berikutnya.',
      'Jenjang, mapel, dan tipe/kategori dipilih di halaman import — tidak perlu kolom di sini.',
    ].forEach((t) => guide.addRow([t]));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  async templateDocx(count?: string, types?: string): Promise<Buffer> {
    const n = parseTemplateCount(count);
    const typeList = parseTemplateTypes(types);
    const para = (line: string, bold = false) =>
      `<w:p><w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r></w:p>`;
    const textLines = DOCX_TEMPLATE_LINES.map((l) => para(l)).join('');
    const borders =
      '<w:tblBorders>' +
      ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
        .map((b) => `<w:${b} w:val="single" w:sz="4" w:color="auto"/>`)
        .join('') +
      '</w:tblBorders>';
    const cell = (t: string, w: number, bold = false) =>
      `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/></w:tcPr>` +
      `<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr><w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${escapeXml(t)}</w:t></w:r></w:p></w:tc>`;
    const gridRow = (cells: string[], widths: number[], header = false) =>
      `<w:tr>${cells.map((t, i) => cell(t, widths[i] ?? 1200, header)).join('')}</w:tr>`;
    const grid = (widths: number[]) =>
      `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;

    // Satu tabel grid — halaman A4 LANDSCAPE (margin 720tw) supaya 13 kolom
    // muat dan tabel enak diisi. Total lebar ≈ 15300tw (≤ area cetak).
    const w1 = [500, 700, 3200, 1050, 1050, 1050, 1050, 1050, 900, 500, 800, 1800, 1650];
    const tableRows =
      gridRow(bacaanMarkerRow('B1', BACAAN_CONTOH).map(String), w1) +
      Array.from({ length: n }, (_, i) =>
        gridRow(
          exampleRow(i + 1, typeList[i % typeList.length]).map(String),
          w1,
        ),
      ).join('');
    const gridTable =
      `<w:tbl><w:tblPr><w:tblW w:w="15300" w:type="dxa"/><w:tblLayout w:type="fixed"/>${borders}</w:tblPr>${grid(w1)}` +
      gridRow(XLSX_HEADERS, w1, true) +
      tableRows +
      '</w:tbl>';

    const sectPr =
      '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>' +
      '<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>';
    const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${textLines}${para('')}${gridTable}${sectPr}</w:body></w:document>`;
    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
    const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
    // Beberapa versi Word menandai .docx corrupt bila rels document.xml tidak ada.
    const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    const zip = new JSZip();
    zip.file('[Content_Types].xml', contentTypes);
    zip.file('_rels/.rels', rels);
    zip.file('word/document.xml', document);
    zip.file('word/_rels/document.xml.rels', docRels);
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  // ---------- PARSE ----------

  /** Gambar hasil ekstrak docx: relId → buffer + nama file + mime. */
  private imageIndex = new Map<
    string,
    { name: string; mime: string; buffer: Buffer }
  >();

  private static readonly IMG_EXT_MIME: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
  };

  private async parseDocx(
    buffer: Buffer,
  ): Promise<{ rows: ParsedRow[]; images: Map<string, { name: string; mime: string; buffer: Buffer }> }> {
    let zip: JSZip;
    try {
      // Timeout — arsip korup/terpotong bisa membuat dekompresi JSZip menggantung
      // dan mengunci event-loop request ini.
      zip = await withTimeout(
        JSZip.loadAsync(buffer),
        DOCX_PARSE_TIMEOUT_MS,
        'File Word tidak dapat diproses dalam batas waktu — file kemungkinan rusak.',
      );
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(
        'File Word tidak terbaca — gunakan template .docx yang disediakan.',
      );
    }
    const doc = zip.file('word/document.xml');
    if (!doc)
      throw new BadRequestException('File .docx tidak berisi word/document.xml.');

    // Peta relasi: rId → target file (word/media/image1.png dst).
    const relTargets = new Map<string, string>();
    const relsFile = zip.file('word/_rels/document.xml.rels');
    if (relsFile) {
      const relsXml = await relsFile.async('string');
      const relRe =
        /<Relationship[^>]*Id="(rId\d+)"[^>]*Target="([^"]+)"[^>]*\/?\s*>/g;
      let rm: RegExpExecArray | null;
      while ((rm = relRe.exec(relsXml))) relTargets.set(rm[1], rm[2]);
    }

    const xml = await withTimeout(
      doc.async('string'),
      DOCX_PARSE_TIMEOUT_MS,
      'File Word tidak dapat diproses dalam batas waktu — file kemungkinan rusak.',
    );
    const usedRelIds = new Set<string>();
    const rows: ParsedRow[] = [];
    let pendingLines: string[] = [];
    let seqNo = 0;

    const flushLines = () => {
      if (!pendingLines.length) return;
      rows.push(...this.parseLines(pendingLines, seqNo));
      seqNo = rows.length;
      pendingLines = [];
    };

    // Walk elemen body berurutan (depth-aware): paragraf ATAU tabel.
    // <w:p/> self-closing (paragraf kosong khas Word) tidak boleh menelan
    // tag berikutnya, dan <w:tbl> bersarang di dalam sel tidak boleh
    // memotong fragmen tabel induk.
    for (const frag of this.walkTopElements(xml)) {
      if (frag.startsWith('<w:tbl')) {
        flushLines();
        rows.push(...this.parseTable(frag, usedRelIds, rows.length));
        seqNo = rows.length;
      } else {
        const line = this.extractText(frag, usedRelIds);
        if (line) pendingLines.push(line);
      }
    }
    flushLines();

    // Ambil buffer gambar yang benar-benar direferensikan.
    const images = new Map<string, { name: string; mime: string; buffer: Buffer }>();
    for (const relId of usedRelIds) {
      const target = relTargets.get(relId);
      if (!target) continue;
      const path = target.startsWith('word/') ? target : `word/${target}`;
      const file = zip.file(path) ?? zip.file(`word/media/${path.split('/').pop()}`);
      if (!file) continue;
      const name = path.split('/').pop() ?? `img-${relId}`;
      const ext = name.split('.').pop()?.toLowerCase() ?? '';
      const mime = QuestionsImportService.IMG_EXT_MIME[ext];
      if (!mime) continue; // format non-gambar (emf/wmf) — ditandai di warnings
      images.set(relId, {
        name,
        mime,
        buffer: await file.async('nodebuffer'),
      });
    }
    this.imageIndex = images;
    return { rows, images };
  }

  /**
   * Pecah XML jadi fragmen elemen top-level <w:p> / <w:tbl> secara
   * depth-aware: <w:tbl> bersarang dihitung supaya penutupnya tidak memotong
   * tabel induk, dan tag self-closing (<w:p/>) dikembalikan apa adanya.
   */
  private walkTopElements(xml: string): string[] {
    const frags: string[] = [];
    const re = /<w:(tbl|p)\b[^>]*?>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) {
      const tag = m[1];
      if (m[0].endsWith('/>')) {
        frags.push(m[0]); // self-closing — paragraf kosong
        continue;
      }
      let depth = 1;
      const inner = new RegExp(`<w:${tag}\\b[^>]*?>|<\\/w:${tag}>`, 'g');
      inner.lastIndex = re.lastIndex;
      let mm: RegExpExecArray | null;
      while ((mm = inner.exec(xml))) {
        if (mm[0].startsWith('</')) depth--;
        else if (!mm[0].endsWith('/>')) depth++;
        if (depth === 0) break;
      }
      frags.push(xml.slice(m.index, inner.lastIndex));
      re.lastIndex = inner.lastIndex;
    }
    return frags;
  }

  /**
   * Pecah isi container jadi daftar fragmen <w:tag>…</w:tag> pada kedalaman
   * tabel 0 — <w:tr>/<w:tc> di dalam <w:tbl> bersarang diabaikan. `tag`
   * diasumsikan tidak bersarang pada dirinya sendiri (tr/tc tidak menampung
   * tr/tc secara langsung; hanya lewat tabel bersarang).
   */
  private splitTopLevel(xml: string, tag: 'tr' | 'tc'): string[] {
    const out: string[] = [];
    const openRe = new RegExp(`<w:(?:tbl|${tag})\\b[^>]*?>|<\\/w:tbl>`, 'g');
    let depth = 0;
    let m: RegExpExecArray | null;
    while ((m = openRe.exec(xml))) {
      const tok = m[0];
      if (tok === '</w:tbl>') {
        depth = Math.max(0, depth - 1);
        continue;
      }
      if (tok.startsWith('<w:tbl')) {
        if (!tok.endsWith('/>')) depth++;
        continue;
      }
      if (depth !== 0) continue; // tr/tc di dalam tabel bersarang
      if (tok.endsWith('/>')) {
        out.push(tok);
        continue;
      }
      // Cari </w:tag> dengan tetap mengabaikan isi tabel bersarang.
      const closeRe = new RegExp(
        `<w:tbl\\b[^>]*?>|<\\/w:tbl>|<\\/w:${tag}>`,
        'g',
      );
      closeRe.lastIndex = openRe.lastIndex;
      let dd = 0;
      let cm: RegExpExecArray | null;
      let end = xml.length;
      while ((cm = closeRe.exec(xml))) {
        if (cm[0].startsWith('</')) {
          if (cm[0] === '</w:tbl>') dd = Math.max(0, dd - 1);
          else if (dd === 0) {
            end = closeRe.lastIndex;
            break;
          }
          // </w:tag> di dalam tabel bersarang — abaikan.
          continue;
        }
        if (!cm[0].endsWith('/>')) dd++;
      }
      out.push(xml.slice(m.index, end));
      openRe.lastIndex = end;
    }
    return out;
  }

  /** Lepas tag pembungkus <w:xxx>…</w:xxx> di ujung fragmen. */
  private unwrapTag(xml: string, tag: string): string {
    return xml
      .replace(new RegExp(`^<w:${tag}\\b[^>]*?>`), '')
      .replace(new RegExp(`<\\/w:${tag}>\\s*$`), '');
  }

  /**
   * Teks satu sel: paragraf langsung + isi <w:tbl> bersarang. Tabel dalam
   * ditulis sebagai blok `[TABEL]…[/TABEL]` (satu baris tabel = satu baris
   * "sel | sel") — dirender ulang jadi tabel asli oleh MathContent di web.
   */
  /**
   * Teks polos untuk keputusan STRUKTURAL — buang tag formatting (<b>/<i>/<u>
   * dst), token gambar, dan entity HTML. Sejak import mempertahankan format
   * bold/italic/underline, sel header Word (yang memang bold) tiba sebagai
   * "<b>No</b>" — membandingkan mentah dengan keyword "no" tidak pernah cocok
   * dan parser salah masuk mode blok (seluruh tabel jadi satu soal bogus).
   * Helper ini HANYA untuk deteksi (header, label, marker) dan nilai metadata
   * (tipe/kunci/no/poin); konten soal tetap mempertahankan formatting aslinya.
   */
  private plainText(s: string): string {
    return s
      .replace(/\[IMG:rId\d+\]/g, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/ /g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Belah "KUNCI: nilai" secara depth-aware terhadap tag — key dinilai dari
   * teks polosnya, value dikembalikan MENTAH (formatting rich utuh). Titik
   * dua pemisah adalah ':' pertama di luar tag; '<' literal tidak mungkin
   * muncul sebagai teks karena entity XML sudah ter-escape.
   */
  private splitKeyValueRich(line: string): { key: string; valueRaw: string } | null {
    let inTag = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '<') { inTag = true; continue; }
      if (ch === '>') { inTag = false; continue; }
      if (inTag) continue;
      if (ch === ':') {
        const key = this.plainText(line.slice(0, i)).toUpperCase();
        if (!/^[A-Z]+(?:\s+[A-Z0-9]+)?$/.test(key)) return null;
        return {
          key,
          valueRaw: this.dropOrphanClosers(line.slice(i + 1)).trim(),
        };
      }
    }
    return null;
  }

  /**
   * Buang closer b/i/u yang yatim dari potongan nilai hasil belahan baris.
   * Membelah "<b>A. </b>teks" di tengah meninggalkan "</b>" tanpa pembuka di
   * bagian nilai — closer semacam itu (dan closer yang memang tak berpasangan)
   * dibuang supaya HTML konten tidak malformed. Tag yang seimbang di dalam
   * nilai sendiri tidak disentuh.
   */
  private dropOrphanClosers(value: string): string {
    const depth: Record<string, number> = { b: 0, i: 0, u: 0 };
    let out = '';
    let last = 0;
    const re = /<(b|i|u)>|<\/(b|i|u)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(value))) {
      if (m[1]) {
        depth[m[1]]++;
        continue;
      }
      const tag = m[2];
      if (depth[tag] > 0) {
        depth[tag]--;
        continue;
      }
      out += value.slice(last, m.index);
      last = m.index + m[0].length;
    }
    return out + value.slice(last);
  }

  /**
   * Belah baris opsi "A. teks" / "B) teks" secara depth-aware — huruf opsi
   * yang ikut ter-bold ("<b>A.</b>") tetap dikenali; teks opsi dikembalikan
   * mentah supaya formatting di dalamnya utuh.
   */
  private splitOptionRich(line: string): { idx: number; valueRaw: string } | null {
    let inTag = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '<') { inTag = true; continue; }
      if (ch === '>') { inTag = false; continue; }
      if (inTag) continue;
      if (ch === '.' || ch === ')') {
        const prefix = this.plainText(line.slice(0, i)).toUpperCase().replace(/^OPSI\s*/, '');
        if (!/^[A-E]$/.test(prefix)) return null;
        return {
          idx: OPTION_LETTERS.indexOf(prefix),
          valueRaw: this.dropOrphanClosers(line.slice(i + 1)).trim(),
        };
      }
    }
    return null;
  }

  private cellText(tcXml: string, usedRelIds: Set<string>): string {
    const inner = this.unwrapTag(tcXml, 'tc');
    const parts: string[] = [];
    for (const child of this.walkTopElements(inner)) {
      if (child.startsWith('<w:tbl')) {
        const tblInner = this.unwrapTag(child, 'tbl');
        const lines: string[] = [];
        for (const trFrag of this.splitTopLevel(tblInner, 'tr')) {
          const trInner = this.unwrapTag(trFrag, 'tr');
          const cells = this.splitTopLevel(trInner, 'tc')
            .map((tc2) => {
              const pRe = /<w:p\b[^>]*?\/>|<w:p\b[^>]*?>[\s\S]*?<\/w:p>/g;
              const sub: string[] = [];
              let pm: RegExpExecArray | null;
              while ((pm = pRe.exec(tc2))) {
                const t = this.extractText(pm[0], usedRelIds);
                if (t) sub.push(t);
              }
              return sub.join(' ');
            })
            .filter(Boolean);
          if (cells.length) lines.push(cells.join(' | '));
        }
        if (lines.length) parts.push(`[TABEL]\n${lines.join('\n')}\n[/TABEL]`);
      } else {
        const t = this.extractText(child, usedRelIds);
        if (t) parts.push(t);
      }
    }
    return parts.join('\n');
  }

  /** Ekstrak teks + token [IMG:rId] dari fragmen XML (paragraf/sel). */
  private extractText(frag: string, usedRelIds: Set<string>): string {
    let out = '';
    // Pecah blok rumus Word (OMML) dari teks biasa — <m:oMath>/<m:oMathPara>
    // dikonversi jadi LaTeX ($...$ inline / $$...$$ block) agar dirender
    // MathContent di web. Sisanya diproses sebagai <w:t>/gambar seperti biasa.
    for (const part of this.splitMathBlocks(frag)) {
      if (part.math) {
        const tex = this.ommlToLatex(part.xml);
        if (tex) out += part.block ? ` $$${tex}$$ ` : ` $${tex}$ `;
        continue;
      }
      // Iterasi per <w:r> agar run berformat superscript/subscript
      // (<w:vertAlign>) ikut dikonversi jadi $^{..}$/$_{..}$ — Word sering
      // menyimpan pangkat/kuadrat sebagai format run, bukan rumus OMML.
      const re =
        /<w:r\b[^>]*>[\s\S]*?<\/w:r>|<a:blip[^>]*r:(?:embed|link)="(rId\d+)"[^>]*\/?>|<v:imagedata[^>]*r:id="(rId\d+)"[^>]*\/?>/g;
      let m: RegExpExecArray | null;
      let inMath = false;
      const closeMath = () => {
        if (inMath) {
          out += '$';
          inMath = false;
        }
      };
      // Stack tag format HTML yang sedang terbuka (urutan kanonik b,i,u) —
      // run Word ber-format <w:b>/<w:i>/<w:u> dibawa jadi <b>/<i>/<u> supaya
      // penekanan dari dokumen tidak hilang saat import.
      const openTags: string[] = [];
      const setFormat = (want: Set<string>) => {
        const target = ['b', 'i', 'u'].filter((t) => want.has(t));
        let common = 0;
        while (
          common < openTags.length &&
          common < target.length &&
          openTags[common] === target[common]
        )
          common++;
        while (openTags.length > common) out += `</${openTags.pop()}>`;
        for (let i = common; i < target.length; i++) {
          out += `<${target[i]}>`;
          openTags.push(target[i]);
        }
      };
      while ((m = re.exec(part.xml))) {
        const tok = m[0];
        if (tok.startsWith('<a:') || tok.startsWith('<v:')) {
          const relId = m[1] ?? m[2];
          setFormat(new Set());
          closeMath();
          if (relId) {
            out += ` [IMG:${relId}] `;
            usedRelIds.add(relId);
          }
          continue;
        }
        // <w:r> — gabung semua <w:t> di dalamnya.
        let text = '';
        const tRe = /<w:t[^>]*>([\s\S]*?)<\/w:t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(tok))) text += unescapeXml(tm[1]);
        const imgM = tok.match(/r:(?:embed|link)="(rId\d+)"|r:id="(rId\d+)"/);
        if (imgM) {
          setFormat(new Set());
          closeMath();
          const relId = imgM[1] ?? imgM[2];
          if (relId) {
            out += ` [IMG:${relId}] `;
            usedRelIds.add(relId);
          }
        }
        if (!text) continue;
        const va = tok.match(/<w:vertAlign[^>]*w:val="(superscript|subscript)"/);
        if (va) {
          setFormat(new Set());
          if (!inMath) {
            out += '$';
            inMath = true;
          }
          out += va[1] === 'superscript' ? `^{${text}}` : `_{${text}}`;
        } else {
          closeMath();
          // Deteksi format run — <w:b/> / <w:i/> / <w:u> di properties.
          // Nilai w:val="false"/"0"/"none" berarti format dimatikan eksplisit.
          const want = new Set<string>();
          if (/<w:b\s*\/>|<w:b\s[^>]*w:val="(1|true|on)"/.test(tok)) want.add('b');
          if (/<w:i\s*\/>|<w:i\s[^>]*w:val="(1|true|on)"/.test(tok)) want.add('i');
          if (/<w:u\s+w:val="(?!none|0|false)[^"]+"/.test(tok) || /<w:u\s*\/>/.test(tok)) want.add('u');
          setFormat(want);
          // Teks lolos HTML-escape supaya '<'/'&' asli dokumen tidak
          // disalahartikan markup saat dirender sebagai HTML subset.
          out += text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        }
      }
      setFormat(new Set());
      closeMath();
    }
    return out.replace(/\s{2,}/g, ' ').trim();
  }

  /** Pecah fragmen jadi segmen teks-biasa vs blok <m:oMath>/<m:oMathPara>
   *  (depth-aware — oMathPara bisa membungkus banyak oMath). */
  private splitMathBlocks(
    frag: string,
  ): { xml: string; math: boolean; block: boolean }[] {
    const parts: { xml: string; math: boolean; block: boolean }[] = [];
    const re = /<m:(oMathPara|oMath)\b[^>]*>/g;
    let m: RegExpExecArray | null;
    let last = 0;
    while ((m = re.exec(frag))) {
      const tag = m[1];
      const close = `</m:${tag}>`;
      let depth = 1;
      let j = re.lastIndex;
      while (depth > 0 && j < frag.length) {
        const nc = frag.indexOf(close, j);
        if (nc < 0) {
          j = frag.length;
          break;
        }
        const no = this.findMathOpen(frag, tag, j);
        if (no >= 0 && no < nc) {
          depth++;
          j = no + `<m:${tag}`.length;
        } else {
          depth--;
          j = nc + close.length;
        }
      }
      if (m.index > last)
        parts.push({ xml: frag.slice(last, m.index), math: false, block: false });
      parts.push({
        xml: frag.slice(m.index, j),
        math: true,
        block: tag === 'oMathPara',
      });
      last = j;
      re.lastIndex = j;
    }
    if (last < frag.length)
      parts.push({ xml: frag.slice(last), math: false, block: false });
    return parts;
  }

  /** Elemen <m:...> top-level di dalam fragmen OMML (depth-aware). */
  private topNodes(
    xml: string,
  ): { tag: string; attrs: string; inner: string | null }[] {
    const nodes: { tag: string; attrs: string; inner: string | null }[] = [];
    let i = 0;
    const n = xml.length;
    while (i < n) {
      const lt = xml.indexOf('<m:', i);
      if (lt < 0) break;
      const gt = xml.indexOf('>', lt);
      if (gt < 0) break;
      const head = xml.slice(lt, gt + 1);
      const mm = head.match(/^<m:([A-Za-z0-9]+)\b([^>]*?)(\/)?>$/);
      if (!mm) {
        i = gt + 1;
        continue;
      }
      const tag = mm[1];
      const attrs = mm[2] ?? '';
      if (mm[3] === '/') {
        nodes.push({ tag, attrs, inner: null });
        i = gt + 1;
        continue;
      }
      let depth = 1;
      let j = gt + 1;
      const closeStr = `</m:${tag}>`;
      while (depth > 0 && j < n) {
        const nc = xml.indexOf(closeStr, j);
        if (nc < 0) {
          j = n;
          break;
        }
        const no = this.findMathOpen(xml, tag, j);
        if (no >= 0 && no < nc) {
          const og = xml.indexOf('>', no);
          if (og >= 0 && xml.slice(no, og + 1).endsWith('/>')) {
            j = og + 1;
            continue;
          }
          depth++;
          j = og >= 0 ? og + 1 : no + `<m:${tag}`.length;
        } else {
          depth--;
          j = nc + closeStr.length;
        }
      }
      const innerEnd = xml.lastIndexOf(closeStr, Math.max(gt, j - 1));
      nodes.push({
        tag,
        attrs,
        inner: innerEnd > gt ? xml.slice(gt + 1, innerEnd) : '',
      });
      i = j;
    }
    return nodes;
  }

  /** Posisi tag buka `<m:tag>` berikutnya dengan batas nama yang ketat —
   *  `<m:d` tidak boleh mencocokkan `<m:den`/`<m:deg`/`<m:dPr`. */
  private findMathOpen(xml: string, tag: string, from: number): number {
    const needle = `<m:${tag}`;
    let p = xml.indexOf(needle, from);
    while (p >= 0) {
      const c = xml.charAt(p + needle.length);
      if (c === '>' || c === '/' || c === ' ' || c === '\t' || c === '\n' || c === '\r')
        return p;
      p = xml.indexOf(needle, p + needle.length);
    }
    return -1;
  }

  /** Inner XML elemen <m:name> pertama di dalam fragmen. */
  private childInner(xml: string, name: string): string {
    return this.topNodes(xml).find((x) => x.tag === name)?.inner ?? '';
  }

  /** OMML → LaTeX (subset struktur yang umum dipakai soal sekolah). */
  private ommlToLatex(xml: string): string {
    return this.topNodes(xml)
      .map((n) => this.ommlNode(n.tag, n.attrs, n.inner ?? ''))
      .join('')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  private ommlNode(tag: string, attrs: string, inner: string): string {
    switch (tag) {
      case 'oMath':
      case 'oMathPara':
      case 'e':
      case 'num':
      case 'den':
      case 'sub':
      case 'sup':
      case 'deg':
      case 'lim':
      case 'fName':
        return this.ommlToLatex(inner);
      case 't':
        return unescapeXml(inner.replace(/<[^>]*>/g, ''));
      case 'r': {
        const parts: string[] = [];
        for (const n of this.topNodes(inner)) {
          if (n.tag === 't') parts.push(unescapeXml((n.inner ?? '').replace(/<[^>]*>/g, '')));
          else if (!n.tag.endsWith('Pr')) parts.push(this.ommlNode(n.tag, n.attrs, n.inner ?? ''));
        }
        return parts.join('');
      }
      case 'f':
        return `\\frac{${this.ommlToLatex(this.childInner(inner, 'num'))}}{${this.ommlToLatex(this.childInner(inner, 'den'))}}`;
      case 'sSup': {
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        const s = this.ommlToLatex(this.childInner(inner, 'sup'));
        return `${e}^{${s}}`;
      }
      case 'sSub': {
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        const s = this.ommlToLatex(this.childInner(inner, 'sub'));
        return `${e}_{${s}}`;
      }
      case 'sSubSup': {
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        const sb = this.ommlToLatex(this.childInner(inner, 'sub'));
        const sp = this.ommlToLatex(this.childInner(inner, 'sup'));
        return `${e}_{${sb}}^{${sp}}`;
      }
      case 'rad': {
        const deg = this.ommlToLatex(this.childInner(inner, 'deg'));
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        return deg ? `\\sqrt[${deg}]{${e}}` : `\\sqrt{${e}}`;
      }
      case 'd': {
        const beg = inner.match(/m:begChr[^>]*?m:val="([^"]*)"/)?.[1] ?? '(';
        const end = inner.match(/m:endChr[^>]*?m:val="([^"]*)"/)?.[1] ?? ')';
        const parts = this.topNodes(inner)
          .filter((n) => n.tag === 'e')
          .map((n) => this.ommlToLatex(n.inner ?? ''))
          .join(',');
        return `\\left${texDelim(beg)}${parts}\\right${texDelim(end)}`;
      }
      case 'nary': {
        const chr = inner.match(/m:chr[^>]*?m:val="([^"]*)"/)?.[1] ?? '∑';
        const op =
          chr === '∑' ? '\\sum' : chr === '∏' ? '\\prod' : chr === '∫' ? '\\int' : chr;
        const sb = this.ommlToLatex(this.childInner(inner, 'sub'));
        const sp = this.ommlToLatex(this.childInner(inner, 'sup'));
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        return `${op}${sb ? `_{${sb}}` : ''}${sp ? `^{${sp}}` : ''} ${e}`;
      }
      case 'func': {
        const f = this.ommlToLatex(this.childInner(inner, 'fName'));
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        return `\\${f.replace(/[^a-zA-Z]/g, '') || 'mathrm'}\\left(${e}\\right)`;
      }
      case 'limLow': {
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        const l = this.ommlToLatex(this.childInner(inner, 'lim'));
        return `${e}_{${l}}`;
      }
      case 'limUpp': {
        const e = this.ommlToLatex(this.childInner(inner, 'e'));
        const l = this.ommlToLatex(this.childInner(inner, 'lim'));
        return `${e}^{${l}}`;
      }
      case 'bar':
        return `\\overline{${this.ommlToLatex(this.childInner(inner, 'e'))}}`;
      case 'acc':
      case 'groupChr':
        return this.ommlToLatex(this.childInner(inner, 'e'));
      case 'eqArr':
        return this.topNodes(inner)
          .filter((n) => n.tag === 'e')
          .map((n) => this.ommlToLatex(n.inner ?? ''))
          .join(' \\\\ ');
      case 'm':
        return `\\begin{matrix}${this.topNodes(inner)
          .filter((n) => n.tag === 'mr')
          .map((n) => this.ommlToLatex(n.inner ?? ''))
          .join(' \\\\ ')}\\end{matrix}`;
      case 'mr':
        return this.topNodes(inner)
          .filter((n) => n.tag === 'e')
          .map((n) => this.ommlToLatex(n.inner ?? ''))
          .join(' & ');
      case 'phant':
        return '';
      default:
        return tag.endsWith('Pr') ? '' : this.ommlToLatex(inner);
    }
  }

  /** Parser isi <w:tbl>: mode grid (header No|Tipe|Soal|Opsi…|Kunci|…) atau
   *  mode per-tabel (kolom 1 = label field, kolom 2 = nilai). */
  private parseTable(
    tblXml: string,
    usedRelIds: Set<string>,
    baseNo: number,
  ): ParsedRow[] {
    // Split baris/sel secara depth-aware — <w:tr> dan <w:tc> milik <w:tbl>
    // bersarang di dalam sel tidak ikut terhitung sebagai baris/sel tabel ini.
    const tblInner = this.unwrapTag(tblXml, 'tbl');
    const tableRows: string[][] = [];
    for (const trFrag of this.splitTopLevel(tblInner, 'tr')) {
      const trInner = this.unwrapTag(trFrag, 'tr');
      const cells = this.splitTopLevel(trInner, 'tc').map((tc) =>
        this.cellText(tc, usedRelIds),
      );
      if (cells.some((c) => c.trim())) tableRows.push(cells);
    }
    if (!tableRows.length) return [];

    // Deteksi header: minimal 2 sel cocok keyword kolom.
    const HEAD_KEYS = new Set([
      'no', 'nomor', 'tipe', 'type', 'soal', 'pertanyaan', 'isi soal',
      'kunci', 'jawaban', 'poin', 'kesulitan', 'pembahasan', 'solusi', 'gambar',
    ]);
    const isHeader = (c: string) => {
      const p = this.plainText(c).toLowerCase();
      return HEAD_KEYS.has(p) || /^opsi\s*[a-e]$/.test(p);
    };
    const headerHits = tableRows[0].filter(isHeader).length;
    return headerHits >= 2
      ? this.parseTableGrid(tableRows, baseNo)
      : this.parseTableBlock(tableRows, baseNo);
  }

  /** Tabel grid — baris 1 header seperti template Excel. */
  private parseTableGrid(tableRows: string[][], baseNo: number): ParsedRow[] {
    const colOf = (c: string): { key?: string; optIdx?: number } => {
      const h = this.plainText(c).toLowerCase();
      const optM = h.match(/^opsi\s*([a-e])$/) ?? h.match(/^([a-e])$/);
      if (optM) return { optIdx: OPTION_LETTERS.indexOf(optM[1].toUpperCase()) };
      if (/^(no|nomor)$/.test(h)) return { key: 'no' };
      if (/^(tipe|type)$/.test(h)) return { key: 'type' };
      if (/^(soal|pertanyaan|isi soal)$/.test(h)) return { key: 'content' };
      if (/^(kunci|jawaban)$/.test(h)) return { key: 'kunci' };
      if (/^poin/.test(h)) return { key: 'points' };
      if (/^(kesulitan|difficulty)/.test(h)) return { key: 'difficulty' };
      if (/^(pembahasan|solusi)/.test(h)) return { key: 'explanation' };
      if (/^(bacaan|stimulus|wacana|teks)$/.test(h)) return { key: 'stimulus' };
      if (/^(gambar|image|foto)$/.test(h)) return { key: 'image' };
      return {};
    };
    const cols = tableRows[0].map(colOf);
    const typeIdx0 = cols.findIndex((c) => c?.key === 'type');
    const noIdx0 = cols.findIndex((c) => c?.key === 'no');
    const stimIdx0 = cols.findIndex(
      (c) => c?.key === 'stimulus' || c?.key === 'content',
    );
    // Pass 1 — bacaan bernama (nama di kolom No).
    const namedStimuli = new Map<string, string>();
    for (const cells of tableRows.slice(1)) {
      if (
        typeIdx0 >= 0 &&
        /^(bacaan|stimulus|wacana)$/i.test(this.plainText(cells[typeIdx0] ?? ''))
      ) {
        const name = this.plainText(noIdx0 >= 0 ? cells[noIdx0] ?? '' : '');
        const text = (stimIdx0 >= 0 ? cells[stimIdx0] ?? '' : '').trim();
        if (name && text) namedStimuli.set(name, text);
      }
    }
    const rows: ParsedRow[] = [];
    let currentStimulus = '';
    for (const cells of tableRows.slice(1)) {
      // Baris marker Tipe=BACAAN — bernama masuk map; tanpa nama positional.
      if (
        typeIdx0 >= 0 &&
        /^(bacaan|stimulus|wacana)$/i.test(this.plainText(cells[typeIdx0] ?? ''))
      ) {
        const name = this.plainText(noIdx0 >= 0 ? cells[noIdx0] ?? '' : '');
        if (!name)
          currentStimulus = (stimIdx0 >= 0 ? cells[stimIdx0] ?? '' : '').trim();
        continue;
      }
      const row = this.newParsedRow(baseNo + rows.length + 1);
      row.stimulus = currentStimulus;
      cells.forEach((cell, i) => {
        const c = cols[i];
        if (!c) return;
        if (c.optIdx !== undefined && c.optIdx >= 0) {
          row.options[c.optIdx] = this.stripImgTokens(cell, this.optImages(row, c.optIdx));
        } else if (c.key === 'no') row.no = Number(this.plainText(cell)) || row.no;
        else if (c.key === 'type') row.type = this.plainText(cell) || undefined;
        else if (c.key === 'content')
          row.content = this.stripImgTokens(cell, row.contentImages);
        else if (c.key === 'kunci') row.kunci = this.plainText(cell);
        else if (c.key === 'points') row.points = Number(this.plainText(cell)) || undefined;
        else if (c.key === 'difficulty') row.difficulty = this.plainText(cell) || undefined;
        else if (c.key === 'explanation')
          row.explanation = this.stripImgTokens(cell, row.explanationImages);
        else if (c.key === 'stimulus' && cell.trim()) {
          const v = cell.trim();
          const hit = namedStimuli.get(this.plainText(v));
          // Nilai pendek bergaya nama (mis. "B2") yang tidak terdefinisi
          // kemungkinan salah ketik referensi — tetap simpan apa adanya tapi
          // beri peringatan supaya mudah dilacak.
          if (!hit && namedStimuli.size > 0 && /^[A-Za-z]{1,3}\d{1,3}$/.test(this.plainText(v)))
            row.warnings.push(
              `Bacaan "${v}" tidak ada definisinya — dipakai sebagai teks langsung.`,
            );
          row.stimulus = hit ?? v;
        }
        else if (c.key === 'image')
          this.stripImgTokens(cell, row.contentImages);
      });
      if (row.content || row.kunci || row.options.some(Boolean)) {
        this.compactOptions(row);
        rows.push(row);
      }
    }
    return rows;
  }

  /** Tabel blok — satu tabel = satu soal; kolom 1 label, kolom 2+ nilai. */
  private parseTableBlock(tableRows: string[][], baseNo: number): ParsedRow[] {
    const row = this.newParsedRow(baseNo + 1);
    let hasField = false;
    for (const cells of tableRows) {
      const label = cells[0]?.trim() ?? '';
      const val = cells.slice(1).join('\n').trim();
      // Label dinilai dari teks polosnya — label bold ("<b>Soal</b>") harus
      // tetap dikenali; nilai di kolom berikutnya tetap mempertahankan format.
      const k = this.plainText(label).toLowerCase();
      if (/^(soal|pertanyaan|isi soal)$/.test(k)) {
        row.content = this.stripImgTokens(val, row.contentImages);
        hasField = true;
      } else if (/^(no|nomor)$/.test(k) || /^soal\s*\d+$/.test(k)) {
        const n = Number(val.replace(/\D/g, '')) || Number(label.replace(/\D/g, ''));
        if (n) row.no = n;
        hasField = true;
      } else if (/^(tipe|type)$/.test(k)) {
        row.type = this.plainText(val) || undefined;
        hasField = true;
      } else if (/^(opsi\s*)?([a-e])\.?$/i.test(k)) {
        const idx = OPTION_LETTERS.indexOf(k.replace(/^opsi\s*/i, '').replace(/\.$/, '').toUpperCase());
        if (idx >= 0) {
          row.options[idx] = this.stripImgTokens(val, this.optImages(row, idx));
          hasField = true;
        }
      } else if (/^(kunci|jawaban)$/.test(k)) {
        row.kunci = this.plainText(val);
        hasField = true;
      } else if (/^poin/.test(k)) {
        row.points = Number(this.plainText(val)) || undefined;
        hasField = true;
      } else if (/^(kesulitan|difficulty)/.test(k)) {
        row.difficulty = this.plainText(val) || undefined;
        hasField = true;
      } else if (/^(pembahasan|solusi)/.test(k)) {
        row.explanation = this.stripImgTokens(val, row.explanationImages);
        hasField = true;
      } else if (/^(gambar|image|foto)$/.test(k)) {
        this.stripImgTokens(val, row.contentImages);
        hasField = true;
      } else if (label && val) {
        // Baris tanpa label jelas → gabungkan ke isi soal.
        row.content = `${row.content ? `${row.content}\n` : ''}${label}\n${this.stripImgTokens(val, row.contentImages)}`;
      } else if (!label && val) {
        row.content = `${row.content ? `${row.content}\n` : ''}${this.stripImgTokens(val, row.contentImages)}`;
      }
    }
    // Guard defensif: tabel multi-kolom yang TIDAK satu pun labelnya dikenali
    // hampir pasti grid template yang gagal terdeteksi — menghasilkan soal
    // bogus berisi rangkaian header (kasus produksi: content "<b>No</b>
    // <b>Tipe</b> ..."). Lebih baik tidak menghasilkan apa pun + log jelas
    // daripada satu soal sampah yang menyeret seluruh isi tabel.
    if (!hasField && row.content && tableRows.some((r) => r.length >= 3)) {
      console.warn(
        '[QuestionsImport] Tabel tidak dikenali sebagai grid maupun blok — ' +
          `${tableRows.length} baris x ${tableRows[0]?.length ?? 0} kolom dilewati. ` +
          'Periksa header tabel di file sumber.',
      );
      return [];
    }
    return hasField || row.content ? [row] : [];
  }

  /**
   * Buang slot opsi kosong dan rapikan indeks gambar opsi ke posisi padat.
   * Slot yang hanya berisi gambar (opsi bergambar, mis. opsi tabel/gambar
   * di Word) tetap dipertahankan — kontennya kosong tapi imageUrl-nya ada.
   */
  private compactOptions(r: ParsedRow) {
    const sparse = r.options;
    const denseOptions: string[] = [];
    const denseImages: Record<number, string[]> = {};
    for (let i = 0; i < sparse.length; i++) {
      const v = sparse[i];
      const hasImg = (r.optionImages[i]?.length ?? 0) > 0;
      if (v === undefined || v === '' || v === null) {
        if (!hasImg) continue;
        denseOptions.push('');
      } else {
        denseOptions.push(v);
      }
      const di = denseOptions.length - 1;
      if (hasImg) denseImages[di] = r.optionImages[i];
    }
    r.options = denseOptions;
    r.optionImages = denseImages;
  }

  private newParsedRow(no: number): ParsedRow {
    return {
      no,
      stimulus: '',
      content: '',
      options: [],
      kunci: '',
      contentImages: [],
      optionImages: {},
      explanationImages: [],
      warnings: [],
    };
  }

  /** Array penampung relId gambar untuk opsi ke-idx (lazy init). */
  private optImages(row: ParsedRow, idx: number): string[] {
    return (row.optionImages[idx] ??= []);
  }

  /** Pisahkan token [IMG:rId] dari teks — relIds dikumpulkan per field. */
  private stripImgTokens(
    text: string,
    target: string[],
    _optIdx?: number,
  ): string {
    const re = /\[IMG:(rId\d+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) target.push(m[1]);
    return text.replace(re, ' ').replace(/\s{2,}/g, ' ').trim();
  }

  /** Parser format teks: blok dimulai "SOAL n", field "Tipe:", "Kunci:", dst. */
  private parseLines(lines: string[], baseNo: number): ParsedRow[] {
    const rows: ParsedRow[] = [];
    let cur: ParsedRow | null = null;
    let pendingStimulus = '';
    const namedStimuli = new Map<string, string>();
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      // Deteksi struktural memakai teks polos (label bold harus tetap dikenali);
      // nilai konten diekstrak dari baris mentah supaya formatting utuh.
      const plain = this.plainText(line);
      // Definisi bacaan bernama: "BACAAN B1: teks..." — di luar blok soal.
      const kvLine = this.splitKeyValueRich(line);
      if (
        !cur &&
        kvLine &&
        /^(BACAAN|STIMULUS|WACANA)\s+\S+$/.test(kvLine.key)
      ) {
        const name = kvLine.key.split(/\s+/)[1];
        namedStimuli.set(name, kvLine.valueRaw.trim());
        continue;
      }
      // Bacaan positional tanpa nama (kompat file lama).
      if (
        !cur &&
        kvLine &&
        /^(BACAAN|STIMULUS|WACANA)$/.test(kvLine.key)
      ) {
        pendingStimulus = kvLine.valueRaw.trim();
        continue;
      }
      if (/^SOAL\s+\d+/i.test(plain)) {
        if (cur) rows.push(cur);
        cur = this.newParsedRow(
          Number(plain.match(/\d+/)?.[0] ?? baseNo + rows.length + 1),
        );
        cur.stimulus = pendingStimulus;
        continue;
      }
      if (!cur) continue; // abaikan header/petunjuk sebelum SOAL pertama
      if (kvLine) {
        const key = kvLine.key;
        const rich = kvLine.valueRaw;
        const valPlain = this.plainText(rich);
        if (key === 'TIPE' || key === 'TYPE') cur.type = valPlain;
        else if (key === 'KUNCI' || key === 'JAWABAN') cur.kunci = valPlain;
        else if (key === 'POIN' || key === 'POINTS') cur.points = Number(valPlain) || undefined;
        else if (key === 'KESULITAN') cur.difficulty = valPlain;
        else if (key === 'PEMBAHASAN')
          cur.explanation = this.stripImgTokens(rich, cur.explanationImages);
        else if (key === 'BACAAN' || key === 'STIMULUS' || key === 'WACANA')
          cur.stimulus = namedStimuli.get(valPlain) ?? rich;
        else if (key === 'SOAL') cur.content = this.stripImgTokens(rich, cur.contentImages);
        else cur.content = cur.content ? `${cur.content}\n${this.stripImgTokens(line, cur.contentImages)}` : this.stripImgTokens(line, cur.contentImages);
        continue;
      }
      const opt = this.splitOptionRich(line);
      if (opt) {
        cur.options[opt.idx] = this.stripImgTokens(opt.valueRaw, this.optImages(cur, opt.idx));
        continue;
      }
      // Baris lanjutan isi soal.
      const stripped = this.stripImgTokens(line, cur.contentImages);
      cur.content = cur.content ? `${cur.content}\n${stripped}` : stripped;
    }
    if (cur) rows.push(cur);
    // Rapikan opsi sparse → padat; optionImages ikut di-remap ke indeks padat.
    for (const r of rows) this.compactOptions(r);
    return rows;
  }

  private async parseXlsx(buffer: Buffer): Promise<ParsedRow[]> {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    } catch {
      throw new BadRequestException(
        'File Excel tidak terbaca — gunakan template .xlsx yang disediakan.',
      );
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestException('Workbook tidak punya sheet.');
    const rows: ParsedRow[] = [];
    // Bacaan bernama (kolom No di baris BACAAN) → dipilih lewat kolom Bacaan.
    const namedStimuli = new Map<string, string>();
    ws.eachRow((row, rowNum) => {
      if (rowNum === 1) return;
      const t2 = String(row.getCell(2).value ?? '').trim();
      if (!/^(bacaan|stimulus|wacana)$/i.test(t2)) return;
      const name = String(row.getCell(1).value ?? '').trim();
      const text = String(
        row.getCell(13).value ?? row.getCell(3).value ?? '',
      ).trim();
      if (name && text) namedStimuli.set(name, text);
    });
    // Bacaan positional (marker tanpa nama) — kompat file lama.
    let currentStimulus = '';
    ws.eachRow((row, rowNum) => {
      if (rowNum === 1) return; // header
      const cell = (i: number) => {
        const v = row.getCell(i).value;
        if (v === null || v === undefined) return '';
        if (typeof v === 'object' && 'richText' in (v as object))
          return (v as ExcelJS.CellRichTextValue).richText
            .map((r) => r.text)
            .join('');
        if (v instanceof Date) return v.toISOString();
        return String(v).trim();
      };
      const no = Number(cell(1)) || rowNum - 1;
      const stimulus = cell(13);
      const content = cell(3);
      const kunci = cell(9);
      // Baris marker Tipe=BACAAN — bernama masuk map (dipilih per soal),
      // tanpa nama tetap positional untuk kompatibilitas file lama.
      if (/^(bacaan|stimulus|wacana)$/i.test(cell(2))) {
        if (!cell(1).trim()) currentStimulus = (stimulus || content).trim();
        return;
      }
      if (!content && !kunci) return; // baris kosong
      const r = this.newParsedRow(no);
      r.type = cell(2) || undefined;
      // Kolom Bacaan: nama marker → teksnya; teks langsung dipakai apa adanya;
      // kosong → warisi marker positional (bila ada).
      r.stimulus =
        namedStimuli.get(stimulus) ??
        (stimulus || currentStimulus);
      r.content = content;
      r.options = [cell(4), cell(5), cell(6), cell(7), cell(8)].filter(Boolean);
      r.kunci = kunci;
      r.points = cell(10) ? Number(cell(10)) || undefined : undefined;
      r.difficulty = cell(11) || undefined;
      r.explanation = cell(12) || undefined;
      rows.push(r);
    });
    return rows;
  }

  // ---------- VALIDASI → DTO ----------

  private toDto(row: ParsedRow): { dto?: CreateQuestionDto; errors: string[] } {
    const errors: string[] = [];
    const content = row.content.trim();
    if (!content) errors.push('Isi soal kosong.');

    // Kunci bisa berbentuk "B", "A,C", "Benar/Salah", atau teks isian.
    const kunciLetters = row.kunci
      .toUpperCase()
      .split(/[,\s/]+/)
      .filter((k) => OPTION_LETTERS.includes(k));

    let type: QuestionType | undefined = row.type
      ? TYPE_ALIASES[row.type.toUpperCase().trim()]
      : undefined;
    if (row.type && !type) errors.push(`Tipe "${row.type}" tidak dikenal (PG/PGK/BS/ISIAN/ESSAY).`);
    if (!type) {
      if (row.options.length > 0)
        type = kunciLetters.length > 1 ? 'MULTIPLE_CHOICE' : 'SINGLE_CHOICE';
      else if (/^(benar|salah|true|false|b|s)$/i.test(row.kunci.trim()))
        type = 'TRUE_FALSE';
      else if (row.kunci.trim()) type = 'SHORT_ANSWER';
      else type = 'ESSAY';
    }

    const dto: CreateQuestionDto = {
      type,
      content,
      options: [],
    };

    if (type === 'SINGLE_CHOICE' || type === 'MULTIPLE_CHOICE') {
      if (row.options.length < 2)
        errors.push('Soal pilihan ganda minimal punya 2 opsi (A–E).');
      if (!kunciLetters.length)
        errors.push('Kunci jawaban wajib diisi (huruf opsi, mis. B atau A,C).');
      dto.options = row.options.map((o, i) => ({
        content: o,
        isCorrect: kunciLetters.includes(OPTION_LETTERS[i]),
        sortOrder: i,
      }));
    } else if (type === 'TRUE_FALSE' || type === 'TRUE_FALSE_COMPLEX') {
      // Kunci multi-pernyataan "BENAR, SALAH, ..." → BS kompleks (BSK):
      // tiap opsi = satu pernyataan, isCorrect = pernyataan itu Benar.
      // Siswa menjawab B/S per pernyataan; dinilai per-pernyataan.
      const parts = row.kunci
        .split(/[,;|]+/)
        .map((p) => p.trim())
        .filter(Boolean);
      if (type === 'TRUE_FALSE_COMPLEX' || parts.length >= 2) {
        const marks = parts.map((p) => {
          const k = p.toLowerCase();
          if (['benar', 'true', 'b'].includes(k)) return true;
          if (['salah', 'false', 's'].includes(k)) return false;
          return null;
        });
        if (
          marks.includes(null) ||
          marks.length !== row.options.length ||
          row.options.length < 2
        ) {
          errors.push(
            'BSK butuh ≥2 pernyataan di Opsi A..E dan kunci "Benar"/"Salah" dipisah koma sejumlah pernyataan.',
          );
        } else {
          type = 'TRUE_FALSE_COMPLEX';
          dto.type = type;
          dto.options = row.options.map((o, i) => ({
            content: o,
            isCorrect: marks[i] === true,
            sortOrder: i,
          }));
        }
      } else {
        const k = row.kunci.trim().toLowerCase();
        const benar = ['benar', 'true', 'b'].includes(k);
        const salah = ['salah', 'false', 's'].includes(k);
        if (!benar && !salah)
          errors.push('Kunci soal Benar/Salah harus berisi "Benar" atau "Salah".');
        dto.options = [
          { content: 'Benar', isCorrect: benar, sortOrder: 0 },
          { content: 'Salah', isCorrect: salah, sortOrder: 1 },
        ];
      }
    } else if (type === 'SHORT_ANSWER') {
      if (!row.kunci.trim())
        errors.push('Kunci jawaban isian singkat wajib diisi.');
      else dto.answerKey = row.kunci.trim();
    } else if (type === 'ESSAY') {
      // Kunci essay opsional — terisi = auto-grading (numerik persis/teks
      // mirip), kosong = menunggu penilaian manual tutor.
      if (row.kunci.trim()) dto.answerKey = row.kunci.trim();
    }

    if (row.points !== undefined) {
      if (!Number.isFinite(row.points) || row.points <= 0)
        errors.push('Poin harus angka positif.');
      else dto.points = row.points;
    }
    if (row.difficulty) {
      const d = row.difficulty.toUpperCase().trim();
      if (!DIFFICULTIES.has(d))
        errors.push(`Kesulitan "${row.difficulty}" tidak dikenal (EASY/MEDIUM/HARD).`);
      else dto.difficulty = d;
    }
    if (row.explanation) dto.explanation = row.explanation.trim();
    if (row.stimulus?.trim()) dto.stimulus = row.stimulus.trim();

    return { dto: errors.length ? undefined : dto, errors };
  }

  /**
   * Upload gambar yang diekstrak dari docx (relId → buffer di imageIndex)
   * ke pustaka media, lalu tempel URL-nya ke dto soal/opsi/pembahasan.
   * Gambar berlebih (>1 per field) ditandai sebagai warning.
   */
  private async attachImages(
    row: ParsedRow,
    dto: CreateQuestionDto,
    actorId: string,
    results: ImportRowResult[],
  ) {
    const notes: string[] = [];
    const upload = async (relId: string) => {
      const img = this.imageIndex.get(relId);
      if (!img) {
        notes.push('Ada gambar berformat tidak didukung (emf/wmf/tiff) — dilewati.');
        return null;
      }
      const asset = await this.media.saveBuffer(img.buffer, {
        mime: img.mime,
        originalName: `import-soal-${img.name}`,
        uploadedById: actorId,
        category: 'ACADEMIC',
      });
      return asset.url;
    };

    if (row.contentImages.length) {
      dto.imageUrl = (await upload(row.contentImages[0])) ?? dto.imageUrl;
      if (row.contentImages.length > 1)
        notes.push(`Gambar ke-${row.contentImages.length} di soal dilewati — 1 gambar per soal.`);
    }
    if (row.explanationImages.length) {
      dto.explanationImageUrl =
        (await upload(row.explanationImages[0])) ?? dto.explanationImageUrl;
      if (row.explanationImages.length > 1)
        notes.push('Gambar ke-2+ di pembahasan dilewati — 1 gambar per pembahasan.');
    }
    for (const [idxStr, relIds] of Object.entries(row.optionImages)) {
      const idx = Number(idxStr);
      const opt = dto.options?.[idx];
      if (!opt) continue;
      opt.imageUrl = (await upload(relIds[0])) ?? opt.imageUrl;
      if (relIds.length > 1)
        notes.push(`Gambar ke-2+ di opsi ${OPTION_LETTERS[idx] ?? idx + 1} dilewati.`);
    }
    if (notes.length) {
      const res = results.find((r) => r.no === row.no);
      res?.errors.push(...notes);
    }
  }

  // ---------- IMPORT ----------

  async importFile(
    actor: AuthenticatedUser,
    file:
      | { buffer: Buffer; mimetype: string; originalname: string; size: number }
      | undefined,
    refs: {
      programId?: string;
      levelId?: string;
      subjectId?: string;
      category?: string;
      dryRun?: boolean;
    },
  ): Promise<ImportResult> {
    if (!file?.buffer?.length)
      throw new BadRequestException('File soal wajib diupload.');

    // Tujuan wajib: jenjang + mapel + tipe — soal tak boleh masuk tanpa kategori.
    if (!refs.levelId)
      throw new BadRequestException('Pilih jenjang/kelas tujuan import.');
    if (!refs.subjectId)
      throw new BadRequestException('Pilih mapel tujuan import.');
    if (!refs.category)
      throw new BadRequestException('Pilih tipe/kategori soal.');

    const [level, subject] = await Promise.all([
      this.prisma.level.findUnique({ where: { id: refs.levelId } }),
      this.prisma.subject.findUnique({ where: { id: refs.subjectId } }),
    ]);
    if (!level) throw new BadRequestException('Jenjang/kelas tidak ditemukan.');
    if (!subject) throw new BadRequestException('Mapel tidak ditemukan.');
    if (refs.programId) {
      const program = await this.prisma.program.findUnique({
        where: { id: refs.programId },
      });
      if (!program) throw new BadRequestException('Program tidak ditemukan.');
    }
    await this.contentCategories.assertUsable(refs.category);

    // Tutor hanya boleh import ke jenjang/mapel/program yang dia ampu.
    const scope = await this.tutorScope.for(actor);
    if (scope) {
      const inScope =
        (refs.programId && scope.programIds.includes(refs.programId)) ||
        scope.levelIds.includes(refs.levelId) ||
        scope.subjectIds.includes(refs.subjectId);
      if (!inScope)
        throw new ForbiddenException(
          'Tujuan import di luar jenjang/mapel yang Anda ampu.',
        );
    }

    const name = file.originalname.toLowerCase();
    let rows: ParsedRow[];
    if (name.endsWith('.docx')) {
      const parsed = await this.parseDocx(file.buffer);
      rows = parsed.rows;
    } else if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
      rows = await this.parseXlsx(file.buffer);
    } else {
      throw new BadRequestException(
        'Format file harus .docx atau .xlsx — gunakan template yang disediakan.',
      );
    }

    if (!rows.length)
      throw new BadRequestException(
        'Tidak ada soal yang terbaca dari file — cek format template.',
      );

    const imgCount = (r: ParsedRow) =>
      r.contentImages.length +
      r.explanationImages.length +
      Object.values(r.optionImages).reduce((s, a) => s + a.length, 0);

    // Fingerprint soal yang sudah ada di tujuan — mencegah duplikat bila
    // file yang sama diimport ulang atau ada baris kembar dalam satu file.
    const fingerprints = await this.questions.existingFingerprints({
      programId: refs.programId,
      levelId: refs.levelId,
      subjectId: refs.subjectId,
      category: refs.category,
    });

    const results: ImportRowResult[] = [];
    const valid: { row: ParsedRow; dto: CreateQuestionDto }[] = [];
    // Baris duplikat — soal lama DIPERBARUI dengan isi file (bukan dilewati).
    const toUpdate: { row: ParsedRow; dto: CreateQuestionDto; existingId: string }[] = [];
    for (const row of rows) {
      const { dto, errors } = this.toDto(row);
      const warnings = [...row.warnings];
      if (dto) {
        dto.programId = refs.programId;
        dto.levelId = refs.levelId;
        dto.subjectId = refs.subjectId;
        dto.category = refs.category;
        const fp = this.questions.fingerprintOf({
          type: dto.type,
          stimulus: dto.stimulus,
          content: dto.content,
          imageUrl: dto.imageUrl,
          answerKey: dto.answerKey,
          options: dto.options,
        });
        const existingId = fingerprints.get(fp);
        if (existingId !== undefined) {
          toUpdate.push({ row, dto, existingId });
          results.push({
            no: row.no,
            content: dto.content.slice(0, 120),
            type: dto.type,
            ok: true,
            duplicate: true,
            questionId: existingId,
            errors: ['Duplikat — soal lama akan diperbarui dengan isi file ini.'],
            images: imgCount(row) || undefined,
          });
          continue;
        }
        fingerprints.set(fp, '__pending__');
        valid.push({ row, dto });
        results.push({
          no: row.no,
          content: dto.content,
          type: dto.type,
          ok: true,
          errors: warnings,
          images: imgCount(row) || undefined,
        });
      } else {
        results.push({
          no: row.no,
          content: row.content.slice(0, 120),
          ok: false,
          errors: [...errors, ...warnings],
          images: imgCount(row) || undefined,
        });
      }
    }

    let created = 0;
    let updated = 0;
    if (!refs.dryRun) {
      for (const { row, dto, existingId } of toUpdate) {
        await this.attachImages(row, dto, actor.id, results);
        try {
          await this.questions.update(existingId, dto, actor);
          updated++;
          const res = results.find((r) => r.no === row.no);
          if (res) res.updated = true;
        } catch (e) {
          const res = results.find((r) => r.no === row.no);
          if (res) {
            res.ok = false;
            res.errors = [
              `Gagal memperbarui soal lama: ${e instanceof Error ? e.message : 'error'}`,
            ];
          }
        }
      }
      for (const { row, dto } of valid) {
        // Upload gambar hasil ekstrak docx ke pustaka media, lalu tempel URL-nya.
        await this.attachImages(row, dto, actor.id, results);
        try {
          const q = await this.questions.create(actor, dto);
          created++;
          const res = results.find((r) => r.no === row.no);
          if (res) res.questionId = q.id;
        } catch (e) {
          // Balapan dua import — baris yang tiba-tiba duplikat ditandai, bukan abort.
          if (e instanceof ConflictException) {
            const res = results.find((r) => r.no === row.no);
            if (res) {
              res.duplicate = true;
              res.errors.push('Duplikat — soal identik sudah ada, dilewati.');
            }
            continue;
          }
          throw e;
        }
      }
    }

    // Ringkasan parse selalu tercatat di log server (dry-run maupun commit) —
    // bug parser tidak memunculkan exception, jadi tanpa ringkasan ini kasus
    // "parsed 1 padahal file 20 soal" tak pernah terlihat di log produksi.
    const invalid = results.filter((r) => !r.ok).length;
    const duplicates = results.filter((r) => r.duplicate).length;
    new Logger('QuestionsImport').log(
      `import ${refs.dryRun ? 'PREVIEW' : 'COMMIT'} file="${file.originalname}" ` +
        `(${Math.round(file.buffer.length / 1024)} KB) ` +
        `parsed=${rows.length} valid=${valid.length} invalid=${invalid} ` +
        `duplicate=${duplicates} created=${created} updated=${updated} ` +
        `actor=${actor.id}`,
    );

    return {
      parsed: rows.length,
      created,
      updated,
      dryRun: !!refs.dryRun,
      rows: results,
      // Semua id soal hasil import (baru + duplikat yang sudah ada) — dipakai
      // form ujian/latsol untuk langsung memilih soal tanpa cari manual.
      questionIds: results
        .map((r) => r.questionId)
        .filter((id): id is string => !!id),
    };
  }
}

function escapeXml(s: string) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(s: string) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Delimiter OMML → delimiter LaTeX untuk \\left/\\right. */
function texDelim(chr: string): string {
  switch (chr) {
    case '{': return '\\{';
    case '}': return '\\}';
    case '[': return '[';
    case ']': return ']';
    case '|': return '|';
    case '': case '(': return '(';
    case ')': return ')';
    default: return '.';
  }
}
