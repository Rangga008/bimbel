// Unit test renderer HTML whitelist dokumen cetak — bug produksi 17 Des 2026:
// konten soal ber-HTML (editor TipTap/import Word) tampil mentah dengan tag
// <p> di lembar cetak karena renderer lama meng-escape seluruh markup.
import { richHtmlContent } from './analytics.service';

describe('richHtmlContent — cetak soal konten kaya', () => {
  it('<p> menjadi pemisah baris — tag tidak tampil mentah', () => {
    const out = richHtmlContent('<p>Paragraf pertama.</p><p>Paragraf kedua.</p>');
    expect(out).not.toContain('<p>');
    expect(out).not.toContain('&lt;p&gt;');
    expect(out).toContain('Paragraf pertama.');
    expect(out).toContain('Paragraf kedua.');
    expect(out).toContain('<br>');
  });

  it('format inline diteruskan sebagai tag semantik', () => {
    const out = richHtmlContent('<p>Teks <strong>tebal</strong> dan <em>miring</em> serta <u>garis bawah</u>.</p>');
    expect(out).toContain('<strong>tebal</strong>');
    expect(out).toContain('<em>miring</em>');
    expect(out).toContain('<u>garis bawah</u>');
  });

  it('tag b/i legacy dipetakan ke strong/em', () => {
    const out = richHtmlContent('<b>tebal</b> <i>miring</i>');
    expect(out).toContain('<strong>tebal</strong>');
    expect(out).toContain('<em>miring</em>');
  });

  it('sub/sup/s terjaga untuk rumus dan coretan', () => {
    const out = richHtmlContent('x<sub>1</sub> + y<sup>2</sup> <s>salah</s>');
    expect(out).toContain('<sub>1</sub>');
    expect(out).toContain('<sup>2</sup>');
    expect(out).toContain('<s>salah</s>');
  });

  it('list ul/ol/li dirender sebagai list asli', () => {
    const out = richHtmlContent('<ul><li>pertama</li><li>kedua</li></ul>');
    expect(out).toContain('<ul');
    expect(out).toContain('<li>pertama</li>');
    expect(out).toContain('<li>kedua</li>');
  });

  it('KaTeX inline tetap dirender di dalam konten HTML', () => {
    const out = richHtmlContent('<p>Nilai $x^2$ berikut.</p>');
    expect(out).toContain('katex');
    expect(out).not.toContain('$x^2$');
  });

  it('KEAMANAN: script/atribut/event handler tidak lolos', () => {
    const out = richHtmlContent('<p onclick="alert(1)">teks</p><script>alert(2)</script><b style="color:red">aman</b>');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('alert(2)');
    expect(out).not.toContain('style=');
    expect(out).toContain('<strong>aman</strong>');
  });

  it('entity HTML di-decode lalu di-escape ulang dengan benar (tidak dobel)', () => {
    const out = richHtmlContent('<p>5 &lt; 6 &amp; 7 &gt; 2</p>');
    expect(out).toContain('5 &lt; 6 &amp; 7 &gt; 2');
    expect(out).not.toContain('&amp;lt;');
  });

  it('tag tak dikenal dibuang tapi isinya tetap tampil', () => {
    const out = richHtmlContent('<span style="x">isi <font color="red">penting</font></span>');
    expect(out).not.toContain('<span');
    expect(out).not.toContain('<font');
    expect(out).toContain('isi penting');
  });

  it('teks polos legacy (tanpa tag) tidak berubah perilaku', () => {
    // Jalur ini sebenarnya tidak lewat richHtmlContent (hasHtmlTags false),
    // tapi bila dipanggil langsung tetap aman.
    const out = richHtmlContent('Baris satu\nBaris kedua');
    expect(out).toContain('Baris satu');
    expect(out).not.toContain('&lt;');
  });

  it('format lintas paragraf tidak bocor — tag ditutup di batas blok', () => {
    const out = richHtmlContent('<p><strong>paragraf satu</p><p>paragraf dua</p>');
    // strong harus sudah tertutup sebelum br — tidak membungkus seluruh dokumen.
    const idxClose = out.indexOf('</strong>');
    const idxDua = out.indexOf('paragraf dua');
    expect(idxClose).toBeGreaterThanOrEqual(0);
    expect(idxDua).toBeGreaterThan(idxClose);
  });
});
