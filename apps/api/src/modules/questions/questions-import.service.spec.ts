// Regression test import DOCX — bug produksi 12–15 Des 2026: header tabel
// Word yang bold diekstrak sebagai "<b>No</b>" sehingga deteksi header gagal
// dan seluruh tabel terparse sebagai SATU soal bogus berisi rangkaian header.
// Prinsip fix: deteksi struktural (header/label/metadata) dinilai dari teks
// polos; konten soal/opsi/pembahasan tetap mempertahankan format rich.
import JSZip from 'jszip';
import { QuestionsImportService } from './questions-import.service';

function makeService(): QuestionsImportService {
  // Dependensi DB/HTTP tidak dipakai jalur parsing — cukup stub kosong.
  return new QuestionsImportService(
    null as never,
    null as never,
    null as never,
    null as never,
    null as never,
  );
}

async function parseDocx(svc: QuestionsImportService, buf: Buffer) {
  // parseDocx private — dipanggil langsung demi unit test parser.
  return (svc as unknown as { parseDocx(b: Buffer): Promise<{ rows: never[] }> }).parseDocx(buf) as Promise<{
    rows: {
      no: number;
      type?: string;
      content: string;
      kunci: string;
      options: string[];
      stimulus: string;
      contentImages: string[];
    }[];
    images: Map<string, { name: string }>;
  }>;
}

// ---------- fixture builder: docx minimal ala templateDocx ----------

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function run(text: string, bold = false): string {
  return `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}

function imgRun(relId: string): string {
  return (
    `<w:r><w:drawing><wp:inline><a:graphic><a:graphicData>` +
    `<pic:pic><pic:blipFill><a:blip r:embed="${relId}"/></pic:blipFill></pic:pic>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
  );
}

function tc(innerRuns: string): string {
  return `<w:tc><w:p>${innerRuns}</w:p></w:tc>`;
}

function tr(cells: string[]): string {
  return `<w:tr>${cells.join('')}</w:tr>`;
}

function tbl(rows: string[]): string {
  return `<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/></w:tblPr>${rows.join('')}</w:tbl>`;
}

