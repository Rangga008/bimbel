'use client';

import { Fragment, useEffect, useMemo, useState } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';

/**
 * Parse teks yang bisa berisi campuran teks biasa + KaTeX:
 * - `$$...$$` untuk block/display math
 * - `$...$` untuk inline math
 * Dipakai bersama di soal (bank soal), opsi jawaban, dan solusi/pembahasan
 * di seluruh modul Fase 3 (Latsol, Exam, Pembahasan) supaya konsisten.
 */
type Segment =
  | { kind: 'text'; value: string }
  | { kind: 'math'; value: string; display: boolean }
  | { kind: 'table'; rows: string[][] };

/**
 * Blok tabel sederhana dalam teks polos (dipakai import soal dari Word):
 *   [TABEL]
 *   Header A | Header B
 *   sel 1 | sel 2
 *   [/TABEL]
 * Baris pertama = header. Tetap teks polos — aman di-renderer lama
 * (marker tampil sebagai teks biasa bila komponen belum dukung).
 */
const TABLE_BLOCK_RE = /\[TABEL\]\s*\n([\s\S]*?)\n?\s*\[\/TABEL\]/g;

/**
 * Pratinjau teks polos untuk judul/daftar: blok [TABEL]…[/TABEL] diringkas
 * jadi penanda "▦ [tabel]" (tidak terpotong di tengah blok), spasi diratakan.
 */
export function plainPreview(text: string | null | undefined, max = 100): string {
  const t = String(text ?? '')
    .replace(TABLE_BLOCK_RE, ' ▦ [tabel] ')
    // Tag format HTML (dari editor/import Word) tidak tampil mentah di preview.
    .replace(/<\/?(b|strong|i|em|u|ins|sub|sup|s|strike|del|ul|ol|li|br|div|p)(\s[^>]*)?>/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function parseSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  let last = 0;
  let tm: RegExpExecArray | null;
  TABLE_BLOCK_RE.lastIndex = 0;
  while ((tm = TABLE_BLOCK_RE.exec(text)) !== null) {
    if (tm.index > last) pushMathSegments(segments, text.slice(last, tm.index));
    const rows = tm[1]
      .split('\n')
      .map((l) => l.split('|').map((c) => c.trim()))
      .filter((r) => r.some((c) => c !== ''));
    if (rows.length) segments.push({ kind: 'table', rows });
    else segments.push({ kind: 'text', value: tm[0] });
    last = tm.index + tm[0].length;
  }
  if (last < text.length) pushMathSegments(segments, text.slice(last));
  if (!segments.length) segments.push({ kind: 'text', value: text });
  return segments;
}

function pushMathSegments(segments: Segment[], text: string) {
  // $$...$$ (display) harus dicek lebih dulu supaya tidak ketabrak $...$ biasa.
  const re = /\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) segments.push({ kind: 'text', value: text.slice(last, m.index) });
    if (m[1] !== undefined) {
      segments.push({ kind: 'math', value: m[1], display: true });
    } else {
      segments.push({ kind: 'math', value: m[2], display: false });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) segments.push({ kind: 'text', value: text.slice(last) });
}

/** Tag format inline yang boleh dirender — hasil editor & import Word. */
const FORMAT_TAGS: Record<string, 'strong' | 'em' | 'u' | 'sub' | 'sup' | 's'> = {
  b: 'strong', strong: 'strong',
  i: 'em', em: 'em',
  u: 'u', ins: 'u',
  sub: 'sub', sup: 'sup',
  s: 's', strike: 's', del: 's',
};

/** true bila teks mengandung tag format inline dari whitelist. */
export function hasFormatHtml(text: string): boolean {
  return /<\/?(b|strong|i|em|u|ins|sub|sup|s|strike|del|ul|ol|li|p|div|br)(\s[^>]*)?>/i.test(text);
}

/**
 * Render satu text-node: pecah jadi teks + KaTeX inline/display + baris baru.
 * Dipakai di dalam elemen format (DOM-walk) maupun jalur teks polos.
 */
function renderTextNode(text: string, keyPrefix: string) {
  const pieces: React.ReactNode[] = [];
  const re = /\$\$([^$]+?)\$\$|\$([^$\n]+?)\$/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  const pushPlain = (value: string) => {
    if (!value) return;
    value.split('\n').forEach((line, i, arr) => {
      if (line) pieces.push(<Fragment key={`${keyPrefix}-t${k++}`}>{line}</Fragment>);
      if (i < arr.length - 1) pieces.push(<br key={`${keyPrefix}-br${k++}`} />);
    });
  };
  while ((m = re.exec(text)) !== null) {
    pushPlain(text.slice(last, m.index));
    const tex = m[1] !== undefined ? m[1] : m[2];
    const display = m[1] !== undefined;
    pieces.push(
      <span key={`${keyPrefix}-m${k++}`} className={display ? 'block max-w-full overflow-x-auto py-1' : 'inline-block max-w-full overflow-x-auto align-middle'}>
        <MathSpan tex={tex} display={display} />
      </span>,
    );
    last = m.index + m[0].length;
  }
  pushPlain(text.slice(last));
  return pieces;
}

