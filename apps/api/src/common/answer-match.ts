/**
 * Pencocokan jawaban teks siswa terhadap kunci — dipakai auto-grading
 * isian singkat & essay (latsol maupun ujian).
 *
 * Urutan kecocokan:
 *  1. Numerik setara — format Indonesia (titik = ribuan, koma = desimal)
 *     maupun angka polos/desimal internasional. "2.172" = "2172" = "2172,0".
 *  2. Teks persis setelah normalisasi (huruf besar/kecil & spasi diabaikan).
 *  3. Teks mirip — similaritas Levenshtein ≥ 0.85 (typo kecil ditoleransi),
 *     hanya untuk kunci ≥ 4 karakter supaya jawaban pendek tidak mudah
 *     false-positive.
 */

/** trim + lowercase + rapatkan spasi. */
export function normAnswerText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Parse angka gaya Indonesia/internasional. Mengembalikan null bila bukan
 * angka murni (ada satuan/huruf lain).
 *  - "1.862"      → 1862   (titik ribuan — pola digit 3-berulang)
 *  - "2172"       → 2172
 *  - "2172,5"     → 2172.5 (koma desimal)
 *  - "3.14"       → 3.14   (bukan pola ribuan → desimal internasional)
 *  - "2.172,5"    → 2172.5
 *  - "Rp 2.172"   → 2172   (awalan rp diabaikan)
 */
export function parseNumberID(raw: string): number | null {
  let t = raw.trim().toLowerCase().replace(/\s+/g, '');
  t = t.replace(/^rp/, '');
  if (!t) return null;
  // ribuan Indonesia: 1.234.567 atau 1.234,5
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) {
    const n = parseFloat(t.replace(/\./g, '').replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  // koma desimal: 2172,5
  if (/^-?\d+,\d+$/.test(t)) {
    const n = parseFloat(t.replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }
  // polos atau desimal internasional (satu titik, bukan pola ribuan)
  if (/^-?\d+(\.\d+)?$/.test(t)) {
    const n = parseFloat(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Jarak Levenshtein — cukup untuk string pendek jawaban. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

/** Similaritas 0..1 berbasis Levenshtein terhadap string ternormalisasi. */
export function textSimilarity(a: string, b: string): number {
  const x = normAnswerText(a);
  const y = normAnswerText(b);
  const maxLen = Math.max(x.length, y.length);
  if (!maxLen) return 1;
  return 1 - levenshtein(x, y) / maxLen;
}

const NUM_EPSILON = 1e-9;

/** Toleransi typo berdasarkan panjang kunci: ≥8 huruf boleh beda 2 ketik,
 *  4–7 huruf boleh 1 ketik, di bawah itu harus persis. */
function maxTypoDistance(keyLen: number): number {
  if (keyLen >= 8) return 2;
  if (keyLen >= 4) return 1;
  return 0;
}

/**
 * true bila jawaban siswa dianggap cocok dengan kunci — numerik setara,
 * teks persis (ternormalisasi), atau cukup mirip (typo kecil).
 */
export function matchAnswerKey(answer: string, key: string): boolean {
  const a = normAnswerText(answer);
  const k = normAnswerText(key);
  if (!a || !k) return false;
  if (a === k) return true;
  // Spasi dihapus total — "5cm" ≡ "5 cm", "x+2" ≡ "x + 2".
  if (a.replace(/ /g, '') === k.replace(/ /g, '')) return true;
  const numA = parseNumberID(answer);
  const numK = parseNumberID(key);
  if (numA !== null && numK !== null) {
    return Math.abs(numA - numK) < NUM_EPSILON;
  }
  // Kunci numerik tapi jawaban tidak murni angka (atau sebaliknya) → salah.
  if (numA !== null || numK !== null) return false;
  const allowed = maxTypoDistance(k.replace(/ /g, '').length);
  if (allowed > 0) {
    return levenshtein(a, k) <= allowed;
  }
  return false;
}