async function buildDocx(
  bodyInner: string,
  media?: { relId: string; file: string },
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId0" Type="x" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document><w:body>${bodyInner}</w:body></w:document>`,
  );
  if (media) {
    zip.file(
      'word/_rels/document.xml.rels',
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="${media.relId}" Type="x" Target="media/${media.file}"/></Relationships>`,
    );
    // PNG 1x1 minimal.
    zip.file(
      `word/media/${media.file}`,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

const HEADERS = [
  'No', 'Tipe', 'Soal', 'Opsi A', 'Opsi B', 'Opsi C', 'Opsi D', 'Opsi E',
  'Kunci', 'Poin', 'Kesulitan', 'Pembahasan', 'Bacaan',
];

function gridDocx(opts: {
  headerBold: boolean;
  dataRows: string[][];
  dataBoldCells?: Record<string, number[]>; // rowIdx → kolom yang bold
}): Promise<Buffer> {
  const headerRow = tr(HEADERS.map((h) => tc(run(h, opts.headerBold))));
  const rows = opts.dataRows.map((cells, ri) =>
    tr(
      cells.map((c, ci) =>
        tc(run(c, (opts.dataBoldCells?.[ri] ?? []).includes(ci))),
      ),
    ),
  );
  return buildDocx(tbl([headerRow, ...rows]));
}

const PG_ROW_1 = ['1', 'PG', 'Berapa hasil 2 + 2?', '3', '4', '5', '6', '', 'B', '1', 'EASY', '2 + 2 = 4.', ''];
const PG_ROW_2 = ['2', 'PG', 'Ibukota Indonesia?', 'Bandung', 'Jakarta', 'Surabaya', '', '', 'B', '1', 'EASY', '', ''];

// ---------- tests ----------

describe('QuestionsImportService — parsing DOCX (regresi header bold)', () => {
  let svc: QuestionsImportService;
  beforeEach(() => {
    svc = makeService();
  });

  it('header grid bold terdeteksi — tidak lagi satu soal bogus', async () => {
    const buf = await gridDocx({ headerBold: true, dataRows: [PG_ROW_1, PG_ROW_2] });
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(2);
    expect(rows[0].type).toBe('PG');
    expect(rows[0].content).toBe('Berapa hasil 2 + 2?');
    expect(rows[0].content).not.toContain('<b>No</b>');
    expect(rows[0].options).toEqual(['3', '4', '5', '6']);
    expect(rows[0].kunci).toBe('B');
    expect(rows[1].content).toBe('Ibukota Indonesia?');
  });

  it('header tanpa bold tetap berfungsi (backward compat)', async () => {
    const buf = await gridDocx({ headerBold: false, dataRows: [PG_ROW_1] });
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(1);
    expect(rows[0].type).toBe('PG');
    expect(rows[0].kunci).toBe('B');
  });

  it('nilai metadata bold dinormalisasi — kunci "<b>B</b>" menjadi "B"', async () => {
    // kolom Kunci = index 8 dibold — kasus pengguna mengformat ulang sel data.
    const buf = await gridDocx({
      headerBold: true,
      dataRows: [PG_ROW_1],
      dataBoldCells: { 0: [8, 1] }, // kunci + tipe bold
    });
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(1);
    expect(rows[0].kunci).toBe('B');
    expect(rows[0].type).toBe('PG');
  });

  it('formatting di dalam ISI soal tetap dipertahankan', async () => {
    // Isi soal mengandung run bold — konten harus membawa <b>; header tetap dikenali.
    const headerRow = tr(HEADERS.map((h) => tc(run(h, true))));
    const dataRow = tr([
      tc(run('1')),
      tc(run('PG')),
      tc(run('Hitung ') + run('nilai maksimum', true) + run(' fungsi berikut.')),
      ...Array.from({ length: 5 }, () => tc(run('opsi'))),
      tc(run('A')),
      tc(run('1')),
      tc(run('EASY')),
      tc(run('')),
      tc(run('')),
    ]);
    const buf = await buildDocx(tbl([headerRow, dataRow]));
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(1);
    expect(rows[0].content).toContain('<b>nilai maksimum</b>');
    expect(rows[0].content).not.toContain('<b>No</b>');
  });

  it('round-trip templateDocx — template resmi terparse sesuai jumlah soal', async () => {
    const buf = await svc.templateDocx('6', 'PG');
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(6);
    // Template contoh: semua PG merujuk bacaan B1 — stimulus harus terisi
    // teks bacaan, bukan nama referensinya.
    expect(rows[0].stimulus).toContain('Contoh bacaan bernama B1');
    expect(rows[0].kunci).toBe('B');
    expect(rows[5].content).toContain('no 6');
  });

  it('baris bergambar tidak bergabung jadi satu soal', async () => {
    const headerRow = tr(HEADERS.map((h) => tc(run(h, true))));
    const row1 = tr([
      tc(run('1')),
      tc(run('PG')),
      tc(run('Perhatikan gambar berikut. ') + imgRun('rId5')),
      tc(run('3')), tc(run('4')), tc(run('5')), tc(run('6')), tc(run('')),
      tc(run('B')), tc(run('1')), tc(run('EASY')), tc(run('')), tc(run('')),
    ]);
    const row2 = tr([
      tc(run('2')),
      tc(run('PG')),
      tc(run('Soal kedua tanpa gambar.')),
      tc(run('a')), tc(run('b')), tc(run('c')), tc(run('d')), tc(run('')),
      tc(run('A')), tc(run('1')), tc(run('EASY')), tc(run('')), tc(run('')),
    ]);
    const buf = await buildDocx(tbl([headerRow, row1, row2]), {
      relId: 'rId5',
      file: 'image1.png',
    });
    const { rows, images } = await parseDocx(svc, buf);
    expect(rows.length).toBe(2);
    expect(rows[0].contentImages).toContain('rId5');
    expect(rows[1].contentImages).toHaveLength(0);
    expect(rows[1].content).toBe('Soal kedua tanpa gambar.');
    expect(images.has('rId5')).toBe(true);
  });

  it('guard defensif — tabel multi-kolom tanpa header/label tidak menghasilkan soal bogus', async () => {
    // Tabel acak 4 kolom (bukan format template sama sekali).
    const rowsXml = [
      tr([tc(run('Alpha')), tc(run('Beta')), tc(run('Gamma')), tc(run('Delta'))]),
      tr([tc(run('Satu')), tc(run('Dua')), tc(run('Tiga')), tc(run('Empat'))]),
    ];
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const buf = await buildDocx(tbl(rowsXml));
      const { rows } = await parseDocx(svc, buf);
      expect(rows).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('format teks: label SOAL/Tipe/Kunci yang bold tetap dikenali', async () => {
    const para = (inner: string) => `<w:p>${inner}</w:p>`;
    const body = [
      para(run('SOAL 1', true)),
      para(run('Tipe: PG', true)),
      para(run('Berapa 1 + 1?')),
      para(run('A. 1')),
      para(run('B. 2')),
      para(run('Kunci: B', true)),
      para(run('SOAL 2', true)),
      para(run('Tipe: PG')),
      para(run('Berapa 2 + 2?')),
      para(run('A. 3')),
      para(run('B. 4')),
      para(run('Kunci: B')),
    ].join('');
    const buf = await buildDocx(body);
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(2);
    expect(rows[0].type).toBe('PG');
    expect(rows[0].content).toBe('Berapa 1 + 1?');
    expect(rows[0].options).toEqual(['1', '2']);
    expect(rows[0].kunci).toBe('B');
    expect(rows[1].content).toBe('Berapa 2 + 2?');
  });

  it('format teks: huruf opsi yang ikut bold tetap terpetakan', async () => {
    const para = (inner: string) => `<w:p>${inner}</w:p>`;
    const body = [
      para(run('SOAL 1')),
      para(run('Tipe: PG')),
      para(run('Pilih jawaban benar.')),
      para(run('A. ', true) + run('pilihan pertama')),
      para(run('B. ', true) + run('pilihan kedua')),
      para(run('Kunci: A')),
    ].join('');
    const buf = await buildDocx(body);
    const { rows } = await parseDocx(svc, buf);
    expect(rows.length).toBe(1);
    expect(rows[0].options).toEqual(['pilihan pertama', 'pilihan kedua']);
  });
});