/**
 * Walk DOM hasil DOMParser → elemen React. Hanya FORMAT_TAGS yang jadi
 * elemen format; elemen lain di-unwrap (anak tetap dirender) supaya tidak
# ada markup asing yang lolos. <br>/<p>/<div> jadi baris baru.
 */
function renderDomNodes(nodes: NodeListOf<ChildNode> | ChildNode[], keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let k = 0;
  nodes.forEach((node) => {
    const key = `${keyPrefix}-${k++}`;
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(...renderTextNode(node.textContent ?? '', key));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (tag === 'br') {
      out.push(<br key={key} />);
      return;
    }
    if (tag === 'div' || tag === 'p') {
      // Paragraf/div = pemisah baris (konten editor multi-baris).
      if (out.length) out.push(<br key={`${key}-br`} />);
      out.push(...renderDomNodes(Array.from(el.childNodes), key));
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      const ListTag = tag;
      out.push(
        <ListTag key={key} className={tag === 'ul' ? 'list-disc pl-5 my-1' : 'list-decimal pl-5 my-1'}>
          {renderDomNodes(Array.from(el.childNodes), key)}
        </ListTag>,
      );
      return;
    }
    if (tag === 'li') {
      out.push(<li key={key}>{renderDomNodes(Array.from(el.childNodes), key)}</li>);
      return;
    }
    // script/style dibuang beserta isinya — bukan konten soal.
    if (tag === 'script' || tag === 'style') return;
    const mapped = FORMAT_TAGS[tag];
    if (mapped) {
      const Tag = mapped;
      out.push(
        <Tag key={key}>{renderDomNodes(Array.from(el.childNodes), key)}</Tag>,
      );
      return;
    }
    // Tag tidak dikenal: unwrap — anak tetap tampil, tag-nya hilang.
    out.push(...renderDomNodes(Array.from(el.childNodes), key));
  });
  return out;
}

/** Render string berformat HTML subset + KaTeX — client-only (DOMParser). */
export function RichMathContent({ html, className }: { html: string; className?: string }) {
  // DOMParser hanya ada di client — render kosong sampai mounted supaya
  // SSR dan hydration pertama persis sama (tidak ada mismatch).
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const nodes = useMemo(() => {
    if (!mounted) return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return renderDomNodes(Array.from(doc.body.childNodes), 'r');
  }, [html, mounted]);
  if (!nodes) return <span className={className} />;
  return <span className={className}>{nodes}</span>;
}

function MathSpan({ tex, display }: { tex: string; display: boolean }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, {
        throwOnError: false,
        displayMode: display,
      });
    } catch {
      return null;
    }
  }, [tex, display]);

  if (html === null) {
    // Gagal parse KaTeX: tampilkan raw supaya tidak menyembunyikan konten soal.
    return <span className="text-destructive">{display ? `$$${tex}$$` : `$${tex}$`}</span>;
  }
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * Render teks (soal/opsi/solusi) yang boleh mengandung KaTeX `$...$` / `$$...$$`
 * dan baris baru biasa. Aman untuk overflow di layar kecil (mobile) karena
 * setiap span math dibungkus dengan `overflow-x-auto` saat display mode.
 */
export function MathContent({ text, className }: { text: string | null | undefined; className?: string }) {
  const segments = useMemo(() => parseSegments(text ?? ''), [text]);
  if (!text) return null;
  // Konten berformat (editor/import Word): render lewat DOM-walk whitelist.
  if (hasFormatHtml(text)) {
    return <RichMathContent html={text} className={className} />;
  }

  return (
    <span className={className}>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          return (
            <Fragment key={idx}>
              {seg.value.split('\n').map((line, i, arr) => (
                <Fragment key={i}>
                  {line}
                  {i < arr.length - 1 && <br />}
                </Fragment>
              ))}
            </Fragment>
          );
        }
        if (seg.kind === 'table') {
          const [head, ...body] = seg.rows;
          return (
            <span key={idx} className="my-1 block max-w-full overflow-x-auto">
              <table className="border-collapse text-[0.95em]">
                <thead>
                  <tr>
                    {head.map((c, i) => (
                      <th key={i} className="border border-slate-400 bg-muted/60 px-2 py-1 text-left font-semibold">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {body.map((r, i) => (
                    <tr key={i}>
                      {r.map((c, j) => (
                        <td key={j} className="border border-slate-400 px-2 py-1 align-top">
                          {c}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </span>
          );
        }
        return (
          <span key={idx} className={seg.display ? 'block max-w-full overflow-x-auto py-1' : 'inline-block max-w-full overflow-x-auto align-middle'}>
            <MathSpan tex={seg.value} display={seg.display} />
          </span>
        );
      })}
    </span>
  );
}
