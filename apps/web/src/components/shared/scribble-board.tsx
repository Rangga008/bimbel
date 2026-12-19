'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Eraser, PenLine, Trash2, Undo2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface Stroke {
  color: string;
  width: number;
  erase?: boolean;
  /** Koordinat dinormalisasi 0..1 terhadap viewport — tahan resize layar. */
  points: number[];
}

const COLORS = [
  { value: '#dc2626', label: 'Merah' },
  { value: '#2563eb', label: 'Biru' },
  { value: '#16a34a', label: 'Hijau' },
  { value: '#111827', label: 'Hitam' },
];

function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke, w: number, h: number) {
  if (s.points.length < 4) return;
  ctx.save();
  if (s.erase) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.lineWidth = s.width * 4;
  } else {
    ctx.globalCompositeOperation = 'source-over';
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width;
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(s.points[0] * w, s.points[1] * h);
  for (let i = 2; i < s.points.length; i += 2) {
    ctx.lineTo(s.points[i] * w, s.points[i + 1] * h);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * Lapisan coret-coret di atas konten presentasi — tutor menggambar bebas
 * di layar saat menjelaskan soal (mis. coret-coret matematika).
 * Coretan disimpan per itemKey (soal) di memori: pindah soal tidak menghapus
 * coretan soal sebelumnya; keluar sesi menghapus semuanya.
 * Koordinat mengikuti viewport — coretan tidak ikut scroll konten.
 */
export function ScribbleBoard({ itemKey }: { itemKey: string | number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [active, setActive] = useState(false);
  const [color, setColor] = useState(COLORS[0].value);
  const [erase, setErase] = useState(false);
  // Peta coretan per item — useRef supaya tidak memicu render ulang tiap goresan.
  const strokesByItem = useRef(new Map<string | number, Stroke[]>());
  const drawing = useRef<Stroke | null>(null);
  // Tick untuk memaksa re-render toolbar (jumlah goresan berubah).
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);

  const strokesOf = useCallback(
    () => strokesByItem.current.get(itemKey) ?? [],
    [itemKey],
  );

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const s of strokesOf()) {
      drawStroke(ctx, s, canvas.width, canvas.height);
    }
    if (drawing.current) {
      drawStroke(ctx, drawing.current, canvas.width, canvas.height);
    }
  }, [strokesOf]);

  // Ukuran canvas mengikuti viewport — diskalakan devicePixelRatio agar tajam.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const fit = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(window.innerWidth * dpr);
      canvas.height = Math.round(window.innerHeight * dpr);
      canvas.style.width = window.innerWidth + 'px';
      canvas.style.height = window.innerHeight + 'px';
      redraw();
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [redraw]);

  // Gambar ulang ketika berganti soal.
  useEffect(() => {
    redraw();
  }, [itemKey, redraw]);

  const posNorm = (e: React.PointerEvent): [number, number] => {
    const canvas = canvasRef.current!;
    return [e.clientX / window.innerWidth, e.clientY / window.innerHeight];
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!active) return;
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    const [x, y] = posNorm(e);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    drawing.current = {
      color,
      width: erase ? 10 * dpr : 3 * dpr,
      erase,
      points: [x, y, x + 0.0001, y + 0.0001],
    };
    redraw();
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!drawing.current) return;
    e.preventDefault();
    const [x, y] = posNorm(e);
    drawing.current.points.push(x, y);
    redraw();
  };

  const commit = () => {
    if (!drawing.current) return;
    const stroke = drawing.current;
    drawing.current = null;
    if (stroke.points.length >= 4) {
      strokesByItem.current.set(itemKey, [...strokesOf(), stroke]);
    }
    redraw();
    bump();
  };

  const undo = () => {
    const list = strokesOf();
    if (!list.length) return;
    strokesByItem.current.set(itemKey, list.slice(0, -1));
    redraw();
    bump();
  };

  const clearAll = () => {
    strokesByItem.current.delete(itemKey);
    redraw();
    bump();
  };

  const count = strokesOf().length;

  return (
    <>
      <canvas
        ref={canvasRef}
        className={'fixed inset-0 z-[60] ' + (active ? 'cursor-crosshair' : 'pointer-events-none')}
        style={active ? { touchAction: 'none' } : undefined}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={commit}
        onPointerCancel={commit}
      />
      {!active ? (
        <button
          type="button"
          onClick={() => setActive(true)}
          title="Coret-coret layar — gambar bebas di atas soal saat menjelaskan"
          className="fixed bottom-5 right-5 z-[61] flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-transform hover:scale-105"
        >
          <PenLine className="size-5" />
        </button>
      ) : (
        <div className="fixed bottom-5 right-5 z-[61] flex items-center gap-1.5 rounded-full border bg-background/95 p-1.5 shadow-lg backdrop-blur">
          {COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              title={c.label}
              onClick={() => {
                setColor(c.value);
                setErase(false);
              }}
              className={'size-7 rounded-full border-2 transition-transform ' + (!erase && color === c.value ? 'scale-110 border-foreground' : 'border-transparent')}
              style={{ backgroundColor: c.value }}
            />
          ))}
          <div className="mx-0.5 h-6 w-px bg-border" />
          <Button
            type="button"
            size="sm"
            variant={erase ? 'default' : 'ghost'}
            className="size-8 rounded-full p-0"
            title="Penghapus"
            onClick={() => setErase((v) => !v)}
          >
            <Eraser className="size-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-8 rounded-full p-0"
            title="Urungkan goresan terakhir"
            disabled={count === 0}
            onClick={undo}
          >
            <Undo2 className="size-4" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-8 rounded-full p-0"
            title="Bersihkan semua coretan di soal ini"
            disabled={count === 0}
            onClick={clearAll}
          >
            <Trash2 className="size-4" />
          </Button>
          <div className="mx-0.5 h-6 w-px bg-border" />
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-8 rounded-full px-3"
            title="Selesai mencoret — coretan tetap terlihat"
            onClick={() => setActive(false)}
          >
            <X className="size-4" />
          </Button>
        </div>
      )}
    </>
  );
}
