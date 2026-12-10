'use client';

import { useEffect, useRef, useState } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import type { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import SubscriptExt from '@tiptap/extension-subscript';
import SuperscriptExt from '@tiptap/extension-superscript';
import { Placeholder } from '@tiptap/extensions';
import {
  Bold, Italic, Underline as UnderlineIcon, Strikethrough,
  Subscript, Superscript, List, ListOrdered, Undo2, Redo2, Eraser,
} from 'lucide-react';

/**
 * RichTextInput — editor WYSIWYG penuh gaya Moodle berbasis TipTap:
 * toolbar dengan status aktif, undo/redo, list bullet/angka, sub/superscript.
 * Output = HTML semantik (<p><strong><em><u><sub><sup><ul><ol>) yang dirender
 * aman oleh MathContent (renderer whitelist — bukan dangerouslySetInnerHTML).
 *
 * KaTeX tetap ditulis manual `$...$` — diperlakukan teks biasa oleh editor.
 */

/** Konten lama berformat teks-polos: newline dipertahankan jadi <br>. */
function toInitialHtml(value: string): string {
  if (!value) return '';
  if (!/[<>]/.test(value)) {
    // Teks polos legacy — escape lalu newline → <br> supaya baris tidak menyatu.
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\n/g, '<br>');
  }
  return value;
}

/** Normalisasi output editor: kosong total → '', satu paragraf tunggal
 *  untuk field single-line dibuka bungkus <p>-nya. */
function normalizeOutput(html: string, singleLine: boolean): string {
  let h = html;
  if (/^(<p><\/p>|<p><br><\/p>)+$/.test(h.replace(/\s/g, ''))) return '';
  if (singleLine) {
    const m = h.match(/^<p>([\s\S]*)<\/p>$/);
    if (m) h = m[1];
  }
  return h;
}

function ToolBtn({
  title, active, disabled, onPress, children,
}: {
  title: string;
  active?: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      className={`flex h-8 w-8 items-center justify-center rounded-md transition-colors ${
        active
          ? 'bg-primary text-primary-foreground'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground'
      } disabled:cursor-not-allowed disabled:opacity-35`}
      // mousedown + preventDefault: seleksi editor tidak hilang saat tombol ditekan.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
    >
      {children}
    </button>
  );
}

function Toolbar({ editor }: { editor: Editor }) {
  // Paksa render ulang tiap transaksi/seleksi supaya status aktif tombol akurat.
  const [, setTick] = useState(0);
  useEffect(() => {
    const rerender = () => setTick((t) => t + 1);
    editor.on('transaction', rerender);
    return () => {
      editor.off('transaction', rerender);
    };
  }, [editor]);

  const chain = () => editor.chain().focus();
  return (
    <div className="flex flex-wrap items-center gap-0.5 rounded-t-md border border-b-0 border-input bg-muted/50 px-1.5 py-1">
      <ToolBtn title="Urungkan (Ctrl+Z)" disabled={!editor.can().undo()} onPress={() => chain().undo().run()}>
        <Undo2 className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Ulangi (Ctrl+Y)" disabled={!editor.can().redo()} onPress={() => chain().redo().run()}>
        <Redo2 className="h-4 w-4" />
      </ToolBtn>
      <div className="mx-1 h-5 w-px bg-border" />
      <ToolBtn title="Tebal (Ctrl+B)" active={editor.isActive('bold')} onPress={() => chain().toggleBold().run()}>
        <Bold className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Miring (Ctrl+I)" active={editor.isActive('italic')} onPress={() => chain().toggleItalic().run()}>
        <Italic className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Garis bawah (Ctrl+U)" active={editor.isActive('underline')} onPress={() => chain().toggleUnderline().run()}>
        <UnderlineIcon className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Coret" active={editor.isActive('strike')} onPress={() => chain().toggleStrike().run()}>
        <Strikethrough className="h-4 w-4" />
      </ToolBtn>
      <div className="mx-1 h-5 w-px bg-border" />
      <ToolBtn title="Subskrip — X₂" active={editor.isActive('subscript')} onPress={() => chain().toggleSubscript().run()}>
        <Subscript className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Superskrip — X²" active={editor.isActive('superscript')} onPress={() => chain().toggleSuperscript().run()}>
        <Superscript className="h-4 w-4" />
      </ToolBtn>
      <div className="mx-1 h-5 w-px bg-border" />
      <ToolBtn title="Daftar bullet" active={editor.isActive('bulletList')} onPress={() => chain().toggleBulletList().run()}>
        <List className="h-4 w-4" />
      </ToolBtn>
      <ToolBtn title="Daftar angka" active={editor.isActive('orderedList')} onPress={() => chain().toggleOrderedList().run()}>
        <ListOrdered className="h-4 w-4" />
      </ToolBtn>
      <div className="mx-1 h-5 w-px bg-border" />
      <ToolBtn title="Hapus semua format" onPress={() => chain().unsetAllMarks().run()}>
        <Eraser className="h-4 w-4" />
      </ToolBtn>
    </div>
  );
}

export function RichTextInput({
  value,
  onChange,
  placeholder,
  multiline = true,
  className = '',
  minHeight,
}: {
  value: string;
  onChange: (html: string) => void;
  placeholder?: string;
  multiline?: boolean;
  className?: string;
  minHeight?: number;
}) {
  const lastEmitted = useRef<string>(value);
  const editor = useEditor({
    // SSR Next.js: render konten editor hanya di client.
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        // Heading/blockquote/codeblock tidak relevan untuk soal — kecilkan permukaan.
        heading: false,
        codeBlock: false,
        blockquote: false,
        horizontalRule: false,
      }),
      SubscriptExt,
      SuperscriptExt,
      Placeholder.configure({ placeholder: placeholder ?? '' }),
    ],
    content: toInitialHtml(value),
    editorProps: {
      attributes: {
        class: 'rich-editor-content outline-none px-3 py-2 text-sm',
      },
      handleKeyDown: (_view, event) => {
        if (!multiline && event.key === 'Enter') return true;
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => {
      const html = normalizeOutput(ed.getHTML(), !multiline);
      lastEmitted.current = html;
      onChange(html);
    },
  });

  // Sinkron nilai luar → editor hanya bila berubah dari luar (reset form /
  // data soal dimuat). Menulis ulang saat mengetik melompatkan caret.
  useEffect(() => {
    if (!editor) return;
    if (value !== lastEmitted.current) {
      editor.commands.setContent(toInitialHtml(value), { emitUpdate: false });
      lastEmitted.current = value;
    }
  }, [value, editor]);

  return (
    <div className={className}>
      {editor && <Toolbar editor={editor} />}
      <div
        className="rounded-b-md border border-input bg-background focus-within:ring-1 focus-within:ring-ring"
        style={minHeight ? { minHeight } : multiline ? { minHeight: 72 } : undefined}
      >
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
