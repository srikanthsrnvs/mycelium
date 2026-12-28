import { useEffect, useRef, useState } from 'react';

// Truffle Journal, “Continuous Learning on Truffle”. Each frame includes the original paper rim.
const sheet = '/paintings.webp';
const width = 280;
const height = 166;
const columns = 7;
const rows = 5;

function cell(index: number) {
  const x = 255 + (index % columns) * 315;
  const y = 200 + Math.floor(index / columns) * 200;
  return { x: x - width / 2, y: y - height / 2 };
}

function texture() {
  // Vary the spread of the wash at three scales, from broad pools to paper fibres.
  const field = new Float32Array(width * height);
  const seed = document.createElement('canvas');
  const ctx = seed.getContext('2d')!;
  const sample = document.createElement('canvas');
  sample.width = width;
  sample.height = height;
  const sampler = sample.getContext('2d', { willReadFrequently: true })!;
  for (const size of [6, 24, 100]) {
    seed.width = size;
    seed.height = Math.ceil(size * height / width);
    const noise = ctx.createImageData(seed.width, seed.height);
    for (let i = 0; i < noise.data.length; i += 4) {
      noise.data[i] = Math.random() * 255;
      noise.data[i + 3] = 255;
    }
    ctx.putImageData(noise, 0, 0);
    sampler.drawImage(seed, 0, 0, width, height);
    const data = sampler.getImageData(0, 0, width, height).data;
    for (let i = 0; i < field.length; i++) field[i] += (data[i * 4] / 255 - .5) / Math.sqrt(size);
  }
  return field;
}

export function Painting({ index, paused = false }: { index: number; paused?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const last = useRef(index);
  const [still, setStill] = useState(false);

  useEffect(() => {
    const context = canvas.current?.getContext('2d', { willReadFrequently: true });
    if (!context) return;
    const picture = new Image();
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let frame = 0;
    let timeout = 0;
    let grain: Float32Array | undefined;
    const paint = (id: number) => {
      const { x, y } = cell(id);
      context.drawImage(picture, x, y, width, height, 0, 0, width, height);
    };

    const change = () => {
      // A step coprime with 35 visits every painting before repeating.
      const next = (last.current + 13) % (columns * rows);
      const old = context.getImageData(0, 0, width, height);
      paint(next);
      const fresh = context.getImageData(0, 0, width, height);
      const blend = context.createImageData(width, height);
      grain ??= texture();
      const center = .35 + Math.random() * .3;
      const arrival = grain.map((n, i) => {
        const dx = (i % width) / width - center;
        const dy = (Math.floor(i / width) / height - .5) * .6;
        return Math.min(.62, Math.max(0, Math.hypot(dx, dy) * .76 + n * .36));
      });
      const start = performance.now();
      const animate = (now: number) => {
        const progress = Math.min(1, (now - start) / 1900);
        for (let i = 0; i < arrival.length; i++) {
          const f = Math.max(0, Math.min(1, (progress - arrival[i]) / .38));
          const a = f * f * (3 - 2 * f);
          for (let k = 4 * i; k < 4 * i + 3; k++) {
            blend.data[k] = old.data[k] + (fresh.data[k] - old.data[k]) * a;
          }
          blend.data[4 * i + 3] = 255;
        }
        context.putImageData(blend, 0, 0);
        if (progress < 1) frame = requestAnimationFrame(animate);
        else {
          last.current = next;
          schedule();
        }
      };
      animate(start);
    };

    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
    };
    const schedule = () => {
      stop();
      if (!picture.naturalWidth) return;
      paint(last.current);
      if (!motion.matches && !document.hidden && !paused && !still) {
        timeout = window.setTimeout(change, 3400);
      }
    };

    picture.onload = schedule;
    picture.src = sheet;
    motion.addEventListener('change', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      picture.onload = null;
      motion.removeEventListener('change', schedule);
      document.removeEventListener('visibilitychange', schedule);
      stop();
    };
  }, [paused, still]);

  return (
    <div className="painting">
      <canvas ref={canvas} width={width} height={height} aria-hidden="true" />
      <button
        className="motion-reduce:hidden"
        type="button"
        aria-label={still ? 'Resume watercolor animation' : 'Pause watercolor animation'}
        title={still ? 'Resume animation' : 'Pause animation'}
        onClick={() => setStill(!still)}
      />
    </div>
  );
}
