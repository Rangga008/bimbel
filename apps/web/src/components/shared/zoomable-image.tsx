'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { X, ZoomIn } from 'lucide-react';

/**
 * Gambar yang bisa diketuk untuk diperbesar fullscreen dengan pinch-zoom,
 * double-tap zoom, dan geser (pan) — dirancang untuk HP. Dibuat karena
 * gambar soal tampil sangat kecil di layar ponsel sementara zoom halaman
 * tidak bisa diandalkan (iOS Safari mengabaikan pengaturan viewport, dan
 * zoom halaman mengganggu tata letak ujian).
 *
 * Implementasi pinch memakai pointer events — bekerja di iOS Safari 13+,
 * Chrome Android, dan desktop (mouse drag untuk pan, wheel untuk zoom).
 * Handler sengaja dipasang di OVERLAY fullscreen (bukan di <img>): di HP,
 * jari kedua saat mencubit sering mendarat sedikit di luar gambar — bila
 * handler hanya di gambar, cubitan seperti itu tidak pernah terdeteksi
 * (inilah penyebab keluhan "di Android tidak bisa di-zoom").
 */
export function ZoomableImage({
  src,
  alt,
  className,
}: {
  src: string;
  alt: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="group relative block cursor-zoom-in"
        onClick={(e) => {
          // Gambar opsi jawaban berada di dalam label yang memilih jawaban —
          // ketuk gambar harus MEMPERBESAR, bukan mengubah jawaban siswa.
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        title="Ketuk untuk perbesar"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} className={className} />
        <span className="pointer-events-none absolute bottom-1 right-1 flex items-center gap-1 rounded bg-black/55 px-1.5 py-0.5 text-[10px] font-medium text-white opacity-80">
          <ZoomIn className="size-3" /> perbesar
        </span>
      </button>
      {open ? <ZoomOverlay src={src} alt={alt} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/**
 * Launcher overlay zoom untuk gambar yang tidak bisa dibungkus komponen —
 * misalnya <img> di dalam HTML rich-text materi yang dirender lewat
 * dangerouslySetInnerHTML. Pakai: const zoom = useZoomLauncher(); pasang
 * {zoom.overlay} sekali di tree, panggil zoom.launch(src, alt) dari delegasi
 * klik container.
 */
export function useZoomLauncher() {
  const [state, setState] = useState<{ src: string; alt: string } | null>(null);
  return {
    launch: (src: string, alt: string) => setState({ src, alt }),
    overlay: state ? (
      <ZoomOverlay src={state.src} alt={state.alt} onClose={() => setState(null)} />
    ) : null,
  };
}

/** true bila target event adalah <img> — untuk delegasi klik konten HTML. */
export function zoomableImgTarget(e: React.MouseEvent): HTMLImageElement | null {
  const t = e.target as HTMLElement;
  return t.tagName === 'IMG' ? (t as HTMLImageElement) : null;
}

function ZoomOverlay({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const imgRef = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    startDist: number;
    startScale: number;
    startTx: number;
    startTy: number;
    startCx: number;
    startCy: number;
  } | null>(null);
  const [tf, setTf] = useState({ scale: 1, tx: 0, ty: 0 });
  // Cermin tf dalam ref — handler pointer membaca nilai terbaru meski render
  // belum sempat memperbarui closure (penting saat gestur cepat beruntun).
  const tfRef = useRef(tf);
  const lastTap = useRef(0);
  // Waktu gestur multi-sentuh terakhir berakhir — klik sesaat setelahnya
  // diabaikan supaya overlay tidak tertutup tak sengaja saat pengguna
  // mengangkat jari usai mencubit.
  const lastGestureEnd = useRef(0);

  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

  const apply = useCallback((scale: number, tx: number, ty: number) => {
    const s = clamp(scale, 1, 6);
    // Saat skala 1, posisi kembali ke tengah — tidak ada pan.
    const next = s <= 1.01 ? { scale: 1, tx: 0, ty: 0 } : { scale: s, tx, ty };
    tfRef.current = next;
    setTf(next);
  }, []);

  // Kunci scroll halaman belakang selama overlay terbuka.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  // Tutup dengan tombol Escape (desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const onPointerDown = (e: React.PointerEvent) => {
    // Ketukan pada tombol tutup jangan memulai gestur.
    if ((e.target as HTMLElement).closest('button')) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Double-tap (satu jari): zoom 2.5x / kembali normal.
    if (pointers.current.size === 1) {
      const now = Date.now();
      if (now - lastTap.current < 300) {
        if (tfRef.current.scale > 1.01) {
          apply(1, 0, 0);
        } else {
          apply(2.5, 0, 0);
        }
        lastTap.current = 0;
        lastGestureEnd.current = now;
        return;
      }
      lastTap.current = now;
    }

    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = {
        startDist: Math.hypot(a.x - b.x, a.y - b.y),
        startScale: tfRef.current.scale,
        startTx: tfRef.current.tx,
        startTy: tfRef.current.ty,
        startCx: (a.x + b.x) / 2,
        startCy: (a.y + b.y) / 2,
      };
    } else if (pointers.current.size === 1) {
      gesture.current = {
        startDist: 0,
        startScale: tfRef.current.scale,
        startTx: tfRef.current.tx,
        startTy: tfRef.current.ty,
        startCx: e.clientX,
        startCy: e.clientY,
      };
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId) || !gesture.current) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;

    if (pointers.current.size === 2 && g.startDist > 0) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      // Skala dilipatkan dari skala SAAT jari kedua mendarat — kebal terhadap
      // closure basi di tengah gestur.
      apply(
        g.startScale * (dist / g.startDist),
        g.startTx + (cx - g.startCx),
        g.startTy + (cy - g.startCy),
      );
    } else if (pointers.current.size === 1 && tfRef.current.scale > 1.01) {
      apply(tfRef.current.scale, g.startTx + (e.clientX - g.startCx), g.startTy + (e.clientY - g.startCy));
    }
  };

  const onPointerEnd = (e: React.PointerEvent) => {
    const hadMulti = pointers.current.size >= 2;
    pointers.current.delete(e.pointerId);
    if (hadMulti) lastGestureEnd.current = Date.now();
    if (pointers.current.size === 0) {
      gesture.current = null;
      // Snap kembali bila nyaris normal.
      if (tfRef.current.scale < 1.05) apply(1, 0, 0);
    } else if (pointers.current.size === 1) {
      // Satu jari terangkat dari cubitan — mulai ulang gestur pan dari posisi
      // jari yang tersisa supaya gambar tidak melompat.
      const [rest] = [...pointers.current.values()];
      gesture.current = {
        startDist: 0,
        startScale: tfRef.current.scale,
        startTx: tfRef.current.tx,
        startTy: tfRef.current.ty,
        startCx: rest.x,
        startCy: rest.y,
      };
    }
  };

  const onWheel = (e: React.WheelEvent) => {
    // Zoom desktop dengan scroll mouse.
    const next = tfRef.current.scale * (e.deltaY < 0 ? 1.15 : 0.87);
    apply(next, tfRef.current.tx, tfRef.current.ty);
  };

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/90"
      style={{ touchAction: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onWheel={onWheel}
      onClick={(e) => {
        // Ketuk area di luar gambar menutup overlay. Hitung secara geometris
        // (bukan target event) karena pointer capture membuat target klik
        // selalu overlay. Klik sesaat setelah gestur cubit diabaikan.
        if (Date.now() - lastGestureEnd.current <= 350) return;
        const r = imgRef.current?.getBoundingClientRect();
        if (r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
        onClose();
      }}
    >
      <button
        type="button"
        onClick={onClose}
        className="absolute right-4 top-4 z-10 flex size-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
        title="Tutup"
      >
        <X className="size-5" />
      </button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        ref={imgRef}
        src={src}
        alt={alt}
        draggable={false}
        className="max-h-[92vh] max-w-[94vw] select-none object-contain"
        style={{
          transform: `translate(${tf.tx}px, ${tf.ty}px) scale(${tf.scale})`,
          transition: pointers.current.size === 0 ? 'transform 160ms ease-out' : undefined,
        }}
      />
      <p className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/60 px-3 py-1 text-xs text-white/85">
        Cubit untuk zoom · seret untuk geser · ketuk 2x zoom cepat
      </p>
    </div>
  );
}
